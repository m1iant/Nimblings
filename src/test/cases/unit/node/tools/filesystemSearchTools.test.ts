import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import {
	createFileSystemToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import {
	MAX_INLINE_FILE_DIFF_BYTES,
	storeRenderedFileDiff,
} from "../../../../../tools/builtins/filesystemToolSupport";
import { tempDir } from "../../../../support/harnesses/toolsHarness";
import { searchTruncationNote, type JsonValue } from "../../../../../core";
import { testTime } from "../../../../support/common/testTime";

describe("tools invocation service: filesystem and search tools", () => {
	it.each([false, true])("keeps both search backends in byte path/line/column order before caps (large=%s)", async (large) => {
		const cwd = tempDir();
		// a.txt must precede a/same.txt: sorting directory names without their slash gets this wrong.
		const paths = large
			? [".nimblings/work/same.txt", "B.txt", "a.txt", ...Array.from({ length: 1_002 }, (_, index) => `a/${String(index).padStart(4, "0")}.txt`)]
			: [".nimblings/work/same.txt", "B.txt", "a-1.txt", "a.txt", "a/same.txt", "a0.txt", "z/same.txt", "é.txt"];
		for (const path of [...paths].reverse()) {
			mkdirSync(dirname(join(cwd, path)), { recursive: true });
			writeFileSync(join(cwd, path), "not a match\n  needle needle\nneedle\n", "utf8");
		}
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const previousPath = process.env.PATH;
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const outputs = [];
		try {
			for (const backend of ["ripgrep", "native"] as const) {
				process.env.PATH = backend === "native" ? "" : previousPath;
				const run = async (tool: string, input: Record<string, JsonValue>, suffix: string) => {
					const result = await service.execute({ tool_id: tool, input, surface: "test", tool_invocation_id: `${backend}_${suffix}`, operation_id: `operation_${backend}_${suffix}`, provenance: {} });
					expect(result.result.ok).toBe(true);
					return result.result.structured as { search_backend: string; returned_paths?: string[]; returned_matches?: Array<{ path: string; line: number; column: number }>; match_count: number; truncated: boolean };
				};
				outputs.push({ backend,
					glob: await run("tool:search.glob", { pattern: "**/*.txt", max_results: 1_000 }, "glob"),
					grep: await run("tool:search.grep", { query: "needle", max_results: 1_000 }, "grep"),
					first: await run("tool:search.grep", { query: "needle", max_results: 1 }, "first"),
				});
			}
		} finally {
			process.env.PATH = previousPath;
			warning.mockRestore();
		}
		const expectedMatches = paths.flatMap(path => [{ path, line: 2, column: 3 }, { path, line: 3, column: 1 }]).slice(0, 1_000);
		for (const { backend, glob, grep, first } of outputs) {
			expect(glob.search_backend).toBe(backend);
			expect(grep.search_backend).toBe(backend);
			expect(glob.returned_paths).toEqual(paths.slice(0, 1_000));
			expect(grep.returned_matches?.map(({ path, line, column }) => ({ path, line, column }))).toEqual(expectedMatches);
			expect(first.returned_matches).toMatchObject([expectedMatches[0]]);
			expect(glob.match_count).toBe(Math.min(paths.length, 1_000));
			expect(grep.match_count).toBe(expectedMatches.length);
			expect(glob.truncated).toBe(large);
			expect(grep.truncated).toBe(large);
		}
	});

	it("uses the native Glob and Grep path when rg is absent", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, ".gitignore"), "ignored.txt\n", "utf8");
		writeFileSync(join(cwd, "visible.txt"), "alpha 😀 alpha\n", "utf8");
		writeFileSync(join(cwd, "ignored.txt"), "alpha\n", "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		expect(service.getSpec("tool:search.glob")?.description).toContain("like rg --files");
		expect(service.getSpec("tool:search.glob")?.description).toContain("Omit cwd to search the current Workspace project root");
		expect(service.getSpec("tool:search.grep")?.description).toContain("like rg <query>");
		const previousPath = process.env.PATH;
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		process.env.PATH = "";
		try {
			const allFiles = await service.execute({ tool_id: "tool:search.glob", input: {}, surface: "test", tool_invocation_id: "glob_all_native", operation_id: "operation_glob_all_native", provenance: {} });
			expect(allFiles.result).toMatchObject({ ok: true, structured: { pattern: "**/*", returned_paths: ["visible.txt"] } });
			const glob = await service.execute({ tool_id: "tool:search.glob", input: { pattern: "*" }, surface: "test", tool_invocation_id: "glob_native", operation_id: "operation_glob_native", provenance: {} });
			expect(glob.result).toMatchObject({ ok: true, structured: { search_backend: "native", returned_paths: ["visible.txt"] } });
			const grep = await service.execute({ tool_id: "tool:search.grep", input: { query: "alpha" }, surface: "test", tool_invocation_id: "grep_native", operation_id: "operation_grep_native", provenance: {} });
			expect(grep.result).toMatchObject({ ok: true, structured: { search_backend: "native", match_count: 1, file_count: 1 } });
		} finally {
			process.env.PATH = previousPath;
			warning.mockRestore();
		}
	});
	it("reads a UTF-8 file through tool:file.read", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "notes.txt"), "alpha\nbeta\ngamma\n", "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.read",
			input: { path: "notes.txt", start_line: 2, max_lines: 1 },
			surface: "test",
			tool_invocation_id: "tool_invocation_file_read",
			operation_id: "operation_file_read",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: "beta\n",
			structured: {
				exists: true,
				encoding: "utf8",
				line_count: 4,
				preview: "beta\n",
				truncated: true,
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			payload: { tool_kind: "file", tool_id: "tool:file.read" },
			request_identity: {
				input: { path: "notes.txt", start_line: 2, max_lines: 1 },
			},
		});
	});

	it("inlines File diffs through 1 MiB and artifacts only the next byte", async () => {
		const writes: Array<{
			role: string;
			value: unknown;
			mime?: string;
			storage_preference?: "inline" | "file";
		}> = [];
		const context = {
			tool_invocation_id: "tool_invocation_file_diff_boundary",
			operation_id: "operation_file_diff_boundary",
			surface: "test" as const,
			provenance: {},
			writeArtifact(input: (typeof writes)[number]) {
				writes.push(input);
				return `artifact_${writes.length}`;
			},
		};

		const atLimit = await storeRenderedFileDiff(context, {
			role: "tool.file.write.diff",
			diffText: "x".repeat(MAX_INLINE_FILE_DIFF_BYTES),
		});
		const overLimit = await storeRenderedFileDiff(context, {
			role: "tool.file.write.diff",
			diffText: "x".repeat(MAX_INLINE_FILE_DIFF_BYTES + 1),
		});

		expect(atLimit).toEqual({
			diff_inline: "x".repeat(MAX_INLINE_FILE_DIFF_BYTES),
		});
		expect(overLimit).toEqual({ diff_artifact_id: "artifact_1" });
		expect(writes).toEqual([
			{
				role: "tool.file.write.diff",
				value: "x".repeat(MAX_INLINE_FILE_DIFF_BYTES + 1),
				mime: "text/plain",
				storage_preference: "file",
			},
		]);
	});

	it("does not archive unread File bytes when its model preview is bounded", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "large.txt"), "z".repeat(128 * 1024), "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.read",
			input: { path: "large.txt", max_bytes: 32 },
			surface: "test",
			tool_invocation_id: "tool_invocation_file_read_large",
			operation_id: "operation_file_read_large",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: "z".repeat(32),
			structured: { size_bytes: 128 * 1024, truncated: true },
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
	});

	it("records missing files as tool:file.read business failures", async () => {
		const cwd = tempDir();
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.read",
			input: { path: "missing.txt" },
			surface: "test",
			tool_invocation_id: "tool_invocation_file_missing",
			operation_id: "operation_file_missing",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "file_not_found" },
			structured: { exists: false },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("writes UTF-8 files through tool:file.write", async () => {
		const cwd = tempDir();
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.write",
			input: {
				path: "nested/notes.txt",
				content: "alpha\n",
				create_dirs: true,
				overwrite: false,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_file_write",
			operation_id: "operation_file_write",
			provenance: {},
		});

		expect(readFileSync(join(cwd, "nested", "notes.txt"), "utf8")).toBe(
			"alpha\n",
		);
		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				created: true,
				bytes_written: 6,
				after_hash: expect.any(String),
				diff_inline: expect.stringContaining("+alpha"),
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			payload: { tool_kind: "file", tool_id: "tool:file.write" },
			request_identity: {
				input: {
					path: "nested/notes.txt",
					content: "alpha\n",
					create_dirs: true,
					overwrite: false,
				},
			},
		});
	});

	it("rejects stale tool:file.write expected hashes without modifying the file", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "notes.txt"), "old\n", "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.write",
			input: {
				path: "notes.txt",
				content: "new\n",
				expected_sha256: "not-the-current-hash",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_file_write_stale",
			operation_id: "operation_file_write_stale",
			provenance: {},
		});

		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("old\n");
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "file_hash_mismatch" },
			structured: {
				expected_sha256: "not-the-current-hash",
				actual_sha256: expect.any(String),
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("updates existing files through tool:file.update", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "notes.txt"), "alpha\nbeta\nbeta\n", "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.update",
			input: {
				path: "notes.txt",
				replacements: [
					{ old_text: "alpha", new_text: "ALPHA" },
					{ old_text: "beta", new_text: "BETA", replace_all: true },
				],
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_file_update",
			operation_id: "operation_file_update",
			provenance: {},
		});

		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe(
			"ALPHA\nBETA\nBETA\n",
		);
		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				replacement_count: 2,
				before_hash: expect.any(String),
				after_hash: expect.any(String),
				diff_inline: expect.stringContaining("-alpha"),
				changed_ranges: [
					{
						replacement_index: 0,
						occurrence: 1,
						start_offset: 0,
						old_length: 5,
						new_length: 5,
					},
					{
						replacement_index: 1,
						occurrence: 1,
						old_length: 4,
						new_length: 4,
					},
					{
						replacement_index: 1,
						occurrence: 2,
						old_length: 4,
						new_length: 4,
					},
				],
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(JSON.stringify(result.result.structured)).toContain("+ALPHA");
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it("rejects a tool:file.update old_text that matches more than one place", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "notes.txt"), "alpha\nbeta\ngamma\nbeta\n", "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.update",
			input: {
				path: "notes.txt",
				replacements: [
					{ old_text: "alpha", new_text: "ALPHA" },
					{ old_text: "beta", new_text: "BETA" },
				],
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_file_update_ambiguous",
			operation_id: "operation_file_update_ambiguous",
			provenance: {},
		});

		// The earlier, unambiguous replacement is not written either.
		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("alpha\nbeta\ngamma\nbeta\n");
		expect(result.result).toMatchObject({
			ok: false,
			error: {
				code: "file_update_text_not_unique",
				message: expect.stringContaining("occurs 2 times in the file as changed by the earlier replacements of this call (lines 2, 4)"),
			},
			structured: { replacement_index: 1, applied_replacements: 1, occurrences: 2 },
		});

		// Overlapping matches are ambiguous too.
		writeFileSync(join(cwd, "notes.txt"), "aaa\n", "utf8");
		const overlapping = await service.execute({
			tool_id: "tool:file.update",
			input: { path: "notes.txt", replacements: [{ old_text: "aa", new_text: "b" }] },
			surface: "test",
			tool_invocation_id: "tool_invocation_file_update_overlap",
			operation_id: "operation_file_update_overlap",
			provenance: {},
		});
		expect(overlapping.result).toMatchObject({
			ok: false,
			error: {
				code: "file_update_text_not_unique",
				message: expect.stringContaining("occurs 2 times in the current file (lines 1, 1)"),
			},
			structured: { occurrences: 2 },
		});
		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("aaa\n");

		// Counting stops at 1000 places, so a file of one repeated teammate stays cheap.
		writeFileSync(join(cwd, "notes.txt"), "a".repeat(5000), "utf8");
		const repeated = await service.execute({
			tool_id: "tool:file.update",
			input: { path: "notes.txt", replacements: [{ old_text: "a", new_text: "b" }] },
			surface: "test",
			tool_invocation_id: "tool_invocation_file_update_repeated",
			operation_id: "operation_file_update_repeated",
			provenance: {},
		});
		expect(repeated.result).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining("occurs at least 1000 times") },
			structured: { occurrences: 1000 },
		});
	});

	it("rejects tool:file.update replacements that do not match", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "notes.txt"), "alpha\n", "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:file.update",
			input: {
				path: "notes.txt",
				replacements: [{ old_text: "missing", new_text: "present" }],
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_file_update_missing",
			operation_id: "operation_file_update_missing",
			provenance: {},
		});

		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("alpha\n");
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "file_update_text_not_found" },
			structured: {
				replacement_index: 0,
				applied_replacements: 0,
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("finds deterministic file paths through tool:search.glob", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "src"), { recursive: true });
		mkdirSync(join(cwd, "test"), { recursive: true });
		writeFileSync(join(cwd, "src", "b.ts"), "export const b = 1\n", "utf8");
		writeFileSync(join(cwd, "src", "a.ts"), "export const a = 1\n", "utf8");
		writeFileSync(
			join(cwd, "test", "a.test.ts"),
			"test('a', () => {})\n",
			"utf8",
		);
		writeFileSync(join(cwd, "README.md"), "# sample\n", "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:search.glob",
			input: {
				pattern: "**/*.ts",
				exclude: ["test/**"],
				max_results: 10,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_glob",
			operation_id: "operation_glob",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: "src/a.ts\nsrc/b.ts",
			structured: {
				pattern: "**/*.ts",
				effective_cwd: cwd,
				match_count: 2,
				returned_paths: ["src/a.ts", "src/b.ts"],
				truncated: false,
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			payload: { tool_kind: "search", tool_id: "tool:search.glob" },
			request_identity: {
				input: {
					pattern: "**/*.ts",
					exclude: ["test/**"],
					max_results: 10,
				},
			},
		});
	});

	it("stops a large tool:search.grep at the result cap without failing on the cut-off record", async () => {
		// Stopping rg early can leave a partial JSON line; the close handler must tolerate it.
		const cwd = tempDir();
		mkdirSync(join(cwd, "data"), { recursive: true });
		const line = `needle ${"x".repeat(400)}\n`;
		writeFileSync(join(cwd, "data", "big.txt"), line.repeat(20_000), "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const result = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "needle", include: ["data/*.txt"], max_results: 1 },
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_cap",
			operation_id: "operation_grep_cap",
			provenance: {},
		});
		expect(result.result.ok).toBe(true);
		expect(result.result.structured).toMatchObject({ returned_matches: [{ path: "data/big.txt", line: 1 }] });
	});

	it("returns a window of a huge one-line file and reads its submatches once", async () => {
		// Convert submatch offsets in one pass rather than rescanning a large line for every match.
		const cwd = tempDir();
		mkdirSync(join(cwd, "data"), { recursive: true });
		const unit = `"é":"${"x".repeat(990)}needle",`;
		writeFileSync(join(cwd, "data", "min.json"), `{${unit.repeat(5_000)}}\n`, "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const startedAt = Date.now();
		const result = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "needle", include: ["data/*.json"] },
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_long_line",
			operation_id: "operation_grep_long_line",
			provenance: {},
		});
		expect(Date.now() - startedAt).toBeLessThan(10_000);
		const [match] = (result.result.structured as { returned_matches: { text: string; column: number; match_spans: { start: number; end: number }[] }[] }).returned_matches;
		expect(match).toMatchObject({ path: "data/min.json", line: 1, line_truncated: true });
		expect(match?.text).toHaveLength(2_000);
		expect(match?.column).toBe(Buffer.byteLength(`{"é":"${"x".repeat(990)}`, "utf8") + 1);
		expect(match?.match_spans).toHaveLength(2);
		for (const span of match?.match_spans ?? []) expect(match?.text.slice(span.start, span.end)).toBe("needle");
	}, testTime(60_000));

	it("caps the text a search hands the model and says what was left out", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "data"), { recursive: true });
		// 60 lines of about 1,900 characters each: more than the 40,000-character budget, fewer than max_results.
		writeFileSync(join(cwd, "data", "wide.txt"), `needle ${"x".repeat(1_900)}\n`.repeat(60), "utf8");
		for (let index = 0; index < 5; index += 1) writeFileSync(join(cwd, "data", `f${index}.md`), "x\n", "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const grep = await service.execute({ tool_id: "tool:search.grep", input: { query: "needle", include: ["data/*.txt"], max_results: 100 }, surface: "test", tool_invocation_id: "grep_budget", operation_id: "operation_grep_budget", provenance: {} });
		const structured = grep.result.structured as { returned_matches: unknown[]; match_count: number; truncated: boolean; truncation_note?: string };
		expect(structured.match_count).toBe(60);
		expect(structured.returned_matches.length).toBe(20);
		expect(structured.truncated).toBe(true);
		expect(structured.truncation_note).toBe("[Showing 20 of 60 matches in 1 file; narrow the query, include or cwd to see the rest.]");
		expect(grep.result.modelText?.length).toBeLessThan(40_000 + 200);
		expect(grep.result.modelText?.split("\n").at(-1)).toBe(structured.truncation_note);
		const glob = await service.execute({ tool_id: "tool:search.glob", input: { pattern: "data/*.md", max_results: 2 }, surface: "test", tool_invocation_id: "glob_budget", operation_id: "operation_glob_budget", provenance: {} });
		expect(glob.result.modelText).toBe("data/f0.md\ndata/f1.md\n[Showing 2 of 5 paths; raise max_results or narrow the pattern or cwd to see the rest.]");
		const whole = await service.execute({ tool_id: "tool:search.glob", input: { pattern: "data/*.md" }, surface: "test", tool_invocation_id: "glob_whole", operation_id: "operation_glob_whole", provenance: {} });
		expect(whole.result.structured).not.toHaveProperty("truncation_note");
		// A search that stopped early says so with "+", and plainly when it found nothing yet.
		expect(searchTruncationNote({ shown: 5, total: 1_000, complete: false, unit: "matches", files: 1_000, narrow: "narrow the query" }))
			.toBe("[Showing 5 of 1,000+ matches in 1,000+ files; narrow the query to see the rest.]");
		expect(searchTruncationNote({ shown: 0, total: 0, complete: false, unit: "matches", files: 0, narrow: "narrow the query" }))
			.toBe("[The search stopped early before any match; narrow the query.]");
	});

	it("keeps a long-line window on whole teammates and opens it at the first non-empty match", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "emoji.txt"), `${"x".repeat(300)}needle${"y".repeat(1_793)}😀${"z".repeat(3_000)}\n`, "utf8");
		writeFileSync(join(cwd, "empty.txt"), `${"a".repeat(5_000)}needle${"b".repeat(5_000)}\n`, "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const grep = async (query: string, include: string, suffix: string) => {
			const result = await service.execute({ tool_id: "tool:search.grep", input: { query, regex: true, include: [include] }, surface: "test", tool_invocation_id: `grep_window_${suffix}`, operation_id: `operation_grep_window_${suffix}`, provenance: {} });
			return (result.result.structured as { returned_matches: { text: string; match_spans?: { start: number; end: number; text: string }[] }[] }).returned_matches[0];
		};
		const emoji = await grep("needle", "emoji.txt", "emoji");
		expect(emoji?.text).toHaveLength(1_999);
		expect(emoji?.text.endsWith("y")).toBe(true);
		// "q*" matches empty text at every position before needle; ripgrep lists those empty submatches first.
		const empty = await grep("needle|q*", "empty.txt", "empty");
		expect(empty?.text.indexOf("needle")).toBe(200);
		expect(empty?.match_spans?.map((span) => span.text)).toEqual(["needle"]);
	});

	it("searches only the .nimblings/ files an include can match", async () => {
		const cwd = tempDir();
		for (const dir of [".nimblings/work/spec", ".nimblings/work/logs", "src"]) mkdirSync(join(cwd, dir), { recursive: true });
		writeFileSync(join(cwd, ".nimblings/work/spec/spec.txt"), "7.17.1 General\n", "utf8");
		writeFileSync(join(cwd, "src/main.rs"), "// 7.17.2 deblocking\n", "utf8");
		// ripgrep fails the whole search on a file it cannot read, so this one proves which files a pass opens.
		const locked = join(cwd, ".nimblings/work/logs/stats.json");
		writeFileSync(locked, '{"v":"7.17.0"}\n', "utf8");
		chmodSync(locked, 0o000);
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const paths = async (include: string[], suffix: string) => {
			const result = await service.execute({ tool_id: "tool:search.grep", input: { query: "7\\.17\\.", regex: true, include }, surface: "test", tool_invocation_id: `grep_nimblings_${suffix}`, operation_id: `operation_grep_nimblings_${suffix}`, provenance: {} });
			expect(result.result.ok).toBe(true);
			return (result.result.structured as { returned_matches: { path: string }[] }).returned_matches.map((match) => match.path);
		};
		try {
			expect(await paths([".nimblings/work/spec/spec.txt"], "named")).toEqual([".nimblings/work/spec/spec.txt"]);
			expect(await paths(["src/**"], "elsewhere")).toEqual(["src/main.rs"]);
			expect(await paths(["*.txt", "**/main.rs"], "by_name")).toEqual([".nimblings/work/spec/spec.txt", "src/main.rs"]);
			// A leading ** may match no folder, so the segment after it can be .nimblings itself.
			expect(await paths(["**/.nimblings/work/spec/**"], "any_depth")).toEqual([".nimblings/work/spec/spec.txt"]);
			expect(await paths(["**/{.nimblings,src}/work/spec/*.txt"], "brace")).toEqual([".nimblings/work/spec/spec.txt"]);
			expect(await paths(["./.nimblings/work/spec/spec.txt"], "dot_slash")).toEqual([".nimblings/work/spec/spec.txt"]);
			expect(await paths(["**//spec.txt"], "empty_segment")).toEqual([]);
		} finally {
			chmodSync(locked, 0o644);
		}
	});

	it("finds deterministic line matches through tool:search.grep", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "src"), { recursive: true });
		mkdirSync(join(cwd, "docs"), { recursive: true });
		writeFileSync(
			join(cwd, "src", "alpha.ts"),
			"export const target = 1\nexport const other = 2\n",
			"utf8",
		);
		writeFileSync(join(cwd, "src", "beta.ts"), "const TARGET = 3\n", "utf8");
		writeFileSync(join(cwd, "docs", "target.md"), "target docs\n", "utf8");
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:search.grep",
			input: {
				query: "target",
				include: ["src/**/*.ts"],
				case_sensitive: false,
				max_results: 10,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_grep",
			operation_id: "operation_grep",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText:
				"src/alpha.ts:1:14: export const target = 1\nsrc/beta.ts:1:7: const TARGET = 3",
			structured: {
				query: "target",
				effective_cwd: cwd,
				match_count: 2,
				returned_matches: [
					{
						path: "src/alpha.ts",
						line: 1,
						column: 14,
						column_unit: "utf8_byte",
						text: "export const target = 1",
						match_spans: [{ start: 13, end: 19, text: "target" }],
					},
					{
						path: "src/beta.ts",
						line: 1,
						column: 7,
						column_unit: "utf8_byte",
						text: "const TARGET = 3",
						match_spans: [{ start: 6, end: 12, text: "TARGET" }],
					},
				],
				truncated: false,
				case_sensitive: false,
				regex: false,
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			payload: { tool_kind: "search", tool_id: "tool:search.grep" },
			request_identity: {
				input: {
					query: "target",
					include: ["src/**/*.ts"],
					case_sensitive: false,
					max_results: 10,
				},
			},
		});
	});

	it("converts every case-insensitive Unicode ripgrep submatch to UTF-16 spans", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "unicode.txt"), "😀 CAFÉ café Cafe\n", "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence: createInMemoryToolInvocationPersistence(),
		});

		const result = await service.execute({
			tool_id: "tool:search.grep",
			input: {
				query: "café",
				case_sensitive: false,
				max_results: 10,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_unicode",
			operation_id: "operation_grep_unicode",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				returned_matches: [
					{
						path: "unicode.txt",
						line: 1,
						column: 6,
						column_unit: "utf8_byte",
						text: "😀 CAFÉ café Cafe",
						match_spans: [
							{ start: 3, end: 7, text: "CAFÉ" },
							{ start: 8, end: 12, text: "café" },
						],
					},
				],
			},
		});
	});

	it("returns every regex submatch and omits empty highlight spans", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "regex.txt"), "id-12 id-345\n", "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence: createInMemoryToolInvocationPersistence(),
		});

		const regexResult = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "id-[0-9]+", regex: true, max_results: 10 },
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_regex",
			operation_id: "operation_grep_regex",
			provenance: {},
		});
		expect(regexResult.result).toMatchObject({
			ok: true,
			structured: {
				returned_matches: [
					{
						match_spans: [
							{ start: 0, end: 5, text: "id-12" },
							{ start: 6, end: 12, text: "id-345" },
						],
					},
				],
			},
		});

		const emptyResult = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "^", regex: true, max_results: 10 },
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_empty_span",
			operation_id: "operation_grep_empty_span",
			provenance: {},
		});
		const [emptyMatch] = (
			emptyResult.result.structured as {
				returned_matches: Array<Record<string, unknown>>;
			}
		).returned_matches;
		expect(emptyMatch).toMatchObject({ column: 1, column_unit: "utf8_byte" });
		expect(emptyMatch).not.toHaveProperty("match_spans");

		const noMatch = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "absent", max_results: 10 },
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_no_match",
			operation_id: "operation_grep_no_match",
			provenance: {},
		});
		expect(noMatch.result).toMatchObject({
			ok: true,
			modelText: "",
			structured: { match_count: 0, returned_matches: [], truncated: false },
		});

		const invalidRegex = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "[", regex: true, max_results: 10 },
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_invalid_regex",
			operation_id: "operation_grep_invalid_regex",
			provenance: {},
		});
		expect(invalidRegex.result).toMatchObject({
			ok: false,
			error: { code: "tool_handler_failed", retryable: false },
		});
	});

	it("uses ripgrep ignore, hidden, VCS, and binary defaults unless explicitly overridden", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, ".git"), { recursive: true });
		mkdirSync(join(cwd, "ignored"), { recursive: true });
		mkdirSync(join(cwd, ".hidden"), { recursive: true });
		writeFileSync(join(cwd, ".gitignore"), "ignored/\n", "utf8");
		writeFileSync(join(cwd, "visible.txt"), "needle visible\n", "utf8");
		writeFileSync(
			join(cwd, "ignored", "ignored.txt"),
			"needle ignored\n",
			"utf8",
		);
		writeFileSync(
			join(cwd, ".hidden", "hidden.txt"),
			"needle hidden\n",
			"utf8",
		);
		writeFileSync(join(cwd, "binary.bin"), "needle\0binary\n", "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence: createInMemoryToolInvocationPersistence(),
		});

		const defaults = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "needle", include: ["**/*"] },
			surface: "test",
			tool_invocation_id: "tool_invocation_grep_default_ignores",
			operation_id: "operation_grep_default_ignores",
			provenance: {},
		});
		expect(defaults.result).toMatchObject({
			ok: true,
			modelText: "visible.txt:1:1: needle visible",
			structured: {
				ignore_mode: "default",
				hidden: false,
				no_ignore: false,
			},
		});

		const overrides = await service.execute({
			tool_id: "tool:search.glob",
			input: {
				pattern: "**/*.txt",
				hidden: true,
				no_ignore: true,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_glob_ignore_overrides",
			operation_id: "operation_glob_ignore_overrides",
			provenance: {},
		});
		expect(overrides.result).toMatchObject({
			ok: true,
			structured: {
				ignore_mode: "no_ignore_with_hidden",
				returned_paths: [
					".hidden/hidden.txt",
					"ignored/ignored.txt",
					"visible.txt",
				],
			},
		});
	});

	it.each([
		{
			toolId: "tool:search.glob",
			input: { pattern: "**/*.py", cwd: "." },
			expectedText: "src/floyd.py",
		},
		{
			toolId: "tool:search.grep",
			input: { query: "needle", include: ["**/*.py"], cwd: "." },
			expectedText: "src/floyd.py:1:3: # needle",
		},
	] as const)(
		"routes Replay $toolId cwd through the issued boundary without rewriting input",
		async ({ toolId, input, expectedText }) => {
			const workspace = tempDir();
			const ordinaryDefault = tempDir();
			mkdirSync(join(workspace, "src"), { recursive: true });
			writeFileSync(join(workspace, "src", "floyd.py"), "# needle\n", "utf8");
			writeFileSync(join(ordinaryDefault, "leak.py"), "# needle\n", "utf8");
			const searchCwds: Array<string | undefined> = [];
			const persistence = createInMemoryToolInvocationPersistence();
			const service = createToolInvocationService({
				registry: createToolRegistry(
					createFileSystemToolHandlers({
						defaultCwd: ordinaryDefault,
						replayMutationBoundary: {
							async resolveMutationPath() {
								throw new Error("mutation resolver must not run");
							},
							async resolveSearchCwd(boundaryInput) {
								searchCwds.push(boundaryInput.cwd);
								return workspace;
							},
						},
					}),
				),
				persistence,
			});

			const result = await service.execute({
				tool_id: toolId,
				input: input as never,
				surface: "test",
				tool_invocation_id: `tool_invocation_replay_${toolId}`,
				operation_id: `operation_replay_${toolId}`,
				provenance: {},
			});

			expect(searchCwds).toEqual(["."]);
			expect(result.result).toMatchObject({
				ok: true,
				modelText: expectedText,
				structured: { effective_cwd: workspace },
			});
			expect(JSON.stringify(result.result)).not.toContain(ordinaryDefault);
			expect(persistence.events[0]?.request_identity?.input).toEqual(input);
		},
	);

	it.each(["ripgrep", "native"] as const)("always searches the Workspace .nimblings/ folder with %s, its Session databases only when named", async (backend) => {
		const cwd = tempDir();
		writeFileSync(join(cwd, ".gitignore"), ".nimblings/\n", "utf8");
		for (const dir of [".nimblings/work/review", ".nimblings/teammates", ".nimblings/sessions", "src"]) mkdirSync(join(cwd, dir), { recursive: true });
		writeFileSync(join(cwd, ".nimblings/work/review/plan.md"), "needle in the plan\n", "utf8");
		writeFileSync(join(cwd, ".nimblings/teammates/writer.md"), "needle in a Teammate\n", "utf8");
		writeFileSync(join(cwd, ".nimblings/sessions/session.sqlite"), "needle in a database\n", "utf8");
		writeFileSync(join(cwd, ".nimblings/config.json"), '{"api_key":"needle-secret"}\n', "utf8");
		writeFileSync(join(cwd, "src/app.ts"), "needle in the code\n", "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const run = (tool: string, input: Record<string, string | string[]>, id: string) =>
			service.execute({ tool_id: tool, input, surface: "test", tool_invocation_id: id, operation_id: `operation_${id}`, provenance: {} });
		const previousPath = process.env.PATH;
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		if (backend === "native") process.env.PATH = "";
		try {
			const glob = await run("tool:search.glob", { pattern: "**/*.md" }, `glob_${backend}`);
			expect(glob.result).toMatchObject({ ok: true, structured: { search_backend: backend, returned_paths: [".nimblings/teammates/writer.md", ".nimblings/work/review/plan.md"] } });
			const grep = await run("tool:search.grep", { query: "needle" }, `grep_${backend}`);
			// Both passes share byte path order; the settings file and Session databases stay out.
			expect((grep.result.structured as { returned_matches: { path: string }[] }).returned_matches.map((match) => match.path))
				.toEqual([".nimblings/teammates/writer.md", ".nimblings/work/review/plan.md", "src/app.ts"]);
			const inside = await run("tool:search.glob", { cwd: join(cwd, ".nimblings/work") }, `inside_${backend}`);
			expect(inside.result).toMatchObject({ ok: true, structured: { returned_paths: ["review/plan.md"] } });
			const atRoot = await run("tool:search.grep", { query: "needle", cwd: join(cwd, ".nimblings") }, `nimblings_root_${backend}`);
			expect((atRoot.result.structured as { returned_matches: { path: string }[] }).returned_matches.map((match) => match.path))
				.toEqual(["teammates/writer.md", "work/review/plan.md"]);
			// A glob that matches everything does not bring the settings file or Session databases back, nor list a file twice.
			const everything = await run("tool:search.glob", { pattern: "*" }, `everything_${backend}`);
			expect((everything.result.structured as { returned_paths: string[] }).returned_paths.filter((path) => path.startsWith(".nimblings/")))
				.toEqual([".nimblings/.gitignore", ".nimblings/teammates/writer.md", ".nimblings/work/review/plan.md"].filter((path) => existsSync(join(cwd, path))));
			const anyFile = await run("tool:search.grep", { query: "needle", include: ["**"] }, `any_file_${backend}`);
			expect((anyFile.result.structured as { returned_matches: { path: string }[] }).returned_matches.map((match) => match.path))
				.toEqual([".nimblings/teammates/writer.md", ".nimblings/work/review/plan.md", "src/app.ts"]);
			const jsonAtRoot = await run("tool:search.grep", { query: "needle", include: ["*.json"], cwd: join(cwd, ".nimblings") }, `json_${backend}`);
			expect((jsonAtRoot.result.structured as { returned_matches: unknown[] }).returned_matches).toEqual([]);
			if (backend === "ripgrep") {
				const named = await run("tool:search.glob", { pattern: ".nimblings/sessions/*" }, "named_sessions");
				expect(named.result).toMatchObject({ ok: true, structured: { returned_paths: [".nimblings/sessions/session.sqlite"] } });
				const config = await run("tool:search.glob", { pattern: ".nimblings/config.json" }, "named_config");
				expect(config.result).toMatchObject({ ok: true, structured: { returned_paths: [".nimblings/config.json"] } });
			}
			const empty = await run("tool:search.glob", { pattern: "**/*.missing" }, `empty_${backend}`);
			expect(empty.result.summary).toBe("Found 0 path(s) for **/*.missing. Not searched: paths that .gitignore and similar files exclude and dot-files and dot-folders (the Workspace's .nimblings/ folder is always searched); set no_ignore and hidden to true to include them.");
		} finally {
			process.env.PATH = previousPath;
			warning.mockRestore();
		}
	});

	it("preserves ordinary absolute Search cwd behavior without a Replay boundary", async () => {
		const defaultCwd = tempDir();
		const absoluteCwd = tempDir();
		writeFileSync(join(defaultCwd, "default.py"), "default\n", "utf8");
		writeFileSync(join(absoluteCwd, "absolute.py"), "absolute\n", "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd }),
			),
			persistence: createInMemoryToolInvocationPersistence(),
		});

		const result = await service.execute({
			tool_id: "tool:search.glob",
			input: { pattern: "**/*.py", cwd: absoluteCwd },
			surface: "test",
			tool_invocation_id: "tool_invocation_ordinary_absolute_glob",
			operation_id: "operation_ordinary_absolute_glob",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: "absolute.py",
			structured: { effective_cwd: absoluteCwd },
		});
	});

	it("keeps only the bounded returned Search matches without hidden artifacts", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "src"), { recursive: true });
		writeFileSync(
			join(cwd, "src", "large.txt"),
			Array.from(
				{ length: 900 },
				(_, index) => `target ${index} ${"x".repeat(90)}`,
			).join("\n"),
			"utf8",
		);
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: cwd }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:search.grep",
			input: {
				query: "target",
				include: ["src/**/*.txt"],
				max_results: 3,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_large_grep",
			operation_id: "operation_large_grep",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				match_count: 900,
				returned_matches: expect.arrayContaining([
					expect.objectContaining({ path: "src/large.txt" }),
				]),
				truncated: true,
			},
		});
		expect(
			(result.result.structured as { returned_matches: unknown[] })
				.returned_matches,
		).toHaveLength(3);
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
	});
});
