import { link, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listenAppServerNodeHttpServer, type AppServerNodeHttpListener } from "../../../../../server/http/nodeListener";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";
import { createWorkspaceFileRouteHandler } from "../../../../../server/http/workspaceFileRoutes";

const base = "/workspace/explorer";
const marker = { "x-nimblings-explorer": "1" };
let root: string;
let host: AppServerNodeHttpListener;
let explorer: ReturnType<typeof createWorkspaceExplorerRouteHandler>;
let now: number;
let trusted: Set<string>;
let databases: string[];

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nimblings-explorer-"));
	now = Date.now();
	databases = [];
	trusted = new Set();
	vi.stubEnv("NIMBLINGS_HOME", join(root, "runtime"));
	const input = { projectRoot: root, activeDbPaths: () => databases };
	const legacy = createWorkspaceFileRouteHandler(input);
	explorer = createWorkspaceExplorerRouteHandler({ ...input, trustedHosts: trusted, now: () => now });
	host = await listenAppServerNodeHttpServer(undefined, {
		workspaceFileRoute: async (request, response) => await legacy(request, response) || explorer(request, response),
	});
	trusted.add(new URL(host.url).host);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await explorer.close();
	await host?.close();
	await rm(root, { recursive: true, force: true });
});

function get(path: string, headers: Record<string, string> = {}) {
	return fetch(`${host.url}${base}${path}`, { headers: { ...marker, ...headers } });
}

function post(path: string, value: unknown, origin: string | null = host.url) {
	return fetch(`${host.url}${base}${path}`, {
		method: "POST",
		headers: { ...marker, "content-type": "application/json", ...(origin ? { origin } : {}) },
		body: JSON.stringify(value),
	});
}

it("rejects trash requests and only unlinks the symlink on permanent deletion", async () => {
	await writeFile(join(root, "target"), "keep");
	await symlink("target", join(root, "link"));
	for (const route of ["/delete", "/batch-delete"]) {
		const response = await post(route, { path: "link", paths: ["link"], permanent: false });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "trash_unsupported" });
	}
	expect(await (await post("/delete", { path: "link" })).json()).toEqual({ path: "link" });
	expect((await post("/delete", { path: "link" })).status).toBe(404);
	await mkdir(join(root, ".nimblings/tmp/file-uploads"), { recursive: true });
	expect((await post("/delete", { path: ".nimblings" })).status).toBe(403);
	expect(await readFile(join(root, "target"), "utf8")).toBe("keep");
});

it("requires a trusted host, Explorer marker, same-origin metadata and exact write origin", async () => {
	expect((await fetch(`${host.url}${base}/tree`)).status).toBe(403);
	expect((await get("/tree", { "sec-fetch-site": "cross-site" })).status).toBe(403);
	expect((await get("/tree", { "sec-fetch-site": "same-site" })).status).toBe(403);
	for (const origin of [null, "null", "https://example.org"]) {
		expect((await post("/mkdir", { parent: "", name: "unsafe" }, origin)).status).toBe(403);
	}
	trusted.clear();
	const denied = await get("/tree");
	expect(denied.status).toBe(403);
	for (const [key, value] of Object.entries({
		"cache-control": "no-store", "x-content-type-options": "nosniff",
		"cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer",
	})) expect(denied.headers.get(key)).toBe(value);
});

it("preserves literal names and allows project control files only through Explorer", async () => {
	await mkdir(join(root, ".nimblings"));
	await mkdir(join(root, ".git"));
	for (const name of [".nimblings/project.json", ".env", ".git/config", "Makefile", "100%.txt", "a#b.md", "a?b.txt", "+plus.txt", "café", " spaced ", "%2F"]) {
		await writeFile(join(root, name), name);
		const encoded = name.split("/").map(encodeURIComponent).join("/");
		expect(await (await get(`/files/${encoded}`)).text()).toBe(name);
		if (name.startsWith(".")) expect((await fetch(`${host.url}/workspace/files/${encoded}`)).status).toBe(403);
	}
	for (const ext of ["html", "htm", "js", "mjs", "cjs", "svg", "xml", "css"]) {
		await writeFile(join(root, `test.${ext}`), "source");
		expect((await get(`/files/test.${ext}`)).headers.get("content-type")).toBe("text/plain; charset=utf-8");
	}
});

it("protects temporary and live database files on both routes and hides them from listings", async () => {
	await mkdir(join(root, ".nimblings/tmp/file-uploads"), { recursive: true });
	await mkdir(join(root, "runtime"));
	const names = ["runtime/key", ".nimblings/tmp/file-uploads/a.part", "live.sqlite", "live.sqlite-wal", "live.sqlite-shm", "live.sqlite-journal"];
	for (const name of names) await writeFile(join(root, name), "private");
	expect((await get("/files/live.sqlite")).status).toBe(200);
	databases.push(join(root, "live.sqlite"));
	await link(join(root, "live.sqlite"), join(root, "alias"));
	await link(join(root, ".nimblings/tmp/file-uploads/a.part"), join(root, "staged"));
	names.push("alias", "staged");
	for (const name of names) {
		expect((await get(`/files/${name}`)).status).toBe(403);
		expect((await fetch(`${host.url}/workspace/files/${name}`)).status).toBe(403);
	}
	expect(await (await get("/tree")).json()).toMatchObject({
		workspace_root: root, workspace_name: basename(root),
		entries: [{ name: ".nimblings", kind: "dir" }],
	});
	expect(await (await get("/tree?path=.nimblings/tmp")).json()).toMatchObject({ entries: [] });
	expect((await get("/tree?path=runtime")).status).toBe(403);
	await rm(join(root, "live.sqlite"));
	expect((await get("/files/live.sqlite-wal")).status).toBe(403);
});

it("rejects traversal, malformed paths, symlinks and directories as files", async () => {
	await writeFile(join(root, "safe"), "ok");
	await symlink(join(root, "safe"), join(root, "alias"));
	await symlink(tmpdir(), join(root, "outside"));
	for (const path of ["alias", "outside/file"]) expect((await get(`/files/${path}`)).status).toBe(403);
	for (const path of ["%00", "bad%2Fpart", "%5C", "%ZZ", "abc//def", "a".repeat(256)]) {
		expect((await get(`/files/${path}`)).status).toBe(400);
	}
	expect((await get("/tree?path=..")).status).toBe(400);
	expect((await get("/tree?path=outside")).status).toBe(403);
	expect((await get("/files/runtime-missing")).status).toBe(404);
	await mkdir(join(root, "folder"));
	expect((await get("/files/folder")).status).toBe(400);
});

it("binds native downloads to a path and a 60 second window", async () => {
	await writeFile(join(root, "a#%.txt"), "data");
	const token = await post("/download-token", { path: "a#%.txt" });
	const { url } = await token.json() as { url: string };
	const download = await fetch(host.url + url);
	expect(download.headers.get("content-disposition")).toContain("attachment");
	expect(await download.text()).toBe("data");
	expect((await fetch(host.url + url.replace("a%23%25.txt", "other"))).status).toBe(403);
	now += 60_000;
	expect((await fetch(host.url + url)).status).toBe(403);
});

it("paginates matching names and detects changed directories", async () => {
	for (const name of ["aa", "ab", "b"]) await writeFile(join(root, name), name);
	const first = await (await get("/tree?prefix=a&limit=1")).json() as { next_cursor: string; entries: { name: string }[] };
	expect(first.entries).toHaveLength(1);
	const second = await (await get(`/tree?prefix=a&cursor=${first.next_cursor}`)).json() as typeof first;
	expect([...first.entries, ...second.entries].map(item => item.name).sort()).toEqual(["aa", "ab"]);
	const page = await (await get("/tree?limit=1")).json() as typeof first;
	await utimes(root, 1, 1);
	const changed = await get(`/tree?cursor=${page.next_cursor}`);
	expect(changed.status).toBe(409);
	expect(await changed.json()).toMatchObject({ code: "directory_changed" });
	await Promise.all([
		...Array.from({ length: 12 }, (_, i) => writeFile(join(root, `concurrent-${i}`), "x")),
		...Array.from({ length: 8 }, async () => {
			const res = await get("/tree");
			expect(res.status).toBe(200);
		}),
	]);
});

it("returns a continuation even for an empty filtered scan window", async () => {
	for (let i = 0; i < 5100; i += 100) {
		await Promise.all(Array.from({ length: 100 }, (_, n) => writeFile(join(root, String(i + n)), "")));
	}
	const page = await (await get("/tree?prefix=no-match")).json() as { next_cursor: string };
	expect(page).toMatchObject({ entries: [], truncated: true });
	expect(page.next_cursor).toBeTypeOf("string");
	expect(await (await get(`/tree?prefix=no-match&cursor=${page.next_cursor}`)).json()).toMatchObject({ entries: [], truncated: false });
});

it("creates one folder, checks collisions, parent and body size", async () => {
	const create = (parent: string, name: string) => post("/mkdir", { parent, name });
	const created = await create("", "folder");
	expect(created.status).toBe(201);
	expect(await created.json()).toMatchObject({ path: "folder", kind: "dir" });
	expect((await create("", "folder")).status).toBe(409);
	expect((await create("missing", "x")).status).toBe(404);
	for (const name of ["", ".", "..", "a/b", "a\\b", "\0", "€€".repeat(50)]) expect((await create("", name)).status).toBe(400);
	await symlink(join(root, "folder"), join(root, "alias"));
	expect((await create("alias", "x")).status).toBe(403);
	const oversized = await create("", "a".repeat(16384));
	expect(oversized.status).toBe(413);
	expect(oversized.headers.get("connection")).toBe("close");
});

it("creates one empty file, checks collisions, parent, symlinks and body size", async () => {
	const create = (parent: string, name: string) => post("/create-file", { parent, name });
	const created = await create("", "notes.md");
	expect(created.status).toBe(201);
	expect(await created.json()).toMatchObject({ path: "notes.md", name: "notes.md", kind: "file", size: 0 });
	expect(await (await get("/files/notes.md")).text()).toBe("");
	expect((await create("", "notes.md")).status).toBe(409);
	await mkdir(join(root, "sub"));
	const nested = await create("sub", "icon.svg");
	expect(nested.status).toBe(201);
	expect(await nested.json()).toMatchObject({ path: "sub/icon.svg", name: "icon.svg", kind: "file", size: 0 });
	expect((await create("", "sub")).status).toBe(409);
	expect((await create("missing", "x.txt")).status).toBe(404);
	for (const name of ["", ".", "..", "a/b", "a\\b", "\0", "€€".repeat(50)]) expect((await create("", name)).status).toBe(400);
	await symlink(join(root, "sub"), join(root, "alias"));
	expect((await create("alias", "x.txt")).status).toBe(403);
	const oversized = await create("", "a".repeat(16384));
	expect(oversized.status).toBe(413);
	expect(oversized.headers.get("connection")).toBe("close");
});

it("serves ranges, ignores If-Range without a strong validator, and reports empty files", async () => {
	await writeFile(join(root, "file"), "abc");
	await writeFile(join(root, "empty"), "");
	const range = { range: "bytes=1-2" };
	const partial = await get("/files/file", range);
	expect(partial.status).toBe(206);
	expect(partial.headers.get("content-range")).toBe("bytes 1-2/3");
	expect(partial.headers.get("x-file-size")).toBe("3");
	expect(await partial.text()).toBe("bc");
	const full = await get("/files/file", { ...range, "if-range": '"version"' });
	expect(full.status).toBe(200);
	expect(await full.text()).toBe("abc");
	const head = await fetch(`${host.url}${base}/files/file`, { method: "HEAD", headers: marker });
	expect(head.headers.get("content-length")).toBe("3");
	expect(head.headers.get("x-file-mtime-ms")).toBeTruthy();
	expect((await get("/files/empty")).status).toBe(200);
	const empty = await get("/files/empty", range);
	expect(empty.status).toBe(416);
	expect(empty.headers.get("content-range")).toBe("bytes */0");
	const boundedEmpty = await get("/files/empty", { "x-nimblings-preview-limit": "1024" });
	expect(boundedEmpty.status).toBe(200);
	expect(boundedEmpty.headers.get("content-length")).toBe("0");
	const boundedFile = await get("/files/file", { "x-nimblings-preview-limit": "1" });
	expect(boundedFile.status).toBe(200);
	expect(boundedFile.headers.get("x-file-size")).toBe("3");
	expect(await boundedFile.text()).toBe("ab");
});

it("sorts directories before files across paginated listings and matches prefixes case-insensitively", async () => {
	await mkdir(join(root, "big"));
	for (let i = 0; i < 6; i++) await writeFile(join(root, "big", `file-${i}.txt`), "x");
	await writeFile(join(root, "big", "Readme-Upper.md"), "x");
	await mkdir(join(root, "big", "zeta-dir"));
	await mkdir(join(root, "big", "alpha-dir"));
	const page1 = await (await get("/tree?path=big&limit=4")).json() as { entries: { name: string; kind: string }[]; next_cursor: string | null };
	expect(page1.entries.slice(0, 2)).toMatchObject([{ name: "alpha-dir", kind: "dir" }, { name: "zeta-dir", kind: "dir" }]);
	expect(page1.next_cursor).toBeTruthy();
	const filtered = await (await get("/tree?path=big&prefix=readme")).json() as { entries: { name: string }[] };
	expect(filtered.entries.map(e => e.name)).toEqual(["Readme-Upper.md"]);
});
