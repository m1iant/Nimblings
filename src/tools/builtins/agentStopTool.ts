import { AGENT_STOP_TOOL_DESCRIPTION } from "../../prompts";
import type { JsonValue } from "../../core";
import { AGENT_STOP_TOOL_ID } from "../toolIds";
import type { ToolExecutionContext, ToolHandler, ToolResult } from "../types";

export { AGENT_STOP_TOOL_ID } from "../toolIds";

/**
 * tool:agent.stop: a named Agent outside any graph (Captain, or a Teammate) stops one background spawn: its own, or one
 * another named Agent outside a graph started. The stop
 * itself is the app's (it holds the Session, the Turn fences and the runtime to abort); this file is the tool.
 */

export type AgentStopToolInput = { agent_spawn_id: string };

export type AgentStopOutcome =
	| {
			status: "stopped" | "already_terminal";
			agent_spawn_id: string;
			child_turn_id: string;
			child_actor_id: string;
			child_status: string;
			note?: string;
			/** Background commands of the round the host still holds after this stop (it could not confirm them ended): not a clean stop. */
			unsettled_process_refs?: string[];
			/** Part of `unsettled_process_refs`: the host stopped them, only the record of their end is not written. Not held; stopping again writes only the record. */
			record_pending_process_refs?: string[];
			/** Commands an earlier stop left held, that this call stopped now (an already ended round whose cleanup was retried). */
			retried_process_refs?: string[];
			/** Commands the host had already stopped whose missing end record this call wrote (nothing was stopped again). */
			record_written_process_refs?: string[];
	  }
	| { status: "refused"; code: "agent_spawn_not_found" | "agent_stop_forbidden" | "agent_stop_requires_background"; message: string };

export type AgentStopToolCapabilities = {
	/** Every caller lists the same schema; only a named Agent outside any graph (Captain or a Teammate) may stop. */
	callerIsNamedAgent(context: ToolExecutionContext): boolean;
	stop(input: AgentStopToolInput, context: ToolExecutionContext): Promise<AgentStopOutcome> | AgentStopOutcome;
};

export const AGENT_STOP_TOOL_SPEC = {
	tool_id: AGENT_STOP_TOOL_ID,
	display_name: "Agent Stop",
	description: AGENT_STOP_TOOL_DESCRIPTION,
	input_schema: {
		type: "object",
		required: ["agent_spawn_id"],
		properties: {
			agent_spawn_id: { type: "string", description: "The spawn ID an agent.spawn call with mode background returned." },
		},
		additionalProperties: false,
	} as unknown as JsonValue,
	kind: "builtin" as const,
	mutating: true,
	spec_hash: "agentStop",
	source: { component: "tools", ref: "agent.stop" },
	annotations: { read_only: false, mutating: true },
};

export function createAgentStopToolHandlers(capabilities: AgentStopToolCapabilities): ToolHandler<AgentStopToolInput>[] {
	return [
		{
			spec: AGENT_STOP_TOOL_SPEC as ToolHandler<AgentStopToolInput>["spec"],
			validate(value) {
				const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : undefined;
				if (!record) throw invalid(`${AGENT_STOP_TOOL_ID} requires object input.`);
				const extra = Object.keys(record).filter((key) => key !== "agent_spawn_id");
				if (extra.length > 0) throw invalid(`${AGENT_STOP_TOOL_ID} accepts only agent_spawn_id; remove ${extra.join(", ")}.`);
				const id = record.agent_spawn_id;
				if (typeof id !== "string" || id.trim().length === 0) throw invalid(`${AGENT_STOP_TOOL_ID} requires the non-empty agent_spawn_id an agent.spawn call returned.`);
				return { agent_spawn_id: id.trim() };
			},
			async execute(input, context): Promise<ToolResult> {
				if (!capabilities.callerIsNamedAgent(context)) {
					const message = "agent.stop is available only to a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node). Here, an Agent you spawned in the foreground is waited for, not stopped.";
					return { ok: false, summary: message, error: { code: "agent_stop_named_agent_only", message, retryable: false } };
				}
				const outcome = await capabilities.stop(input, context);
				return agentStopResult(outcome);
			},
		},
	];
}

export function agentStopResult(outcome: AgentStopOutcome): ToolResult {
	if (outcome.status === "refused") return { ok: false, summary: outcome.message, error: { code: outcome.code, message: outcome.message, retryable: false } };
	const stopped = outcome.status === "stopped";
	const structured: JsonValue = {
		status: outcome.status,
		agent_spawn_id: outcome.agent_spawn_id,
		child_turn_id: outcome.child_turn_id,
		child_actor_id: outcome.child_actor_id,
		child_status: outcome.child_status,
		...(outcome.note ? { note: outcome.note } : {}),
		...(outcome.unsettled_process_refs?.length ? { unsettled_process_refs: outcome.unsettled_process_refs } : {}),
		...(outcome.retried_process_refs?.length ? { retried_process_refs: outcome.retried_process_refs } : {}),
		...(outcome.record_written_process_refs?.length ? { record_written_process_refs: outcome.record_written_process_refs } : {}),
		...(outcome.record_pending_process_refs?.length ? { record_pending_process_refs: outcome.record_pending_process_refs } : {}),
	};
	const retried = (outcome.retried_process_refs?.length ? ` Its background commands ${outcome.retried_process_refs.join(", ")} were still held after the earlier stop and have now been stopped.` : "")
		+ (outcome.record_written_process_refs?.length ? ` For its background commands ${outcome.record_written_process_refs.join(", ")} the host had already stopped them; this call only wrote the missing end record (nothing was stopped again).` : "");
	// The note classifies each command by reference: still held by the host (stopping again retries the stop) or stopped with its end record pending (stopping again only writes the record).
	const unsettled = outcome.unsettled_process_refs?.length
		? ` WARNING: ${outcome.note ?? `Could not confirm these background commands ended: ${outcome.unsettled_process_refs.join(", ")}.`} They count as busy work of their Teammate until settled. Call agent.stop with this spawn id again, or have the user stop them or confirm they ended on the Processes page. Check them before reusing their ports or files.`
		: "";
	return {
		ok: true,
		summary: stopped ? `Stopped spawn ${outcome.agent_spawn_id}.` : `Spawn ${outcome.agent_spawn_id} had already ended (${outcome.child_status}).`,
		modelText: stopped
			? `Spawn ${outcome.agent_spawn_id} was stopped: its round and what it owns are fenced, and it will not report a work result. The notice that it was stopped goes to whoever started it (it names who stopped it), once, like any other spawn result (also when that is you). Other work of the same Agent is untouched.${unsettled}`
			: `Spawn ${outcome.agent_spawn_id} had already ended with status ${outcome.child_status}; ${outcome.retried_process_refs?.length || outcome.record_written_process_refs?.length || outcome.unsettled_process_refs?.length ? "its round was not stopped again" : "nothing was stopped"}. Its result goes to whoever started it, as the notice of that spawn.${retried}${unsettled}`,
		structured,
	};
}

function invalid(message: string) {
	return { code: "tool_input_invalid", message, retryable: false };
}
