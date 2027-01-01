import { link, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listenAppServerNodeHttpServer, type AppServerNodeHttpListener } from "../../../../../server/http/nodeListener";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";

let root: string;
let trash: string;
let host: AppServerNodeHttpListener;
let explorer: ReturnType<typeof createWorkspaceExplorerRouteHandler>;

async function start(trashDir: string | null) {
	const trustedHosts = new Set<string>();
	explorer = createWorkspaceExplorerRouteHandler({ projectRoot: root, trustedHosts, trashDir, activeDbPaths: () => [join(root, "db")] });
	host = await listenAppServerNodeHttpServer(undefined, { workspaceFileRoute: explorer });
	trustedHosts.add(new URL(host.url).host);
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nimblings-ops-"));
	trash = join(root, "trash");
	await mkdir(trash);
	await mkdir(join(root, "src"));
	await writeFile(join(root, "src/a.ts"), "source");
	await start(trash);
});

afterEach(async () => {
	await explorer.close();
	await host.close();
	await rm(root, { recursive: true, force: true });
});

async function post(action: string, body: object, status = action === "copy" ? 201 : 200, origin = host.url) {
	const response = await fetch(host.url + "/workspace/explorer/" + action, {
		method: "POST", headers: { origin, "x-nimblings-explorer": "1" }, body: JSON.stringify(body),
	});
	const result = await response.json();
	expect(response.status, JSON.stringify(result)).toBe(status);
	return result;
}

it("renames and moves without overwriting conflicting siblings", async () => {
	expect(await post("move", { from: "src/a.ts" })).toMatchObject({ moved: false });
	expect(await post("move", { from: "src/a.ts", new_name: "b.ts" })).toMatchObject({ path: "src/b.ts", moved: true });
	await writeFile(join(root, "b.ts"), "original");
	const move = { from: "src/b.ts", to_dir: "" };
	expect(await post("move", move, 409)).toEqual({ code: "target_exists", path: "b.ts", message: "Destination already exists." });
	expect(await post("move", { ...move, mode: "auto-rename" })).toMatchObject({ name: "b (2).ts", kind: "file" });
	expect(await readFile(join(root, "b.ts"), "utf8")).toBe("original");
	expect(await readFile(join(root, "b (2).ts"), "utf8")).toBe("source");
	expect(await post("move", { from: "src", new_name: "lib" })).toMatchObject({ path: "lib", kind: "dir" });
});

it("copies exclusively, counts nested entries and skips links", async () => {
	await symlink(trash, join(root, "src/link"));
	await post("copy", { from: "src/link" }, 403);
	await post("move", { from: "src/link" }, 403);
	await post("copy", { from: "src", mode: "create" }, 409);
	expect(await post("copy", { from: "src" })).toMatchObject({ path: "src (copy)", entries_copied: 2, skipped_symlinks: 1 });
	expect(await readFile(join(root, "src (copy)/a.ts"), "utf8")).toBe("source");
	const copies = await Promise.all([1, 2].map(() => post("copy", { from: "src/a.ts" })));
	expect(copies.map(copy => copy.name).sort()).toEqual(["a (copy 2).ts", "a (copy).ts"]);
});

it("limits total copy size before creating the destination", async () => {
	await truncate(join(root, "src/a.ts"), 256 * 1024 * 1024);
	await writeFile(join(root, "src/b"), "x");
	expect(await post("copy", { from: "src" }, 413)).toMatchObject({ code: "copy_limit_exceeded" });
	await expect(readFile(join(root, "src (copy)/b"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("protects roots, invalid targets, active database aliases and staging descendants", async () => {
	await mkdir(join(root, "src/sub"));
	await mkdir(join(root, ".nimblings/tmp/file-uploads"), { recursive: true });
	await writeFile(join(root, "db"), "active");
	await link(join(root, "db"), join(root, "src/sub/alias"));
	for (const action of ["move", "copy", "delete"]) {
		for (const path of ["", "../escape"]) await post(action, { from: path, path }, 400);
		for (const path of ["src", "db", ".nimblings"]) await post(action, { path, from: path, permanent: true }, 403);
		await post(action, { path: "src", from: "src" }, 403, "https://example.com");
		if (action === "delete") continue;
		for (const to_dir of ["src", "src/sub"]) {
			expect(await post(action, { from: "src", to_dir }, 400)).toMatchObject({ code: "invalid_target" });
		}
		await post(action, { from: "src/a.ts", new_name: "../out" }, 400);
	}
});

it("preserves existing Trash items and refuses symlink Trash directories", async () => {
	await writeFile(join(trash, "a.ts"), "old");
	expect(await post("delete", { path: "src/a.ts" })).toEqual({ path: "src/a.ts", trashed: true });
	expect(await readFile(join(trash, "a.ts"), "utf8")).toBe("old");
	expect(await readFile(join(trash, "a.ts 2"), "utf8")).toBe("source");
	await rm(trash, { recursive: true });
	await symlink(root, trash);
	expect(await post("delete", { path: "src" }, 409)).toMatchObject({ code: "trash_unavailable" });
});

it("requires explicit permanent confirmation and never follows nested links", async () => {
	await explorer.close();
	await host.close();
	await start(null);
	await symlink(trash, join(root, "src/link"));
	await writeFile(join(trash, "keep"), "keep");
	expect(await post("delete", { path: "src", permanent: "true" }, 409)).toMatchObject({ code: "trash_unavailable" });
	expect(await readFile(join(root, "src/a.ts"), "utf8")).toBe("source");
	expect(await post("delete", { path: "src", permanent: true })).toEqual({ path: "src", trashed: false });
	expect(await readFile(join(trash, "keep"), "utf8")).toBe("keep");
	await post("delete", { path: "src" }, 404);
});

it("counts skipped links toward the copy entry limit", async () => {
	for (let i = 0; i < 2000; i += 50) {
		await Promise.all(Array.from({ length: 50 }, (_, j) => symlink("a.ts", join(root, "src/link-" + (i + j)))));
	}
	expect(await post("copy", { from: "src" }, 413)).toMatchObject({ code: "copy_limit_exceeded" });
});

it("collapses selected descendants with segment boundaries and isolates protected failures", async () => {
	await mkdir(join(root, "foo"));
	await writeFile(join(root, "foo/a"), "a");
	await writeFile(join(root, "foobar"), "b");
	await writeFile(join(root, "db"), "active");
	await link(join(root, "db"), join(root, "src/alias"));
	expect(await post("batch-delete", { paths: ["foo/a", "foo", "db", "src", "foo", "foobar"] })).toEqual({
		deleted: [{ path: "foo", trashed: true }, { path: "foobar", trashed: true }],
		failed: ["db", "src"].map(path => ({ path, code: "forbidden", message: expect.any(String) })),
	});
	expect(await readFile(join(trash, "foo/a"), "utf8")).toBe("a");
	expect(await readFile(join(root, "db"), "utf8")).toBe("active");
});

it("validates the entire raw batch before deleting anything", async () => {
	for (const paths of [null, [], "src", Array(201).fill("src"), ...["", "src/..", "/a", 1].map(value => ["src", value])]) {
		await post("batch-delete", { paths, permanent: true }, 400);
	}
	await post("batch-delete", { paths: ["src"], permanent: "true" }, 400);
	await post("batch-delete", { paths: ["src", "a".repeat(128 * 1024)] }, 413);
	expect(await readFile(join(root, "src/a.ts"), "utf8")).toBe("source");
});

it("accepts a batch larger than 16 KiB and reports unavailable Trash separately", async () => {
	const paths = Array.from({ length: 100 }, (_, i) => "x".repeat(180) + i);
	await Promise.all(paths.map(path => writeFile(join(root, path), "")));
	expect((await post("batch-delete", { paths })).deleted).toHaveLength(paths.length);
	await rm(trash, { recursive: true });
	const result = await post("batch-delete", { paths: ["src", "missing"] });
	expect(result).toMatchObject({ deleted: [], failed: [{ path: "src", code: "trash_unavailable" }, { path: "missing", code: "not_found" }] });
	expect(await readFile(join(root, "src/a.ts"), "utf8")).toBe("source");
	expect(await post("batch-delete", { paths: ["src"], permanent: true })).toEqual({ deleted: [{ path: "src", trashed: false }], failed: [] });
});
