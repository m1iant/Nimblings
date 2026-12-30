import { resolve } from "node:path";
import { objectArg } from "./toolInputReaders";
import {
	SHELL_FOREGROUND_TOOL_DESCRIPTION,
	HANDBACK_SECONDS_DESCRIPTION,
	SHELL_REAL_TOOL_DESCRIPTION,
} from "../../prompts";
import { parseCallMode, type JsonValue } from "../../core";
import {
	NIMBLINGS_SCRATCH_DIR_ENV,
	scratchScopeKeyFromProvenance,
	type ScratchDirectoryManager,
} from "../scratch/scratchDirectoryManager";
import {
	ShellProcessSupervisor,
	shellProcessRefForToolInvocation,
} from "../shell/processSupervisor";
import { isEmptyShellSearch } from "./shellSearchResult";
import type {
	ShellExecInput,
	ShellExecMode,
	ShellOutputSpillSnapshot,
	ShellReadinessResult,
	ShellSupervisorResult,
} from "../shell/types";
import { SHELL_EXEC_TOOL_ID } from "../toolIds";
import type { AnyToolHandler, ToolExecutionContext, ToolHandler, ToolResult } from "../types";

export { SHELL_EXEC_TOOL_ID } from "../toolIds";

export const DEFAULT_SHELL_OUTPUT_BYTES = 64 * 1024;

export function resolveShellOutputBytes(
	explicitBytes: number | undefined,
	policyMaxBytes: number | undefined,
): number {
	return (
		explicitBytes ??
		Math.min(
			DEFAULT_SHELL_OUTPUT_BYTES,
			policyMaxBytes ?? DEFAULT_SHELL_OUTPUT_BYTES,
		)
	);
}

export {
	ShellProcessSupervisor,
	SHELL_COLOR_ENVIRONMENT,
	shellProcessRefForToolInvocation,
	toolInvocationIdForShellProcessRef,
} from "../shell/processSupervisor";
export type {
	ManagedShellProcessSnapshot,
	ShellConsoleOutputSink,
	ShellConsoleSnapshot,
	ShellExecInput,
	ShellOutputChunk,
	ShellOutputChunkSink,
	ShellOutputLimit,
	ShellOutputSnapshot,
	ShellOutputSpillOptions,
	ShellOutputSpillSnapshot,
	ShellReadinessResult,
	ShellSupervisorResult,
	ShellSupervisorStopResult,
} from "../shell/types";

export type ShellToolBackend = "real" | "real_foreground";

export type CreateShellToolHandlersOptions = {
	backend?: ShellToolBackend;
	supervisor?: ShellProcessSupervisor;
	defaultCwd?: string;
	scratchManager?: ScratchDirectoryManager;
	/**
	 * A refusal for a background command (mode "background") from a caller that may not start one: a graph node,
	 * a Nimbling, a Teammate's direct chat while a Flow runs. Checked first, before anything starts. Absent: no extra refusal.
	 */
	backgroundDenial?: (context: ToolExecutionContext, what?: ShellBackgroundWhat) => { code: string; message: string } | undefined;
	/**
	 * Hands a foreground command back as a background one when its `handback_seconds` have passed. `record` writes the
	 * durable fact in one synchronous step and answers whether it was written (the call is still running); `schedule` arms the timer
	 * and returns its cancel function (the default is `setTimeout`; tests inject a manual one). Absent: `handback_seconds` is refused.
	 */
	handback?: ShellHandbackCapability;
};

/** What a caller asked for that needs the right to run in the background: a background command, or a foreground one that is handed back. */
export type ShellBackgroundWhat = "background_command" | "handback";

export type ShellHandbackCapability = {
	record(context: ToolExecutionContext): boolean;
	schedule?(run: () => void, delayMs: number): () => void;
};

/** The handback time a caller may ask for, in whole seconds. */
export const SHELL_HANDBACK_MIN_SECONDS = 30;
export const SHELL_HANDBACK_MAX_SECONDS = 1000;

/** shell.exec. A background command (mode "background") reports its own end; there is no separate wait tool. */
export function createShellToolHandlers(
	options: CreateShellToolHandlersOptions = {},
): AnyToolHandler[] {
	return [shellExecHandler(options)];
}

export function createRealShellToolHandlers(
	options: Omit<CreateShellToolHandlersOptions, "backend"> = {},
): AnyToolHandler[] {
	return createShellToolHandlers({ ...options, backend: "real" });
}

export function createForegroundRealShellToolHandlers(
	options: Omit<CreateShellToolHandlersOptions, "backend"> = {},
): AnyToolHandler[] {
	return createShellToolHandlers({ ...options, backend: "real_foreground" });
}

function seconds(ms: number): string {
	return (Math.round(ms / 100) / 10).toFixed(1);
}

export function shellExecHandler(
	options: CreateShellToolHandlersOptions = {},
): ToolHandler<ShellExecInput> {
	const backend = options.backend ?? "real";
	const allowedModes = shellAllowedModes(backend);
	const supervisor = options.supervisor ?? new ShellProcessSupervisor();
	const handler: ToolHandler<ShellExecInput> = {
		workCountCwd: options.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: SHELL_EXEC_TOOL_ID,
			display_name: "Shell Exec",
			description: shellToolDescription(backend),
			input_schema: {
				type: "object",
				required: ["command"],
				properties: {
					command: { type: "string" },
					cwd: { type: "string" },
					shell: { type: "string" },
					env: { type: "object" },
					mode: { type: "string", enum: [...allowedModes] },
					timeout_ms: { type: "integer" },
					stdin_text: { type: "string" },
					output_limit: {
						type: "object",
						properties: {
							max_stdout_bytes: { type: "integer" },
							max_stderr_bytes: { type: "integer" },
						},
						additionalProperties: false,
					},
					ui_visibility: {
						type: "string",
						enum: ["collapsed", "visible"],
					},
					...(backend === "real_foreground"
						? {}
						: {
									readiness: { type: "object" },
									handback_seconds: { type: "integer", description: HANDBACK_SECONDS_DESCRIPTION },
							}),
				},
				additionalProperties: false,
			},
			kind: "shell",
			mutating: true,
			spec_hash: shellSpecHash(backend),
			// Explicit, so a label change cannot move the real Shell out of phase2 (the default phase is read from the label).
			phase: "phase2",
			source: { component: "tools", ref: "shell.exec" },
			annotations: { read_only: false, mutating: true },
		},
		validate(value, context) {
			const record = objectArg(value, SHELL_EXEC_TOOL_ID);
			const rawCwd = optionalString(record, "cwd", SHELL_EXEC_TOOL_ID);
			return {
				command: requiredString(record, "command", SHELL_EXEC_TOOL_ID),
				cwd: rawCwd
					? (options.defaultCwd ? resolve(options.defaultCwd, rawCwd) : rawCwd)
					: options.defaultCwd,
				shell: optionalString(record, "shell", SHELL_EXEC_TOOL_ID),
				env: optionalStringRecord(record, "env", SHELL_EXEC_TOOL_ID),
				mode: optionalMode(record, allowedModes),
				timeout_ms:
					optionalPositiveInteger(record, "timeout_ms") ??
					context.effectivePolicy?.shell.timeout_ms?.max,
				stdin_text: optionalRawString(record, "stdin_text", SHELL_EXEC_TOOL_ID),
				output_limit: outputLimit(
					record,
					context.effectivePolicy?.shell.output?.max_bytes,
				),
				ui_visibility: optionalUiVisibility(record),
				...(backend === "real_foreground"
					? {}
					: {
							readiness: optionalObject(
								record,
								"readiness",
								SHELL_EXEC_TOOL_ID,
							),
							...optionalHandbackSeconds(record, optionalMode(record, allowedModes)),
						}),
			};
		},
		async execute(input, context) {
			if (input.mode === "background") {
				const denied = options.backgroundDenial?.(context, "background_command");
				if (denied) return backgroundCallFailure(denied.code, denied.message);
			}
			if (input.handback_seconds !== undefined) {
				// A handback is a background command in the making: refused where one is, before anything starts.
				const denied = options.backgroundDenial?.(context, "handback");
				if (denied) return backgroundCallFailure(denied.code, denied.message);
				if (!options.handback)
					return backgroundCallFailure("handback_unavailable", "handback_seconds is not available in this Shell: run the command in the foreground without it, or with mode \"background\" where that is allowed.");
			}
			return executeRealShell(
				input,
				context,
				supervisor,
				allowedModes.includes("background"),
				options.handback,
				options.scratchManager ?? context.scratchManager,
			);
		},
	};
	return handler;
}

function shellAllowedModes(
	backend: ShellToolBackend,
): readonly ShellExecMode[] {
	return backend === "real_foreground"
		? (["foreground"] as const)
		: (["foreground", "background"] as const);
}

function shellToolDescription(backend: ShellToolBackend): string {
	if (backend === "real_foreground") {
		return SHELL_FOREGROUND_TOOL_DESCRIPTION;
	}
	return SHELL_REAL_TOOL_DESCRIPTION;
}

function shellSpecHash(backend: ShellToolBackend): string {
	if (backend === "real_foreground") {
		return "shellExecForeground";
	}
	return "shellExecBackground";
}

/**
 * A foreground command an agent starts without timeout_ms (and with no policy limit) stops after this long, so
 * a command that never ends (an endless loop in the code under test) hands control back to the agent instead of
 * hanging its Turn. Graph ShellNodes and ToolNodes keep waiting for the real exit: their result drives routing.
 */
export const AGENT_SHELL_DEFAULT_TIMEOUT_MS = 300_000;

const AGENT_SHELL_SURFACES: ReadonlySet<ToolExecutionContext["surface"]> = new Set([
	"ai_node_tool_call",
	"captain_agent_tool_call",
	"agent_tool_call",
]);

/** The input a real Shell runs: an agent's foreground command without a limit gets AGENT_SHELL_DEFAULT_TIMEOUT_MS. */
export function withAgentShellDefaultTimeout<T extends { timeout_ms?: number; mode?: string; handback_seconds?: number }>(
	input: T,
	surface: ToolExecutionContext["surface"],
): T {
	// A command that may be handed back as a background one is not cut off at five minutes: the handback comes first.
	return input.timeout_ms === undefined && input.mode !== "background" && input.handback_seconds === undefined && AGENT_SHELL_SURFACES.has(surface)
		? { ...input, timeout_ms: AGENT_SHELL_DEFAULT_TIMEOUT_MS }
		: input;
}

async function executeRealShell(
	requested: ShellExecInput,
	context: ToolExecutionContext,
	supervisor: ShellProcessSupervisor,
	asyncAllowed: boolean,
	handback?: ShellHandbackCapability,
	scratchManager?: ScratchDirectoryManager,
): Promise<ToolResult> {
	const baseInput = withAgentShellDefaultTimeout(requested, context.surface);
	const processRef = shellProcessRefForToolInvocation(context.tool_invocation_id);
	const scopeKey = scratchManager
		? scratchScopeKeyFromProvenance(context.provenance, context.tool_invocation_id)
		: undefined;
	const isInvocationFallbackScope =
		Boolean(scopeKey) &&
		!context.provenance.node_run_id &&
		!context.provenance.turn_id;
	const scope =
		scopeKey && scratchManager
			? scratchManager.ensureScope(scopeKey)
			: undefined;
	const releaseInvocationPin =
		scopeKey && scratchManager
			? scratchManager.pin(scopeKey, `invocation:${context.tool_invocation_id}`)
			: undefined;
	const input: ShellExecInput = scope
		? {
				...baseInput,
				env: {
					...baseInput.env,
					[NIMBLINGS_SCRATCH_DIR_ENV]: scope.scratchDir,
					...(scope.runDir ? { NIMBLINGS_RUN_DIR: scope.runDir } : {}),
				},
			}
		: baseInput;
	const spillOptions =
		scope && scopeKey && scratchManager && !isInvocationFallbackScope
			? {
					spillDir: scope.spillDir,
					fileId: processRef,
					verifySpillDir: () => scratchManager.verifySpillDirectory(scopeKey),
				}
			: undefined;
	const acquireBackgroundPin =
		scopeKey && scratchManager
			? () => scratchManager.pin(scopeKey, processRef)
			: undefined;
	let handedBack = false;
	let cancelHandback: (() => void) | undefined;
	let result: ShellSupervisorResult;
	try {
		if (input.mode !== "background" && input.handback_seconds !== undefined && handback) {
			// The timer asks the supervisor to release the still-running command; the durable fact is written first, inside the release.
			const schedule = handback.schedule ?? ((run: () => void, delayMs: number) => {
				const timer = setTimeout(run, delayMs);
				timer.unref?.();
				return () => clearTimeout(timer);
			});
			cancelHandback = schedule(() => {
				if (supervisor.detachForeground(processRef, () => handback.record(context)) === "detached") handedBack = true;
			}, input.handback_seconds * 1000);
		}
		result =
			input.mode === "background"
				? await supervisor.startAsync(input, {
						processRef,
						cancellation: context.cancellation,
						spill: spillOptions,
						acquireBackgroundPin,
					})
				: await supervisor.runForeground(input, {
						processRef,
						cancellation: context.cancellation,
						spill: spillOptions,
						acquireBackgroundPin,
					});
	} finally {
		cancelHandback?.();
		releaseInvocationPin?.();
		if (isInvocationFallbackScope && scopeKey && scratchManager) {
			scratchManager.endScope(scopeKey);
		}
	}
	const structured = realShellStructuredResult(result);
	const modelText = result.mode === "foreground" ? shellModelText({
		exitCode: result.exit_code, signal: result.signal, durationMs: result.duration_ms,
		timedOut: result.timed_out, timeoutMs: input.timeout_ms,
		output: result.output ?? combinedSnapshot(result.stdout, result.stderr),
		spill: result.spill,
	}) : undefined;
	if (isEmptyShellSearch(input, result)) {
		return {
			ok: true,
			summary: "No matches found.",
			modelText,
			structured: { ...structured, search_outcome: "empty", match_count: 0 },
		};
	}
	const error = result.error;
	// Like Codex, a command that ran is a result whatever its exit code: the model reads
	// the code. Only a command that could not run to completion is a Tool failure.
	const ok =
		!error &&
		(result.mode === "background"
			? result.status === "ready" && result.readiness?.status === "ready"
			: !result.timed_out);

	if (ok) {
		if (result.mode === "background") {
			const processRef = result.process_ref;
			if (processRef) {
				context.registerTerminalPersistenceCleanup?.({
					resource_kind: "shell_process",
					resource_id: processRef,
					cleanup: async () => {
						const stopped = await supervisor.stop(processRef);
						if (stopped.status === "kill_failed") {
							return {
								status: "failed" as const,
								failure_code: "kill_failed" as const,
							};
						}
						return { status: "cleaned" as const };
					},
				});
			}
			if (result.moved_to_background) return movedToBackgroundResult(result, structured, handedBack ? input.handback_seconds : undefined);
			const summary = `Started background shell process ${result.process_ref}.`;
			return {
				ok: true,
				summary,
				modelText: summary,
				structured,
			};
		}
		return {
			ok: true,
			summary: result.exit_code === 0
				? result.stdout.text.trim() || "Shell command completed."
				: `Shell command exited with code ${result.exit_code}.`,
			modelText,
			structured,
		};
	}

	const code = error?.code ?? "shell_timeout";
	const message =
		error?.message ??
		`Shell command timed out after ${input.timeout_ms ?? 0}ms.`;
	if (code === "shell_close_unconfirmed") {
		context.registerTerminalPersistenceCleanup?.({
			resource_kind: "shell_process", resource_id: processRef,
			cleanup: async () => (await supervisor.stop(processRef)).status === "kill_failed"
				? { status: "failed", failure_code: "kill_failed" }
				: { status: "cleaned" },
		});
	}
	return {
		ok: false,
		summary: message,
		modelText: code === "shell_close_unconfirmed" || code === "shell_host_closing" ? `${message}\n${modelText ?? ""}` : modelText,
		structured,
		error: { code, message: shellFailureGuidance(code, message, asyncAllowed), retryable: error?.retryable ?? false },
	};
}

/**
 * What the model reads from a foreground command, in Codex's shape: exit code and wall
 * time first, then stdout and stderr together in arrival order. A long output keeps its
 * head and tail, and says how long it was.
 */
export function shellModelText(input: {
	exitCode: number | null;
	signal: string | null;
	durationMs: number;
	timedOut: boolean;
	timeoutMs?: number;
	output: { text: string; bytes: number; truncated: boolean };
	spill?: ShellOutputSpillSnapshot;
}): string {
	const lines = [
		...(input.timedOut ? [`Timed out after ${input.timeoutMs ?? input.durationMs} ms.`] : []),
		input.exitCode === null
			? `Exit code: none${input.signal ? ` (ended by ${input.signal})` : ""}`
			: `Exit code: ${input.exitCode}`,
		`Wall time: ${(Math.round(input.durationMs / 100) / 10).toFixed(1)} seconds`,
		...(input.output.truncated
			? [
					`Total output: ${input.output.bytes} bytes; the middle is omitted.`,
					...(input.spill
						? [
								`Full output saved to: ${input.spill.path}${input.spill.truncated ? ` (capped at ${input.spill.bytes} bytes)` : ""}`,
							]
						: []),
				]
			: []),
		"Output:",
	];
	return `${lines.join("\n")}\n${input.output.text}`;
}

/** The command output part of `shellModelText`, without the exit code and timing lines. */
export function shellModelOutput(modelText: string): string {
	if (modelText.startsWith("Output:\n")) return modelText.slice("Output:\n".length);
	const at = modelText.indexOf("\nOutput:\n");
	return at < 0 ? modelText : modelText.slice(at + "\nOutput:\n".length);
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

/** What to do next: the summary stays the bare fact; the model-facing error adds a correction this backend actually supports. */
function shellFailureGuidance(code: string, message: string, asyncAllowed: boolean): string {
	if (code !== "shell_timeout") return message;
	const stuck = " A command that should have finished long before this may be stuck (for example an endless loop in the code under test): find that cause rather than only raising the limit.";
	return (asyncAllowed
		? `${message} Raise timeout_ms, split the work into smaller commands, or run it with mode "background", which notifies you when it ends.`
		: `${message} Raise timeout_ms or split the work into smaller commands; this Shell runs foreground commands only.`) + stuck;
}

/**
 * The result of a foreground command the user moved to the background: a success (the command was not stopped), recorded like a command
 * started in background mode so the process is tracked and its end is told to the caller as a runtime notice.
 */
function movedToBackgroundResult(result: ShellSupervisorResult, structured: Record<string, JsonValue>, handbackSeconds?: number): ToolResult {
	const outputSnapshot = result.output ?? combinedSnapshot(result.stdout, result.stderr);
	const output = outputSnapshot.text.trim();
	const spillLine =
		outputSnapshot.truncated && result.spill
			? `Partial output captured so far was truncated; spill file (readable while this Turn is active): ${result.spill.path}${result.spill.truncated ? ` (capped at ${result.spill.bytes} bytes)` : ""}`
			: undefined;
	if (handbackSeconds !== undefined) {
		const modelText = [
			`This command was still running after the ${handbackSeconds} seconds you set with handback_seconds, so it was handed back as a background command (not a failure, and it was not stopped). It keeps running as ${result.process_ref}, ${seconds(result.duration_ms)} seconds in.`,
			"When it ends you receive its exit code and output as a runtime notice (a report, not a new instruction); you can also stop it with shell.stop. What to do meanwhile, and whether to end your Turn, is up to you.",
			...(spillLine ? [spillLine] : []),
			output ? `Output so far:\n${output}` : "No output so far.",
		].join("\n\n");
		return { ok: true, summary: `Handed back to the background after ${handbackSeconds} seconds: ${result.process_ref} keeps running.`, modelText, structured: { ...structured, moved_to_background: true, handed_back: true } };
	}
	const summary = `Moved to the background by the user: ${result.process_ref} keeps running.`;
	const modelText = [
		`The user moved this command to the background while it was running (not a failure, and it was not stopped). It keeps running as ${result.process_ref}, ${seconds(result.duration_ms)} seconds in.`,
		"When it ends you receive its exit code and output as a runtime notice (a report, not a new instruction); What to do meanwhile, and whether to end your Turn, is up to you.",
		...(spillLine ? [spillLine] : []),
		output ? `Output so far:\n${output}` : "No output so far.",
	].join("\n\n");
	return { ok: true, summary, modelText, structured: { ...structured, moved_to_background: true } };
}

function realShellStructuredResult(
	result: ShellSupervisorResult,
): Record<string, JsonValue> {
	if (result.mode === "background") {
		const structured: Record<string, JsonValue> = {
			mode: result.mode,
			command_display: result.command,
			cwd: result.cwd ?? null,
			shell: result.shell ?? null,
			process_ref: result.process_ref ?? null,
			status: result.status,
			timed_out: result.timed_out,
			duration_ms: result.duration_ms,
			ownership_scope: "tool_invocation",
		};
		if (result.readiness)
			structured.readiness = readinessResult(result.readiness);
		if (result.spill) {
			structured.output_spill_path = result.spill.path;
			structured.output_spill_bytes = result.spill.bytes;
			if (result.spill.truncated) structured.output_spill_truncated = true;
		}
		return structured;
	}
	const structured: Record<string, JsonValue> = {
		mode: result.mode,
		command_display: result.command,
		cwd: result.cwd ?? null,
		shell: result.shell ?? null,
		exit_code: result.exit_code,
		stdout_preview: result.stdout.text,
		stderr_preview: result.stderr.text,
		stdout_bytes: result.stdout.bytes,
		stderr_bytes: result.stderr.bytes,
		stdout_truncated: result.stdout.truncated,
		stderr_truncated: result.stderr.truncated,
		timed_out: result.timed_out,
		duration_ms: result.duration_ms,
		signal: result.signal,
	};
	if (result.spill) {
		structured.output_spill_path = result.spill.path;
		structured.output_spill_bytes = result.spill.bytes;
		if (result.spill.truncated) structured.output_spill_truncated = true;
	}
	return structured;
}

function readinessResult(readiness: ShellReadinessResult): JsonValue {
	const structured: Record<string, JsonValue> = {
		kind: readiness.kind,
		status: readiness.status,
	};
	if (readiness.matched !== undefined) structured.matched = readiness.matched;
	if (readiness.host !== undefined) structured.host = readiness.host;
	if (readiness.port !== undefined) structured.port = readiness.port;
	if (readiness.url !== undefined) structured.url = readiness.url;
	if (readiness.expected_status !== undefined) {
		structured.expected_status = readiness.expected_status;
	}
	if (readiness.status_code !== undefined) {
		structured.status_code = readiness.status_code;
	}
	if (readiness.message !== undefined) structured.message = readiness.message;
	if (readiness.timeout_ms !== undefined) {
		structured.timeout_ms = readiness.timeout_ms;
	}
	return structured;
}

function requiredString(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): string {
	const value = record[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw toolInputError(`${toolId} requires non-empty ${key}.`);
	}
	return value;
}

function optionalString(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw toolInputError(
			`${toolId} optional ${key} must be a non-empty string when provided.`,
		);
	}
	return value;
}

function optionalRawString(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw toolInputError(`${toolId} optional ${key} must be a string.`);
	}
	return value;
}

function optionalPositiveInteger(
	record: Record<string, JsonValue>,
	key: string,
): number | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw toolInputError(`${key} must be a positive integer when provided.`);
	}
	return value;
}

function optionalStringRecord(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): Record<string, string> | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw toolInputError(`${toolId} optional ${key} must be an object.`);
	}
	const env: Record<string, string> = {};
	for (const [envKey, envValue] of Object.entries(value)) {
		if (typeof envValue !== "string") {
			throw toolInputError(`${toolId} env values must be strings.`);
		}
		env[envKey] = envValue;
	}
	return env;
}

function optionalObject(
	record: Record<string, JsonValue>,
	key: string,
	toolId: string,
): Record<string, JsonValue> | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw toolInputError(`${toolId} optional ${key} must be an object.`);
	}
	return value;
}

function optionalMode(
	record: Record<string, JsonValue>,
	allowedModes: readonly ShellExecMode[],
): ShellExecMode {
	const value = parseCallMode(record.mode);
	if (value !== undefined && allowedModes.includes(value)) return value;
	throw toolInputError(
		`mode must be ${allowedModes.join(" or ")} when provided.`,
	);
}

function optionalUiVisibility(
	record: Record<string, JsonValue>,
): "collapsed" | "visible" | undefined {
	const value = record.ui_visibility;
	if (value === undefined) return undefined;
	if (value === "collapsed" || value === "visible") return value;
	throw toolInputError(
		"ui_visibility must be collapsed or visible when provided.",
	);
}

function outputLimit(
	record: Record<string, JsonValue>,
	policyMaxBytes: number | undefined,
): {
	max_stdout_bytes: number;
	max_stderr_bytes: number;
} {
	const value = record.output_limit;
	if (
		value !== undefined &&
		(!value || typeof value !== "object" || Array.isArray(value))
	) {
		throw toolInputError("output_limit must be an object when provided.");
	}
	const limit = value ?? {};
	return {
		max_stdout_bytes: resolveShellOutputBytes(
			optionalPositiveInteger(limit, "max_stdout_bytes"),
			policyMaxBytes,
		),
		max_stderr_bytes: resolveShellOutputBytes(
			optionalPositiveInteger(limit, "max_stderr_bytes"),
			policyMaxBytes,
		),
	};
}

/** handback_seconds: a whole number of seconds from 30 to 1000, for a foreground command only. */
function optionalHandbackSeconds(record: Record<string, JsonValue>, mode: ShellExecMode | undefined): { handback_seconds?: number } {
	const value = record.handback_seconds;
	if (value === undefined) return {};
	if (typeof value !== "number" || !Number.isInteger(value) || value < SHELL_HANDBACK_MIN_SECONDS || value > SHELL_HANDBACK_MAX_SECONDS)
		throw toolInputError(`${SHELL_EXEC_TOOL_ID} handback_seconds must be a whole number of seconds from ${SHELL_HANDBACK_MIN_SECONDS} to ${SHELL_HANDBACK_MAX_SECONDS}.`);
	if (mode === "background")
		throw toolInputError(`${SHELL_EXEC_TOOL_ID} handback_seconds is for a foreground command; a command with mode "background" already runs in the background. Remove one of them.`);
	return { handback_seconds: value };
}

function backgroundCallFailure(code: string, message: string): ToolResult {
	return { ok: false, summary: message, error: { code, message, retryable: false } };
}

function toolInputError(message: string) {
	return {
		code: "tool_input_invalid",
		message,
		retryable: false,
	};
}
