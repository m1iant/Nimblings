import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkspaceExplorerRouteHandler } from "../../../../../server/http/workspaceExplorerRoutes";
import { searchWorkspace } from "../../../../../server/http/workspaceExplorerSearch";
import { createWorkspacePathPolicy } from "../../../../../server/http/workspacePathPolicy";

let root: string;
let explorer: ReturnType<typeof createWorkspaceExplorerRouteHandler>;
let databases: string[];

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nimblings-search-"));
	vi.stubEnv("NIMBLINGS_HOME", join(root, "runtime"));
	databases = [];
	explorer = createWorkspaceExplorerRouteHandler({ projectRoot: root, activeDbPaths: () => databases, trustedHosts: new Set(["localhost"]) });
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await explorer.close();
	await rm(root, { recursive: true, force: true });
});

async function get(path: string, headers: Record<string, string> = {}) {
	const request = Object.assign(new EventEmitter(), {
		url: "/workspace/explorer" + path, method: "GET", headers: { host: "localhost", "x-nimblings-explorer": "1", ...headers },
	});
	let status = 0;
	let body = "";
	const response = Object.assign(new EventEmitter(), {
		setHeader() {}, writeHead(code: number) { status = code; }, end(value: string) { body = value; },
	});
	await explorer(request as unknown as IncomingMessage, response as unknown as ServerResponse);
	return { status, body: JSON.parse(body) };
}

it("distinguishes rg no-match from failure after stdout closes", async () => {
	vi.stubEnv("PATH", root);
	for (const code of [1, 2]) {
		await writeFile(join(root, "rg"), "#!/bin/sh\nexec 1>&-\nexit " + code, { mode: 0o755 });
		const result = await get("/search-files?q=needle");
		if (code === 1) expect(result).toMatchObject({ status: 200, body: { matches: [] } });
		else expect(result).toMatchObject({ status: 500, body: { code: "search_failed" } });
	}
});

it("protects companions of both the opened and resolved database names", async () => {
	await writeFile(join(root, "actual"), "db");
	await symlink("actual", join(root, "opened"));
	databases.push(join(root, "opened"));
	for (const name of ["opened-wal", "actual-wal"]) await writeFile(join(root, name), "secret");
	expect((await get("/search-files?q=wal")).body.matches).toEqual([]);
});

for (const engine of ["rg", "native"]) {
	it(`searches only safe workspace files with ${engine}`, async () => {
		if (engine === "native") vi.stubEnv("PATH", root);
		for (const dir of ["demo", "runtime", ".git", ".nimblings/tmp/file-uploads"]) await mkdir(join(root, dir), { recursive: true });
		const db = join(root, "demo.db");
		databases.push(db);
		for (const name of ["demo.db", "demo.db-wal", "runtime/demo", ".git/demo", ".nimblings/tmp/file-uploads/demo"]) {
			await writeFile(join(root, name), "a.*");
		}
		await link(db, join(root, "demo-alias"));
		await link(join(root, ".nimblings/tmp/file-uploads/demo"), join(root, "demo-part"));
		await writeFile(join(root, "demo/x"), "abc");
		await writeFile(join(root, ".demo.txt"), "abc\n😀A.*\n" + "x".repeat(300) + "a.*");
		await symlink(join(root, ".demo.txt"), join(root, "demo-link"));
		await symlink(join(root, "demo"), join(root, "demo-dir"));
		const files = (await get("/search-files?q=DEMO")).body;
		expect(files).toEqual({ query: "DEMO", matches: [
			{ path: "demo", name: "demo", kind: "dir" },
			{ path: ".demo.txt", name: ".demo.txt", kind: "file" },
			{ path: "demo/x", name: "x", kind: "file" },
		], truncated: false });
		expect((await get("/search-files?q=demo&limit=1")).body).toMatchObject({ matches: [files.matches[0]], truncated: true });
		expect((await get("/search-files?q=DEMO&include=**/*")).body).toEqual(files);
		const text = (await get("/search-text?q=a.*")).body;
		expect(text.matches).toHaveLength(2);
		expect((await get("/search-text?q=a.*&include=**/*")).body).toEqual(text);
		expect(text.matches[0]).toEqual({ path: ".demo.txt", line: 2, column: 3, preview: "😀A.*", match_start: 2, match_end: 5 });
		const last = text.matches[1];
		expect(last.preview.length).toBeLessThanOrEqual(160);
		expect(last.preview.slice(last.match_start, last.match_end)).toBe("a.*");
		expect((await get("/search-text?q=a.*&case=1")).body).toEqual({ query: "a.*", matches: [last], truncated: false, truncated_files: [], limit_reached: false });
		expect((await get("/search-text?q=a.*&limit=1")).body).toMatchObject({ matches: [text.matches[0]], truncated: true, truncated_files: [], limit_reached: true });
		await writeFile(join(root, "many"), "hit ".repeat(25));
		const many = (await get("/search-text?q=hit")).body;
		expect(many.matches).toHaveLength(20);
		expect(many).toMatchObject({ truncated: true, truncated_files: ["many"], limit_reached: false });
		expect((await get("/search-files?ignore=0&regex=1&q=runtime|file-uploads|demo-dir|%5C.git")).body.matches).toEqual([]);
		if (engine === "native") {
			await mkdir(join(root, "empty"));
			expect((await get("/search-files?q=empty")).body.matches).toEqual([{ path: "empty", name: "empty", kind: "dir" }]);
		}
	});
}

it("authorizes and validates search queries before scanning", async () => {
	for (const route of ["/search-files", "/search-text"]) {
		expect((await get(route, { "x-nimblings-explorer": "" })).status).toBe(403);
		expect((await get(route, { "sec-fetch-site": "cross-site" })).status).toBe(403);
		for (const query of ["q=x&limit=201", "limit=0", "limit=1.5", "q=%00", "q=a%0Ab"]) {
			expect((await get(route + "?" + query)).status).toBe(400);
		}
		expect((await get(route + (route.endsWith("files") ? "?q=++" : "?q="))).body).toMatchObject({ query: "", matches: [], truncated: false });
	}
});

it("skips binary and oversized files in both text engines", async () => {
	await writeFile(join(root, "binary"), "needle\0");
	await writeFile(join(root, "large"), "needle" + "x".repeat(2 * 1024 * 1024));
	expect((await get("/search-text?q=needle")).body.matches).toEqual([]);
	vi.stubEnv("PATH", root);
	expect((await get("/search-text?q=needle")).body.matches).toEqual([]);
});

for (const engine of ["rg", "native"]) {
	it(`combines search flags and scoped globs with ${engine}`, async () => {
		if (engine === "native") vi.stubEnv("PATH", root);
		await mkdir(join(root, "src/sub"), { recursive: true });
		for (const path of ["src/sub/App.ts", "src/a.md", "b.ts", "src/private.ts"]) await writeFile(join(root, path), "Cat cats cat C.t c.tx");
		databases.push(join(root, "src/private.ts"));
		await symlink("a.md", join(root, "src/link.ts"));
		const files = async (query: string) => (await get("/search-files?" + query)).body.matches.map((m: { path: string }) => m.path);
		expect(await files("q=app&case=1")).toEqual([]);
		expect(await files("q=app.*ts$&regex=1")).toEqual(["src/sub/App.ts"]);
		expect(await files("q=.&include=*.{ts,md}&exclude=src")).toEqual(["b.ts"]);
		expect(await files("q=.&include=*.ts&exclude=b.ts")).toEqual(["src/sub/App.ts"]);
		expect(await files("q=.&include=./src/sub")).toEqual(["src/sub/App.ts"]);
		const hits = async (query: string) => (await get("/search-text?include=src&exclude=*.md&" + query)).body.matches;
		expect(await hits("q=c.t&word=1")).toMatchObject([{ column: 14 }]);
		expect(await hits("q=c.t&word=1&regex=1&case=1")).toMatchObject([{ column: 10 }]);
		expect(await hits("q=cat&word=1")).toHaveLength(2);
		expect(await hits("q=^&regex=1")).toMatchObject([{ path: "src/sub/App.ts", column: 1 }]);
	});
}

it("reports invalid patterns on both endpoints", async () => {
	for (const route of ["files", "text"]) {
		const prefix = "/search-" + route + "?";
		expect(await get(prefix + "q=(&regex=1&word=1")).toMatchObject({ status: 400, body: { code: "invalid_regex" } });
		for (const glob of ["include=%00", "exclude=%0A", "include=[abc", "include={a,b", "include=a}b", "include=!dist", "include=" + "x,".repeat(33)]) {
			expect(await get(prefix + "q=x&" + glob)).toMatchObject({ status: 400, body: { code: "invalid_glob" } });
		}
	}
});

for (const engine of ["rg", "native"]) {
	it(`uses the same word boundaries and expression syntax with ${engine}`, async () => {
		if (engine === "native") vi.stubEnv("PATH", root);
		await writeFile(join(root, "words"), "a.* a.*x xa.* a.*\r\nécaté cat CAT\nexport  x\nfoo_bar foo-bar\n");
		async function spans(q: string, regex = "1", word = "1") {
			const result = await get("/search-text?" + new URLSearchParams({ q, regex, word, case: "1" }));
			expect(result.status).toBe(200);
			return result.body.matches.map((m: { line: number; column: number; preview: string; match_start: number; match_end: number }) =>
				[m.line, m.column, m.preview.slice(m.match_start, m.match_end)]);
		}
		expect(await spans("a.*", "0")).toEqual([[1, 1, "a.*"], [1, 15, "a.*"]]);
		expect(await spans("(?i)cat")).toEqual([[2, 7, "cat"], [2, 11, "CAT"]]);
		expect(await spans("\\Qa.*\\E")).toEqual(await spans("a.*", "0"));
		expect(await spans("\\Qa.*")).toEqual(await spans("a.*", "0"));
		expect(await spans("^export|foo|foo_bar")).toEqual([[3, 1, "export"], [4, 1, "foo_bar"], [4, 9, "foo"]]);
		expect((await spans("export|")).filter(([line]: number[]) => line === 3)).toEqual([[3, 1, "export"], [3, 8, ""]]);
		await writeFile(join(root, "words"), "export😀");
		expect(await spans("export|", "1", "0")).toEqual([[1, 1, "export"], [1, 9, ""]]);
	});

	it(`respects ignore rules, includes and exclusions with ${engine}`, async () => {
		if (engine === "native") vi.stubEnv("PATH", root);
		await mkdir(join(root, "src"));
		await mkdir(join(root, "node_modules"));
		await writeFile(join(root, "node_modules/visible"), "visible");
		expect((await get("/search-files?q=visible")).body.matches).toHaveLength(1);
		await writeFile(join(root, ".gitignore"), "src/hidden.ts\n");
		await writeFile(join(root, ".ignore"), "src/ignored.ts\n");
		await writeFile(join(root, ".rgignore"), "src/rg.ts\n");
		for (const file of ["hidden.ts", "ignored.ts", "rg.ts", "other.ts", "test.ts", "keep.ts"]) await writeFile(join(root, "src", file), "needle");
		for (const [mode, q] of [["text", "needle"], ["files", ".ts"]]) {
			const paths = async (include = "", ignore = "1") => {
				const result = await get("/search-" + mode + "?" + new URLSearchParams({ q, include, ignore, exclude: "other.ts" }));
				return result.body.matches.map((m: { path: string }) => m.path);
			};
			expect((await paths("", "0")).sort()).toEqual(["src/hidden.ts", "src/ignored.ts", "src/keep.ts", "src/rg.ts", "src/test.ts"]);
			expect(await paths()).toEqual(["src/keep.ts", "src/test.ts"]);
			expect(await paths("src/[!t]*.ts")).toEqual(["src/keep.ts"]);
		}
	});
}

it("bounds both search modes independently of ignore settings", async () => {
	await writeFile(join(root, "needle"), "needle");
	const paths = await createWorkspacePathPolicy({ projectRoot: root })();
	for (const text of [true, false]) {
		for (const ignore of ["0", "1"]) {
			for (const limits of [{ timeoutMs: 0 }, { maxCandidates: 0 }]) {
				await expect(searchWorkspace(paths, new URLSearchParams({ q: "needle", ignore }), text, new AbortController().signal, limits))
					.rejects.toMatchObject({ status: 504, code: "search_timeout" });
			}
		}
	}
});

it("aborts a stalled rg on deadline", async () => {
	vi.stubEnv("PATH", root);
	await writeFile(join(root, "rg"), "#!/bin/sh\nexec /bin/sleep 15\n", { mode: 0o755 });
	const paths = await createWorkspacePathPolicy({ projectRoot: root })();
	await expect(searchWorkspace(paths, new URLSearchParams({ q: "test" }), true, new AbortController().signal, { timeoutMs: 100 }))
		.rejects.toMatchObject({ status: 504, code: "search_timeout", message: "Search timed out — narrow the query or files to include." });
}, 3000);
