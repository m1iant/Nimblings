import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listenAppServerNodeHttpServer, type AppServerNodeHttpListener } from "../../../../../server/http/nodeListener";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";
import { fileVersion, serializeDirectory } from "../../../../../server/http/workspacePathPolicy";

vi.mock("node:fs/promises", async importOriginal => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return { ...fs, rename: vi.fn(fs.rename) };
});

const activeDbPaths = vi.fn<() => string[]>();
let root: string;
let host: AppServerNodeHttpListener;
let explorer: ReturnType<typeof createWorkspaceExplorerRouteHandler>;
const trusted = new Set<string>();
const marker = { "x-nimblings-explorer": "1" };
const url = (name: string) => `${host.url}/workspace/explorer/files/${name}`;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nimblings-edit-"));
	vi.stubEnv("NIMBLINGS_HOME", join(root, "runtime"));
	activeDbPaths.mockReset().mockReturnValue([join(root, "db")]);
	explorer = createWorkspaceExplorerRouteHandler({
		projectRoot: root, trustedHosts: trusted, activeDbPaths,
	});
	host = await listenAppServerNodeHttpServer(undefined, { workspaceFileRoute: explorer });
	trusted.add(new URL(host.url).host);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	trusted.clear();
	await explorer.close();
	await host.close();
	await rm(root, { recursive: true, force: true });
});

function put(body: object, name = "a.txt", origin = host.url) {
	return fetch(url(name), { method: "PUT", headers: { ...marker, origin }, body: JSON.stringify(body) });
}

it("accepts a full 2 MiB of tabs with JSON escaping", async () => {
	const content = "\t".repeat(2 * 1024 * 1024);
	expect((await put({ mode: "recreate", content })).status).toBe(201);
	expect(await readFile(join(root, "a.txt"), "utf8")).toBe(content);
});

it("refreshes active databases after waiting for the workspace root lock", async () => {
	await mkdir(join(root, "nested"));
	const db = join(root, "nested/db");
	let request!: Promise<Response>;
	await serializeDirectory(await realpath(root), async () => {
		request = put({ mode: "recreate", content: "mine" }, "nested/db");
		await vi.waitFor(() => expect(activeDbPaths).toHaveBeenCalledTimes(1));
		activeDbPaths.mockReturnValue([db]);
	});
	expect((await request).status).toBe(403);
	await expect(stat(db)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reports a conflict when another inode replaces the published file before lstat", async () => {
	const path = join(root, "a.txt");
	await writeFile(path, "base");
	const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(rename).mockImplementationOnce(async (from, to) => {
		await fs.rename(from, to);
		await writeFile(join(root, "other"), "external");
		await fs.rename(join(root, "other"), to);
	});
	const result = await put({ content: "mine", expected_version: fileVersion(await stat(path)) });
	expect(result.status).toBe(409);
	expect(await result.json()).toMatchObject({ code: "target_changed", disk_content: "external" });
});

it("versions GET, HEAD and atomic saves consistently and preserves mode and bytes", async () => {
	const path = join(root, "a.txt");
	await writeFile(path, "old");
	await chmod(path, 0o751);
	const before = await stat(path);
	const expected_version = fileVersion(before);
	for (const method of ["GET", "HEAD"]) {
		const response = await fetch(url("a.txt"), { method, headers: marker });
		expect(response.headers.get("x-file-version")).toBe(expected_version);
		await response.text();
	}
	const content = "\uFEFF€\r\n";
	const response = await put({ content, expected_version });
	expect(response.status).toBe(200);
	const after = await stat(path);
	expect(after.ino).not.toBe(before.ino);
	expect(after.mode & 0o777).toBe(0o751);
	expect(await readFile(path, "utf8")).toBe(content);
	expect(await response.json()).toMatchObject({ path: "a.txt", size: Buffer.byteLength(content), version: fileVersion(after) });
});

it("serializes competing edits and reports disk text, binary or oversized conflicts", async () => {
	const path = join(root, "a.txt");
	await writeFile(path, "base");
	const expected_version = fileVersion(await stat(path));
	const results = await Promise.all(["one", "two"].map(content => put({ content, expected_version })));
	expect(results.map(r => r.status).sort()).toEqual([200, 409]);
	expect(await results.find(r => r.status === 409)!.json()).toMatchObject({
		code: "target_changed", current_version: fileVersion(await stat(path)), disk_content: await readFile(path, "utf8"), disk_size: 3,
	});
	for (const [bytes, flag] of [["a\0b", "disk_binary"], ["x".repeat(2097153), "disk_too_large"]] as const) {
		await writeFile(path, bytes);
		const result = await (await put({ content: "", expected_version })).json();
		expect(result).toMatchObject({ code: "target_changed", [flag]: true });
		expect(result).not.toHaveProperty("disk_content");
	}
});

it("recreates exclusively, detects reappearance and chooses free copy names", async () => {
	const missing = await put({ content: "", expected_version: "old" });
	expect(missing.status).toBe(409);
	expect(await missing.json()).toMatchObject({ code: "target_deleted" });
	const created = await put({ mode: "recreate", content: "disk" });
	expect(created.status).toBe(201);
	expect(await created.json()).toMatchObject({ version: fileVersion(await stat(join(root, "a.txt"))) });
	const conflict = await put({ mode: "recreate", content: "mine" });
	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toMatchObject({ code: "target_changed", disk_content: "disk" });
	for (const name of ["a (edited).txt", "a (edited 2).txt"]) {
		const response = await put({ mode: "save-as-copy", content: name });
		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({ name, path: name });
		expect(await readFile(join(root, name), "utf8")).toBe(name);
	}
	expect(await readFile(join(root, "a.txt"), "utf8")).toBe("disk");
});

it("rejects protected paths, aliases, directories, invalid input and untrusted writes", async () => {
	await mkdir(join(root, "dir"));
	await writeFile(join(root, "db"), "secret");
	await link(join(root, "db"), join(root, "alias"));
	await symlink("db", join(root, "sym"));
	const body = { content: "new", mode: "recreate" };
	for (const name of ["sym", "db", "alias", "runtime"]) expect((await put(body, name)).status).toBe(403);
	expect((await put(body, "dir")).status).toBe(409);
	expect((await put({ content: "new" })).status).toBe(400);
	expect(await (await put({ ...body, content: "\0" })).json()).toMatchObject({ code: "invalid_content" });
	for (const content of ["€".repeat(700000), "x".repeat(4194305)]) expect((await put({ ...body, content })).status).toBe(413);
	expect((await put(body, "a.txt", "https://example.org")).status).toBe(403);
	trusted.clear();
	expect((await put(body)).status).toBe(403);
});
