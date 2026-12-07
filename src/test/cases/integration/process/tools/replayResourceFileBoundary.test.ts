import {
	existsSync,
	lstatSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	createFileSystemToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { createReplayFileMutationBoundary } from "../../../../tooling/replay/engine/replayResourceFileBoundary";

const temporaryRoots: string[] = [];

afterEach(() => {
	for (const root of temporaryRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("RESOURCE-001 replay-only File mutation boundary", () => {
	it("rejects the filesystem root as an owned mutation workspace", async () => {
		await expect(createReplayFileMutationBoundary("/")).rejects.toMatchObject({
			code: "replay_file_path_not_allowed",
			retryable: false,
		});
	});

	it("keeps no-scope absolute File writes unchanged", async () => {
		const fixture = fileFixture("no-scope");
		const absoluteTarget = join(fixture.external, "ordinary-absolute.txt");
		const service = fileService({ defaultCwd: fixture.workspace });

		const result = await invokeFile(service, "tool:file.write", {
			path: absoluteTarget,
			content: "ordinary behavior\n",
		});

		expect(result.result).toMatchObject({ ok: true });
		expect(readFileSync(absoluteTarget, "utf8")).toBe("ordinary behavior\n");
	});

	it("preserves no-scope File write and update behavior for absolute targets", async () => {
		const fixture = fileFixture("no-scope-all-mutations");
		const writeTarget = join(fixture.external, "ordinary-write.txt");
		const updateTarget = join(fixture.external, "ordinary-update.txt");
		writeFileSync(updateTarget, "before update\n", "utf8");
		const service = fileService({ defaultCwd: fixture.workspace });

		const write = await invokeFile(service, "tool:file.write", {
			path: writeTarget,
			content: "after write\n",
		});
		const update = await invokeFile(service, "tool:file.update", {
			path: updateTarget,
			replacements: [
				{ old_text: "before update", new_text: "after update" },
			],
		});

		expect(write.result).toMatchObject({ ok: true });
		expect(update.result).toMatchObject({ ok: true });
		expect(readFileSync(writeTarget, "utf8")).toBe("after write\n");
		expect(readFileSync(updateTarget, "utf8")).toBe("after update\n");
	});

	it("anchors Replay Glob and Grep omitted, dot, and relative cwd to the owned workspace", async () => {
		const fixture = fileFixture("search-cwd");
		mkdirSync(join(fixture.workspace, "nested"), { recursive: true });
		writeFileSync(join(fixture.workspace, "root.py"), "# needle root\n", "utf8");
		writeFileSync(
			join(fixture.workspace, "nested", "child.py"),
			"# needle child\n",
			"utf8",
		);
		writeFileSync(join(fixture.external, "leak.py"), "# needle leak\n", "utf8");
		const boundary = await createReplayFileMutationBoundary(fixture.workspace);
		const service = fileService({
			defaultCwd: fixture.workspace,
			replayMutationBoundary: boundary,
		});

		for (const cwd of [undefined, ".", "nested"] as const) {
			const cwdInput = cwd === undefined ? {} : { cwd };
			const effectiveCwd =
				cwd === "nested"
					? join(fixture.workspace, "nested")
					: fixture.workspace;
			const expectedPath = cwd === "nested" ? "child.py" : "nested/child.py";
			for (const [toolId, input] of [
				["tool:search.glob", { pattern: "**/*.py", ...cwdInput }],
				[
					"tool:search.grep",
					{ query: "needle", include: ["**/*.py"], ...cwdInput },
				],
			] as const) {
				const result = await invokeFile(service, toolId, input);
				expect(result.result).toMatchObject({
					ok: true,
					structured: { effective_cwd: effectiveCwd },
				});
				expect(result.result.modelText).toContain(expectedPath);
				expect(JSON.stringify(result.result)).not.toContain(fixture.external);
			}
		}
	});

	it("rejects Replay Search absolute, traversal, NUL, and symlink escapes", async () => {
		const fixture = fileFixture("search-escape");
		mkdirSync(join(fixture.external, "outside"), { recursive: true });
		symlinkSync(
			join(fixture.external, "outside"),
			join(fixture.workspace, "escape"),
		);
		const boundary = await createReplayFileMutationBoundary(fixture.workspace);

		for (const cwd of [
			join(fixture.external, "outside"),
			"C:\\outside",
			"../external",
			"nested\0escape",
			"escape",
			"escape/missing",
		]) {
			await expect(boundary.resolveSearchCwd({ cwd })).rejects.toMatchObject({
				code: "replay_file_path_not_allowed",
				retryable: false,
			});
		}
		const service = fileService({
			defaultCwd: fixture.workspace,
			replayMutationBoundary: boundary,
		});
		for (const toolId of ["tool:search.glob", "tool:search.grep"] as const) {
			const result = await invokeFile(
				service,
				toolId,
				toolId === "tool:search.glob"
					? { pattern: "**/*", cwd: "../external" }
					: { query: "needle", cwd: "../external" },
			);
			expect(result.result).toMatchObject({
				ok: false,
				error: { code: "replay_file_path_not_allowed", retryable: false },
			});
		}
	});

	it("keeps a contained missing Replay Search directory as not found", async () => {
		const fixture = fileFixture("search-missing");
		const boundary = await createReplayFileMutationBoundary(fixture.workspace);
		await expect(
			boundary.resolveSearchCwd({ cwd: "missing/nested" }),
		).resolves.toBe(join(fixture.workspace, "missing", "nested"));
		const service = fileService({
			defaultCwd: fixture.workspace,
			replayMutationBoundary: boundary,
		});
		const result = await invokeFile(service, "tool:search.glob", {
			pattern: "**/*",
			cwd: "missing/nested",
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "search_cwd_not_found" },
			structured: { cwd: join(fixture.workspace, "missing", "nested") },
		});
	});

	it("rejects absolute and dot-segment paths before write or update effects", async () => {
		const fixture = fileFixture("lexical");
		const absoluteTarget = join(fixture.external, "absolute.txt");
		const traversalTarget = join(fixture.external, "traversal.txt");
		writeFileSync(traversalTarget, "unchanged\n", "utf8");
		const boundary = await createReplayFileMutationBoundary(fixture.workspace);
		const service = fileService({
			defaultCwd: fixture.workspace,
			replayMutationBoundary: boundary,
		});

		const absolute = await invokeFile(service, "tool:file.write", {
			path: absoluteTarget,
			content: "must not exist\n",
		});
		const traversal = await invokeFile(service, "tool:file.update", {
			path: "../external/traversal.txt",
			replacements: [{ old_text: "unchanged", new_text: "changed" }],
		});

		expect(absolute.result).toMatchObject({
			ok: false,
			error: { code: "replay_file_path_not_allowed", retryable: false },
		});
		expect(traversal.result).toMatchObject({
			ok: false,
			error: { code: "replay_file_path_not_allowed", retryable: false },
		});
		expect(existsSync(absoluteTarget)).toBe(false);
		expect(readFileSync(traversalTarget, "utf8")).toBe("unchanged\n");
	});

	it("rejects a symlink escape before a File update changes the external target", async () => {
		const fixture = fileFixture("symlink");
		const externalTarget = join(fixture.external, "keep.txt");
		writeFileSync(externalTarget, "keep me\n", "utf8");
		symlinkSync(externalTarget, join(fixture.workspace, "escape.txt"));
		const boundary = await createReplayFileMutationBoundary(fixture.workspace);
		const service = fileService({
			defaultCwd: fixture.workspace,
			replayMutationBoundary: boundary,
		});

		const result = await invokeFile(service, "tool:file.update", {
			path: "escape.txt",
			replacements: [{ old_text: "keep me", new_text: "changed" }],
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "replay_file_path_not_allowed", retryable: false },
		});
		expect(existsSync(join(fixture.workspace, "escape.txt"))).toBe(true);
		expect(readFileSync(externalTarget, "utf8")).toBe("keep me\n");
	});

	it("rejects a dangling symlink whose future write target is external", async () => {
		const fixture = fileFixture("dangling-symlink");
		const externalTarget = join(fixture.external, "future.txt");
		symlinkSync(externalTarget, join(fixture.workspace, "future.txt"));
		const boundary = await createReplayFileMutationBoundary(fixture.workspace);
		const service = fileService({
			defaultCwd: fixture.workspace,
			replayMutationBoundary: boundary,
		});

		const result = await invokeFile(service, "tool:file.write", {
			path: "future.txt",
			content: "must not escape\n",
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "replay_file_path_not_allowed", retryable: false },
		});
		expect(existsSync(externalTarget)).toBe(false);
		expect(lstatSync(join(fixture.workspace, "future.txt")).isSymbolicLink()).toBe(
			true,
		);
	});

	it("does not newly forbid File reads outside the replay workspace", async () => {
		const fixture = fileFixture("read-outside");
		const externalTarget = join(fixture.external, "readable.txt");
		writeFileSync(externalTarget, "outside read remains allowed\n", "utf8");
		const boundary = await createReplayFileMutationBoundary(fixture.workspace);
		const service = fileService({
			defaultCwd: fixture.workspace,
			replayMutationBoundary: boundary,
		});

		const result = await invokeFile(service, "tool:file.read", {
			path: externalTarget,
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: "outside read remains allowed\n",
		});
	});
});

function fileFixture(label: string): {
	root: string;
	workspace: string;
	external: string;
} {
	const root = mkdtempSync(join(tmpdir(), `nimblings-resource-file-${label}-`));
	temporaryRoots.push(root);
	const workspace = join(root, "workspace");
	const external = join(root, "external");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(external, { recursive: true });
	return { root, workspace, external };
}

function fileService(input: Parameters<typeof createFileSystemToolHandlers>[0]) {
	return createToolInvocationService({
		registry: createToolRegistry(createFileSystemToolHandlers(input)),
		persistence: createInMemoryToolInvocationPersistence(),
	});
}

async function invokeFile(
	service: ReturnType<typeof fileService>,
	toolId: string,
	input: Record<string, unknown>,
) {
	return service.execute({
		tool_id: toolId,
		input: input as never,
		surface: "test",
		tool_invocation_id: `resource_file_${toolId.replaceAll(/[^a-z]/g, "_")}_${Math.random()}`,
		operation_id: `resource_operation_${toolId.replaceAll(/[^a-z]/g, "_")}_${Math.random()}`,
		provenance: {},
	});
}
