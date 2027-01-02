import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listenAppServerNodeHttpServer } from "../../../../../server/http/nodeListener";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";
import { createWorkspaceUploadManager, type UploadOptions } from "../../../../../server/http/workspaceUploadManager";

let root: string;
let dir: string;
let now: number;
const managers: ReturnType<typeof createWorkspaceUploadManager>[] = [];
let manager: ReturnType<typeof createWorkspaceUploadManager>;

function create(uploads?: UploadOptions) {
	const instance = createWorkspaceUploadManager({ projectRoot: root, now: () => now, uploads });
	managers.push(instance);
	return instance;
}
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nimblings-upload-"));
	dir = join(root, ".nimblings/tmp/file-uploads");
	now = Date.now();
	manager = create();
});
afterEach(async () => {
	await Promise.all(managers.splice(0).map(instance => instance.close()));
	await rm(root, { recursive: true, force: true });
});

const init = (name = "test", total_bytes = 0, client_upload_id?: string) =>
	manager.init({ name, parent: "", total_bytes, client_upload_id });
const patch = (id: string, offset: number, text: string) => manager.patch(id, offset, Buffer.from(text));
async function version(name: string) {
	const stat = await lstat(join(root, name));
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

it("resumes from disk and replays init and completion across restarts", async () => {
	const { upload_id: id } = await init(" x ", 5, "key");
	await patch(id, 0, "abc");
	expect(await init(" x ", 5, "key")).toMatchObject({ upload_id: id, offset: 3 });
	await expect(init(" x ", 4, "key")).rejects.toMatchObject({ code: "idempotency_conflict" });
	await expect(manager.complete(id, {})).rejects.toMatchObject({ code: "upload_incomplete" });
	await manager.close();
	await expect(manager.head(id)).rejects.toMatchObject({ status: 503 });
	manager = create();
	expect(await manager.head(id)).toMatchObject({ offset: 3, total_bytes: 5, state: "uploading" });
	await patch(id, 3, "de");
	const result = await manager.complete(id, {});
	expect(await readFile(join(root, " x "), "utf8")).toBe("abcde");
	await manager.close();
	manager = create();
	expect(await manager.complete(id, {})).toEqual(result);
	await expect(manager.complete(id, { mode: "auto-rename" })).rejects.toMatchObject({ status: 409, code: "already_completed", details: { result } });
	expect(await init(" x ", 5, "key")).toMatchObject({ upload_id: id, state: "completed" });
	await expect(manager.cancel(id)).rejects.toMatchObject({ code: "already_completed" });
});

it("serializes duplicate chunks and rejects empty and out-of-range writes", async () => {
	const { upload_id: id } = await init("test", 3);
	const attempts = await Promise.allSettled([patch(id, 0, "abc"), patch(id, 0, "xyz")]);
	expect(attempts[0].status).toBe("fulfilled");
	expect(attempts[1]).toMatchObject({ reason: { code: "offset_mismatch", details: { offset: 3 } } });
	await expect(patch(id, 3, "x")).rejects.toMatchObject({ status: 400 });
	await expect(patch(id, 3, "")).rejects.toMatchObject({ status: 400 });
	await manager.complete(id, {});
	expect(await readFile(join(root, "test"), "utf8")).toBe("abc");
});

it("retains the part on conflict and selects a free name without re-upload", async () => {
	await writeFile(join(root, "a.txt"), "original");
	await writeFile(join(root, "a (1).txt"), "");
	const { upload_id: id } = await init("a.txt");
	const v = await version("a.txt");
	await expect(manager.complete(id, {})).rejects.toMatchObject({ code: "already_exists", details: { target_kind: "file", target_version: v } });
	expect(await manager.complete(id, { mode: "auto-rename" })).toMatchObject({ path: "a (2).txt", size: 0 });
	expect(await readFile(join(root, "a.txt"), "utf8")).toBe("original");
});

it("rechecks stale versions and serializes two replacements preserving permissions", async () => {
	const path = join(root, "script");
	await writeFile(path, "old");
	await chmod(path, 0o751);
	const stale = await version("script");
	const a = await init("script");
	const b = await init("script");
	await writeFile(path, "updated");
	await expect(manager.complete(a.upload_id, { mode: "replace", expected_target_version: stale })).rejects.toMatchObject({ code: "target_changed" });
	const decision = { mode: "replace", expected_target_version: await version("script") };
	const results = await Promise.allSettled([a, b].map(item => manager.complete(item.upload_id, decision)));
	expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
	expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "target_changed" } });
	expect((await lstat(path)).mode & 0o777).toBe(0o751);
});

it("refuses protected paths, symlink parents, directory and symlink replacement", async () => {
	await mkdir(join(root, "folder"));
	await symlink("folder", join(root, "alias"));
	for (const parent of ["alias", ".nimblings/tmp/file-uploads", ".."]) {
		await expect(manager.init({ parent, name: "a", total_bytes: 0 })).rejects.toBeDefined();
	}
	for (const [name, status] of [["alias", 403], ["folder", 409]] as const) {
		const { upload_id } = await init(name);
		await expect(manager.complete(upload_id, { mode: "replace", expected_target_version: "1:2" })).rejects.toMatchObject({ status });
	}
});

it("reserves both quotas atomically and frees cancelled or completed slots", async () => {
	const results = await Promise.allSettled([init("a", 1.5 * 1024 ** 3), init("b", 1.5 * 1024 ** 3)]);
	expect(results[1]).toMatchObject({ reason: { code: "upload_quota_exceeded" } });
	const ids = await Promise.all(Array.from({ length: 7 }, (_, i) => init(String(i))));
	await expect(init()).rejects.toMatchObject({ code: "upload_quota_exceeded" });
	await manager.cancel(ids[0].upload_id);
	await manager.complete(ids[1].upload_id, {});
	await init("one");
	await init("two");
});

it.each(["marker", "link"])("blocks uncertain publication after a crash (%s)", async kind => {
	const { upload_id: id } = await init("dest", 2);
	await manager.close();
	const base = join(dir, id);
	if (kind === "marker") await writeFile(`${base}.publishing.json`, "{}");
	else await link(`${base}.part`, join(root, "dest"));
	manager = create();
	for (const attempt of [() => manager.head(id), () => patch(id, 0, "hi"), () => manager.complete(id, {})]) {
		await expect(attempt()).rejects.toMatchObject({ code: "publish_state_unknown" });
	}
	if (kind === "marker") {
		await manager.cancel(id);
		await expect(manager.head(id)).rejects.toMatchObject({ code: "upload_not_found" });
		return;
	}
	await expect(manager.cancel(id)).rejects.toMatchObject({ code: "publish_state_unknown" });
	now += 90000000;
	await manager.sweep();
	expect((await lstat(`${base}.part`)).size).toBe(0);
	if (kind === "link") expect((await lstat(join(root, "dest"))).size).toBe(0);
});

it("claims a dead PID lock, rejects a second live instance and releases on close", async () => {
	const lock = join(dir, "owner.lock");
	await mkdir(lock, { recursive: true });
	await writeFile(join(root, ".nimblings/.gitignore"), "custom");
	await writeFile(join(lock, "owner-stale.json"), JSON.stringify({ pid: 2147483647, token: "stale" }));
	const { upload_id } = await init();
	const other = create();
	await expect(other.head(upload_id)).rejects.toMatchObject({ code: "upload_manager_owned_by_another_instance" });
	await manager.close();
	expect((await other.head(upload_id)).offset).toBe(0);
	expect(await readFile(join(root, ".nimblings/.gitignore"), "utf8")).toBe("custom");
});

it("expires completed records before inactive parts without deleting published files", async () => {
	manager = create({ completedTtlMs: 1000, incompleteTtlMs: 60000 });
	const a = await init("a");
	const b = await init("b");
	await manager.complete(a.upload_id, {});
	now += 2000;
	await manager.sweep();
	await expect(manager.head(a.upload_id)).rejects.toMatchObject({ status: 404 });
	expect((await manager.head(b.upload_id)).offset).toBe(0);
	now += 60000;
	await manager.sweep();
	await expect(manager.head(b.upload_id)).rejects.toMatchObject({ status: 404 });
	expect((await lstat(join(root, "a"))).size).toBe(0);
});

it("HTTP preserves binary bytes, offsets, origin checks and early 413 close", async () => {
	const trustedHosts = new Set<string>();
	const explorer = createWorkspaceExplorerRouteHandler({ projectRoot: root, trustedHosts });
	const host = await listenAppServerNodeHttpServer(undefined, { workspaceFileRoute: explorer });
	trustedHosts.add(new URL(host.url).host);
	const url = `${host.url}/workspace/explorer/uploads`;
	const headers = { "x-nimblings-explorer": "1", origin: host.url };
	try {
		expect((await fetch(url, { method: "POST" })).status).toBe(403);
		const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ parent: "", name: "bin", total_bytes: 3 }) });
		expect(response.status).toBe(201);
		const { upload_id } = await response.json() as { upload_id: string };
		const target = `${url}/${upload_id}`;
		const send = (body: Buffer<ArrayBuffer>) => fetch(target, { method: "PATCH", headers: { ...headers, "upload-offset": "0" }, body });
		const tooLarge = await send(Buffer.alloc(4 * 1024 ** 2 + 1));
		expect(tooLarge.status).toBe(413);
		expect(tooLarge.headers.get("connection")).toBe("close");
		await tooLarge.text();
		const bytes = Buffer.from([0, 255, 128]);
		expect((await send(bytes)).headers.get("upload-offset")).toBe("3");
		const conflict = await send(bytes);
		expect(conflict.status).toBe(409);
		expect(conflict.headers.get("upload-offset")).toBe("3");
		expect(await conflict.json()).toMatchObject({ code: "offset_mismatch", offset: 3 });
		const head = await fetch(target, { method: "HEAD", headers });
		expect(head.headers.get("upload-state")).toBe("uploading");
		expect(head.headers.get("upload-length")).toBe("3");
		expect(head.headers.get("upload-offset")).toBe("3");
		expect((await fetch(`${target}/complete`, { method: "POST", headers, body: "{}" })).status).toBe(200);
		expect(await readFile(join(root, "bin"))).toEqual(bytes);
		expect((await fetch(target, { method: "DELETE", headers })).status).toBe(409);
	} finally {
		await explorer.close();
		await host.close();
	}
});

it("never follows a symlink in the staging chain", async () => {
	await mkdir(join(root, "elsewhere"));
	await symlink("elsewhere", join(root, ".nimblings"));
	await expect(init()).rejects.toMatchObject({ status: 403 });
	await expect(lstat(join(root, "elsewhere/tmp"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects a replaced staging inode and only expires UUID orphans", async () => {
	const { upload_id: id } = await init("a", 1);
	const path = join(dir, `${id}.part`);
	await link(path, join(root, "old"));
	await rm(path);
	await writeFile(path, "");
	await expect(patch(id, 0, "a")).rejects.toMatchObject({ code: "invalid_upload_part" });
	await manager.close();
	const orphan = join(dir, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.part");
	await writeFile(orphan, "");
	await writeFile(join(dir, "unrelated.part"), "");
	now += 90000000;
	manager = create();
	await init("another");
	await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
	expect((await lstat(join(dir, "unrelated.part"))).size).toBe(0);
	expect((await lstat(path)).size).toBe(0);
});

it("drains pending chunks before releasing ownership", async () => {
	const { upload_id: id } = await init("blob", 2);
	const writes = [patch(id, 0, "x"), patch(id, 1, "y")];
	await manager.close();
	await Promise.all(writes);
	expect((await create().head(id)).offset).toBe(2);
});

it("revalidates the parent at publication and keeps the part available for retry", async () => {
	const parent = join(root, "parent");
	await mkdir(parent);
	const { upload_id } = await manager.init({ parent: "parent", name: "item", total_bytes: 0 });
	await rm(parent, { recursive: true });
	await symlink(root, parent);
	await expect(manager.complete(upload_id, {})).rejects.toMatchObject({ status: 403 });
	await expect(lstat(join(root, "item"))).rejects.toMatchObject({ code: "ENOENT" });
	await rm(parent);
	await mkdir(parent);
	expect(await manager.complete(upload_id, {})).toMatchObject({ path: "parent/item" });
});

it("reclaims missing parts during restore and cleanup without reserving quota", async () => {
	const first = await init("first", 4);
	await manager.close();
	await rm(join(dir, `${first.upload_id}.part`));
	manager = create({ maxActiveUploads: 1, maxTotalBytes: 4 });
	const next = await init("next", 4);
	await expect(lstat(join(dir, `${first.upload_id}.json`))).rejects.toMatchObject({ code: "ENOENT" });
	await rm(join(dir, `${next.upload_id}.part`));
	await manager.sweep();
	await init("third", 4);
});

it("skips missing staging and sweeps expired uploads before any request", async () => {
	await manager.restoreExisting();
	await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
	const { upload_id } = await init();
	await manager.close();
	now += 2 * 86400000;
	manager = create();
	await manager.restoreExisting();
	await expect(lstat(join(dir, upload_id + ".part"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("cleans corrupt uploads at startup without reserving quota", async () => {
	const bad = await init("bad", 10);
	await patch(bad.upload_id, 0, "abc");
	const good = await init("good", 1);
	await manager.close();
	await writeFile(join(dir, `${bad.upload_id}.json`), "{");
	const base = join(dir, bad.upload_id);
	await writeFile(base + ".publishing.json", "{}");
	await writeFile(base + ".tmp", "temp");
	manager = create({ maxTotalBytes: 5 });
	await manager.restoreExisting();
	for (const suffix of [".json", ".part", ".publishing.json", ".tmp"])
		await expect(lstat(base + suffix)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await manager.head(good.upload_id)).toMatchObject({ offset: 0 });
	await expect(manager.head(bad.upload_id)).rejects.toMatchObject({ status: 404 });
	await init("fits", 4);
});

it("tightens only the existing private staging directory", async () => {
	await mkdir(dir, { recursive: true });
	await chmod(dir, 0o755);
	await chmod(join(dir, ".."), 0o755);
	await init();
	expect((await lstat(dir)).mode & 0o777).toBe(0o700);
	expect((await lstat(join(dir, ".."))).mode & 0o777).toBe(0o755);
});

it("fits an auto-renamed multibyte extension within 255 bytes", async () => {
	const name = `a.${"€".repeat(84)}`;
	await writeFile(join(root, name), "old");
	const { upload_id } = await init(name);
	const saved = await manager.complete(upload_id, { mode: "auto-rename" });
	expect(Buffer.byteLength(saved.name)).toBeLessThanOrEqual(255);
	expect(saved.name).toMatch(/ \(1\)\.€+$/);
	expect(await readFile(join(root, name), "utf8")).toBe("old");
});

it("detects atomic inode replacement with identical size and mtime and computes chained prefix digests", async () => {
	const target = join(root, "atomic.txt");
	const fixed = new Date(1_700_000_000_000);
	await writeFile(target, "AAA");
	await utimes(target, fixed, fixed);
	const { upload_id: id } = await init("atomic.txt", 4);
	await patch(id, 0, "12");
	const digestState = await manager.head(id, { digest: true });
	expect(digestState.digest).toBe(createHash("sha256").update("12").digest("hex"));
	await patch(id, 2, "34");
	let targetVersion = "";
	try {
		await manager.complete(id, {});
	} catch (error) {
		targetVersion = (error as { details?: { target_version?: string } }).details?.target_version ?? "";
	}
	expect(targetVersion).toBeTruthy();
	const next = join(root, "atomic.next");
	await writeFile(next, "BBB");
	await utimes(next, fixed, fixed);
	await rename(next, target);
	await expect(manager.complete(id, { mode: "replace", expected_target_version: targetVersion })).rejects.toMatchObject({ code: "target_changed" });
	expect(await readFile(target, "utf8")).toBe("BBB");
});
