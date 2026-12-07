import type { JsonValue } from "../../../../core";
import {
	boundedUtf8TextPreview,
	createShellToolHandlers,
	shellModelText,
	type AnyToolHandler,
	type CreateShellToolHandlersOptions,
	type ShellProcessSupervisor,
	type ShellExecInput,
	type ToolExecutionContext,
	type ToolHandler,
	type ToolResult,
} from "../../../../tools";

/**
 * A deterministic shell.exec for tests that must not start an operating-system process. Its input schema and validation are the real
 * Shell's: it is built from the real handler and replaces only what runs. A foreground command answers `echo ...`, `exit N` and
 * `sleep ...` (timed out) in memory; a background command answers a made-up process_ref. The real Shell is the production tool; this
 * one lives with the tests.
 */

const SHELL_FIXTURE_TOOL_DESCRIPTION =
	"Run a deterministic v1 shell fixture. Foreground mode returns bounded stdout/stderr previews; background mode returns a managed process_ref fixture. This phase does not start OS processes.";

export type FakeShellToolOptions = Pick<CreateShellToolHandlersOptions, "defaultCwd" | "backgroundDenial">;

export function createFakeShellToolHandlers(options: FakeShellToolOptions = {}): AnyToolHandler[] {
	return [fakeShellExecHandler(options)];
}

export function fakeShellExecHandler(options: FakeShellToolOptions = {}): ToolHandler<ShellExecInput> {
	// The real handler supplies the schema and validation; its supervisor is never used, so a stand-in is enough.
	const real = createShellToolHandlers({ ...options, backend: "real", supervisor: {} as ShellProcessSupervisor })[0] as ToolHandler<ShellExecInput>;
	return {
		...real,
		spec: { ...real.spec, description: SHELL_FIXTURE_TOOL_DESCRIPTION, spec_hash: "shell_exec_fake:builtin", phase: "phase1" },
		async execute(input, context) {
			if (input.mode === "background") {
				const denied = options.backgroundDenial?.(context, "background_command");
				if (denied) return failure(denied.code, denied.message);
			}
			if (input.handback_seconds !== undefined) {
				const denied = options.backgroundDenial?.(context, "handback");
				if (denied) return failure(denied.code, denied.message);
				return failure("handback_unavailable", "handback_seconds is not available in this Shell: run the command in the foreground without it, or with mode \"background\" where that is allowed.");
			}
			if (input.mode === "background") return executeFakeAsyncShell(input, context);
			return executeFakeForegroundShell(input);
		},
	};
}

function failure(code: string, message: string): ToolResult {
	return { ok: false, summary: message, error: { code, message, retryable: false } };
}

function limitText(text: string, maxBytes: number): { text: string; bytes: number; truncated: boolean } {
	return boundedUtf8TextPreview(text, maxBytes);
}

function combinedSnapshot(
	stdout: { text: string; bytes: number; truncated: boolean },
	stderr: { text: string; bytes: number; truncated: boolean },
): { text: string; bytes: number; truncated: boolean } {
	return {
		text: [stdout.text, stderr.text].filter((text) => text.length > 0).join(stdout.text.endsWith("\n") ? "" : "\n"),
		bytes: stdout.bytes + stderr.bytes,
		truncated: stdout.truncated || stderr.truncated,
	};
}

/** The model-facing timeout text of a Shell that allows background commands. */
function shellFailureGuidance(code: string, message: string): string {
	if (code !== "shell_timeout") return message;
	const stuck = " A command that should have finished long before this may be stuck (for example an endless loop in the code under test): find that cause rather than only raising the limit.";
	return `${message} Raise timeout_ms, split the work into smaller commands, or run it with mode "background", which notifies you when it ends.${stuck}`;
}

function executeFakeForegroundShell(input: ShellExecInput): ToolResult {
	const result = fakeForegroundResult(input);
	const stdout = limitText(result.stdout, input.output_limit.max_stdout_bytes);
	const stderr = limitText(result.stderr, input.output_limit.max_stderr_bytes);
	const structured: Record<string, JsonValue> = {
		mode: "foreground",
		command_display: input.command,
		cwd: input.cwd ?? null,
		shell: input.shell ?? null,
		exit_code: result.exitCode,
		stdout_preview: stdout.text,
		stderr_preview: stderr.text,
		stdout_bytes: stdout.bytes,
		stderr_bytes: stderr.bytes,
		stdout_truncated: stdout.truncated,
		stderr_truncated: stderr.truncated,
		timed_out: result.timedOut,
		duration_ms: result.durationMs,
		signal: result.signal,
	};
	const modelText = shellModelText({
		exitCode: result.exitCode, signal: result.signal, durationMs: result.durationMs,
		timedOut: result.timedOut, timeoutMs: input.timeout_ms, output: combinedSnapshot(stdout, stderr),
	});
	if (!result.timedOut) {
		return {
			ok: true,
			summary: result.exitCode === 0
				? stdout.text.trim() || "Shell command completed."
				: `Shell command exited with code ${result.exitCode}.`,
			modelText,
			structured,
		};
	}
	const message = `Shell command timed out after ${input.timeout_ms ?? 0}ms.`;
	return {
		ok: false,
		summary: message,
		modelText,
		structured,
		error: { code: "shell_timeout", message: shellFailureGuidance("shell_timeout", message), retryable: false },
	};
}

function executeFakeAsyncShell(
	input: ShellExecInput,
	context: ToolExecutionContext,
): ToolResult {
	const readinessKind =
		typeof input.readiness?.kind === "string"
			? input.readiness.kind
			: "process_started";
	const processRef = `process_${context.tool_invocation_id}`;
	const structured: JsonValue = {
		mode: "background",
		command_display: input.command,
		cwd: input.cwd ?? null,
		shell: input.shell ?? null,
		process_ref: processRef,
		status: "ready",
		readiness: {
			kind: readinessKind,
			status: "ready",
		},
		ownership_scope: "tool_invocation",
		timed_out: false,
		duration_ms: 0,
	};
	return {
		ok: true,
		summary: `Started background shell fixture ${processRef}.`,
		modelText: `Started background shell fixture ${processRef}.`,
		structured,
	};
}

function fakeForegroundResult(input: ShellExecInput): {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	durationMs: number;
	signal: string | null;
} {
	const command = input.command.trim();
	if (command.startsWith("sleep ") && input.timeout_ms !== undefined) {
		return {
			exitCode: 124,
			stdout: "",
			stderr: "",
			timedOut: true,
			durationMs: input.timeout_ms,
			signal: "SIGTERM",
		};
	}
	const exitMatch = command.match(/^exit\s+(\d+)$/);
	if (exitMatch) {
		const exitCode = Number(exitMatch[1]);
		return {
			exitCode,
			stdout: "",
			stderr: exitCode === 0 ? "" : `exit ${exitCode}\n`,
			timedOut: false,
			durationMs: 0,
			signal: null,
		};
	}
	if (command === "echo") {
		return {
			exitCode: 0,
			stdout: "\n",
			stderr: "",
			timedOut: false,
			durationMs: 0,
			signal: null,
		};
	}
	if (command.startsWith("echo ")) {
		return {
			exitCode: 0,
			stdout: `${unquoteEcho(command.slice(5))}\n`,
			stderr: "",
			timedOut: false,
			durationMs: 0,
			signal: null,
		};
	}
	return {
		exitCode: 0,
		stdout: "",
		stderr: "",
		timedOut: false,
		durationMs: 0,
		signal: null,
	};
}

function unquoteEcho(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}
	return value;
}
