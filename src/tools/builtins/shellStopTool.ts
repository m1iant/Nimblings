import { SHELL_STOP_TOOL_DESCRIPTION } from "../../prompts";
import type { JsonValue } from "../../core";
import { SHELL_STOP_TOOL_ID } from "../toolIds";
import type { ToolExecutionContext, ToolHandler, ToolResult } from "../types";

export { SHELL_STOP_TOOL_ID } from "../toolIds";

/**
 * tool:shell.stop: a named Agent outside any graph (Captain, or a Teammate) stops one background
 * shell command by its process_ref, also one another named Agent started. The stop itself is the app's (it holds the process controller and
 * the one stop the page's Stop button uses); this file is the tool: the input rules and the model-facing results.
 */

export type ShellStopToolInput = { process_ref: string };

export type ShellStopOutcome =
	| { status: "stopped"; process_ref: string; /** Who started it, in words (for example "Captain" or "Teammate tester"). */ owner?: string }
	| { status: "already_ended"; process_ref: string; owner?: string }
	| { status: "refused"; code: "shell_process_not_found" | "shell_stop_forbidden" | "shell_stop_failed"; message: string };

export type ShellStopToolCapabilities = {
	/** Every caller lists the same schema; only a named Agent outside any graph (Captain or a Teammate) may stop. */
	callerIsNamedAgent(context: ToolExecutionContext): boolean;
	stop(input: ShellStopToolInput, context: ToolExecutionContext): Promise<ShellStopOutcome> | ShellStopOutcome;
};

export const SHELL_STOP_TOOL_SPEC = {
	tool_id: SHELL_STOP_TOOL_ID,
	display_name: "Shell Stop",
	description: SHELL_STOP_TOOL_DESCRIPTION,
	input_schema: {
		type: "object",
		required: ["process_ref"],
		properties: {
			process_ref: { type: "string", description: "The process_ref a background shell.exec call returned, or one read on the Processes page." },
		},
		additionalProperties: false,
	} as unknown as JsonValue,
	kind: "shell" as const,
	mutating: true,
	spec_hash: "shellStop",
	source: { component: "tools", ref: "shell.stop" },
	annotations: { read_only: false, mutating: true },
};

export function createShellStopToolHandlers(capabilities: ShellStopToolCapabilities): ToolHandler<ShellStopToolInput>[] {
	return [
		{
			spec: SHELL_STOP_TOOL_SPEC as ToolHandler<ShellStopToolInput>["spec"],
			validate(value) {
				const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : undefined;
				if (!record) throw invalid(`${SHELL_STOP_TOOL_ID} requires object input.`);
				const extra = Object.keys(record).filter((key) => key !== "process_ref");
				if (extra.length > 0) throw invalid(`${SHELL_STOP_TOOL_ID} accepts only process_ref; remove ${extra.join(", ")}.`);
				const ref = record.process_ref;
				if (typeof ref !== "string" || ref.trim().length === 0) throw invalid(`${SHELL_STOP_TOOL_ID} requires the non-empty process_ref of a background shell command.`);
				return { process_ref: ref.trim() };
			},
			async execute(input, context): Promise<ToolResult> {
				if (!capabilities.callerIsNamedAgent(context)) {
					const message = "shell.stop is available only to a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node). Commands you start here run in the foreground and end with their call (use timeout_ms); if earlier work needs stopping, report it in your result to whoever started you or the user.";
					return { ok: false, summary: message, error: { code: "shell_stop_named_agent_only", message, retryable: false } };
				}
				return shellStopResult(await capabilities.stop(input, context));
			},
		},
	];
}

export function shellStopResult(outcome: ShellStopOutcome): ToolResult {
	if (outcome.status === "refused") return { ok: false, summary: outcome.message, error: { code: outcome.code, message: outcome.message, retryable: false } };
	const structured: JsonValue = { status: outcome.status, process_ref: outcome.process_ref, ...(outcome.owner ? { owner: outcome.owner } : {}) };
	if (outcome.status === "already_ended") {
		return {
			ok: true,
			summary: `Command ${outcome.process_ref} had already ended.`,
			modelText: `Command ${outcome.process_ref} had already ended; nothing was stopped. Its end is reported to whoever started it as a runtime notice.`,
			structured,
		};
	}
	return {
		ok: true,
		summary: `Stopped command ${outcome.process_ref}.`,
		modelText: `Command ${outcome.process_ref}${outcome.owner ? `, started by ${outcome.owner},` : ""} was stopped. The stop is recorded as yours, and whoever started it is told, as for any command that ends. Check its ports and files before starting a replacement.`,
		structured,
	};
}

function invalid(message: string) {
	return { code: "tool_input_invalid", message, retryable: false };
}
