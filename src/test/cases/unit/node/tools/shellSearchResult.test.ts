import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { isEmptyShellSearch } from "../../../../../tools/builtins/shellSearchResult";
import {
	createRealShellToolHandlers,
	ShellProcessSupervisor,
} from "../../../../../tools";
import type {
	ShellExecInput,
	ShellSupervisorResult,
	ToolExecutionContext,
} from "../../../../../tools";

const tempRoots: string[] = [];
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
	if (tempRoots.length) tempRoots.forEach(path => rmSync(path, { recursive: true, force: true }));
});

describe("single Shell search outcome", () => {
	it.each([
		"rg absent src",
		"rg -nF 'a|b' src",
		'rg -g "*.ts" --hidden -e absent src',
		"rg --json --regexp=absent src",
		"rg -- '--no-config'",
		"grep absent file.txt",
		"grep -rinE 'a|b' src",
		"grep -c -e absent file.txt",
		"/usr/bin/grep -- absent file.txt",
		"rg --max-count=1 absent src",
		"rg --max-count 01 absent src",
		"rg -nm2 absent src",
		"grep -m 1 absent file.txt",
		"grep -m+2 absent file.txt",
		"grep -e -m0 absent.txt",
	])("recognizes an unambiguous no-match result: %s", (command) => {
		expect(isEmptyShellSearch(input(command), result(command))).toBe(true);
	});

	it.each([
		"rg absent src | head",
		"rg absent src && echo done",
		"rg absent src; exit 1",
		"rg absent src\necho done",
		"rg absent src > output.txt",
		"rg absent < input.txt",
		'rg "$(printf absent)" src',
		"rg `printf absent` src",
		"rg $PATTERN src",
		"rg absent *.ts",
		"rg absent {src,lib}",
		"rg absent src # comment",
		"rg 'unterminated",
		"rg absent src &",
		"(rg absent src)",
		"env rg absent src",
		"PATTERN=x rg absent src",
		"git grep absent",
		"git diff --exit-code",
		"custom-rg absent",
		"/tmp/rg absent",
		"rg --files src",
		"rg --files-without-match absent src",
		"rg --pre processor absent",
		"rg --unknown absent",
		"grep -L absent src",
		"rg -e",
		"rg --max-count=0 needle src",
		"rg --max-count 00 needle src",
		"rg -m0 needle src",
		"rg -m 0 needle src",
		"rg -nm000 needle src",
		"grep -m0 needle file.txt",
		"grep -nm 0 needle file.txt",
		"grep --max-count=+0 needle file.txt",
		"grep --max-count 0 needle file.txt",
		"grep -m-0 needle file.txt",
		"rg --max-count=1 -m0 needle src",
		"rg --max-count= needle src",
	])("leaves unknown syntax or behavior unchanged: %s", (command) => {
		expect(isEmptyShellSearch(input(command), result(command))).toBe(false);
	});

	it.each([
		{ exit_code: 2 },
		{ exit_code: 0 },
		{ signal: "SIGTERM" },
		{ timed_out: true },
		{ mode: "background" as const },
		{ status: "failed" as const },
		{ error: { code: "permission_denied", message: "Permission denied" } },
		{ stderr: { text: "unreadable file", bytes: 15, truncated: false } },
		{ stderr: { text: "", bytes: 15, truncated: true } },
		{ stdout: { text: "0", bytes: 2, truncated: true } },
	])("preserves errors and incomplete process evidence %j", (changes) => {
		expect(
			isEmptyShellSearch(input("rg absent"), {
				...result("rg absent"),
				...changes,
			}),
		).toBe(false);
	});

	it("does not guess configured search modes or unsupported shell behavior", () => {
		const configured = {
			...input("rg absent"),
			env: { RIPGREP_CONFIG_PATH: "/configured/search" },
		};
		expect(isEmptyShellSearch(configured, result(configured.command))).toBe(
			false,
		);
		expect(
			isEmptyShellSearch(
				{ ...configured, command: "rg --no-config absent" },
				result("rg --no-config absent"),
			),
		).toBe(true);
		expect(
			isEmptyShellSearch(
				{ ...configured, command: "rg -e --no-config" },
				result("rg -e --no-config"),
			),
		).toBe(false);
		expect(
			isEmptyShellSearch(
				{ ...input("grep absent"), env: { GREP_OPTIONS: "-L" } },
				result("grep absent"),
			),
		).toBe(false);
		expect(
			isEmptyShellSearch(
				{ ...input("rg absent"), shell: "/bin/fish" },
				result("rg absent"),
			),
		).toBe(false);
	});

	it("returns successful Empty while retaining exit 1 and captured output", async () => {
		const command = "grep -c absent file.txt";
		const supervisor = new ShellProcessSupervisor();
		vi.spyOn(supervisor, "runForeground").mockResolvedValue({
			...result(command),
			stdout: { text: "0\n", bytes: 2, truncated: false },
		});
		const [handler] = createRealShellToolHandlers({ supervisor });
		const actual = await handler.execute(input(command), context);
		expect(actual).toMatchObject({
			ok: true,
			summary: "No matches found.",
			modelText: "Exit code: 1\nWall time: 0.0 seconds\nOutput:\n0\n",
			structured: {
				search_outcome: "empty",
				match_count: 0,
				exit_code: 1,
				stdout_preview: "0\n",
				stdout_bytes: 2,
				stderr_preview: "",
				stderr_bytes: 0,
			},
		});
		expect(actual.error).toBeUndefined();
	});

	it("keeps real skipped/truncated searches as plain exit-code results and recognizes a complete positive-cap no-match", async () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-search-empty-audit-"));
		tempRoots.push(root);
		writeFileSync(join(root, "input.txt"), "needle\n");
		const [handler] = createRealShellToolHandlers({ defaultCwd: root });
		if (!handler) throw new Error("Missing Shell handler.");
		const skipped = await handler.execute(
			{ ...input("/usr/bin/grep -m0 needle input.txt"), cwd: root },
			context,
		);
		expect(skipped.ok).toBe(true);
		expect(skipped.modelText).toMatch(/^Exit code: 1\n/);
		expect(skipped.structured).toMatchObject({ exit_code: 1 });
		expect(skipped.structured).not.toHaveProperty("search_outcome");
		const truncated = await handler.execute(
			{
				...input("/usr/bin/grep -c absent input.txt"),
				cwd: root,
				output_limit: { max_stdout_bytes: 1, max_stderr_bytes: 1024 },
			},
			context,
		);
		expect(truncated.ok).toBe(true);
		expect(truncated.structured).toMatchObject({
			exit_code: 1,
			stdout_truncated: true,
		});
		expect(truncated.structured).not.toHaveProperty("search_outcome");
		const completed = await handler.execute(
			{ ...input("/usr/bin/grep -m1 absent input.txt"), cwd: root },
			context,
		);
		expect(completed.ok).toBe(true);
		expect(completed.structured).toMatchObject({
			exit_code: 1,
			match_count: 0,
			search_outcome: "empty",
		});
	});
});

function input(command: string): ShellExecInput {
	return {
		command,
		mode: "foreground",
		env: { RIPGREP_CONFIG_PATH: "", GREP_OPTIONS: "" },
		output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
	};
}
function result(command: string): ShellSupervisorResult {
	return {
		command,
		mode: "foreground",
		status: "exited",
		exit_code: 1,
		signal: null,
		stdout: { text: "", bytes: 0, truncated: false },
		stderr: { text: "", bytes: 0, truncated: false },
		timed_out: false,
		duration_ms: 1,
	};
}
const context: ToolExecutionContext = {
	tool_invocation_id: "tool_invocation_search",
	operation_id: "tool_invocation_search",
	surface: "test",
	provenance: {},
};
