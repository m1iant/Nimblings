import { readCallerFlowRunId } from "../../storage";
import { backgroundShellCallerDenialReason, backgroundSpawnCallerDenialReason } from "../../storage";
import type { SessionDbHandle } from "../../storage";
import type { ToolInvocationSurface } from "../../tools";

export type BackgroundDenial = { code: string; message: string };

type Reason = "graph_node" | "nimbling" | "ordinary_actor" | "flow_running" | "unavailable";

export const BACKGROUND_NOT_ALLOWED_IN_GRAPH = "background_not_allowed_in_graph";
export const BACKGROUND_NOT_ALLOWED_FOR_NIMBLING = "background_not_allowed_for_nimbling";
export const BACKGROUND_NOT_ALLOWED_FOR_ORDINARY_AGENT = "background_not_allowed_for_ordinary_agent";
export const BACKGROUND_NOT_ALLOWED_DURING_FLOW = "background_not_allowed_during_flow";
export const AGENT_SPAWN_NOTIFY_UNAVAILABLE = "agent_spawn_notify_unavailable";

/** What a refused caller is told, per reason; `what` names the refused option, `instead` the foreground form. */
function denial(reason: Reason, what: string, instead: string): BackgroundDenial {
	switch (reason) {
		case "graph_node":
			return {
				code: BACKGROUND_NOT_ALLOWED_IN_GRAPH,
				message: `${what} is not available inside a graph node: everything a node starts must finish before the node ends. ${instead} If something has to keep running after the node, leave it to Captain.`,
			};
		case "nimbling":
			return {
				code: BACKGROUND_NOT_ALLOWED_FOR_NIMBLING,
				message: `${what} is not available to a Nimbling: a Nimbling has no background tasks and works on its one task to the end. ${instead}`,
			};
		case "ordinary_actor":
			return {
				code: BACKGROUND_NOT_ALLOWED_FOR_ORDINARY_AGENT,
				message: `${what} is not available to an Agent that has no Teammate: nobody would be told when it ends, and this Agent cannot wait for it. ${instead}`,
			};
		case "flow_running":
			return {
				code: BACKGROUND_NOT_ALLOWED_DURING_FLOW,
				message: `${what} is not available while a Flow is running: a direct chat then works in the foreground only. ${instead} Captain can start long-running work, or you can start it after the Flow has ended.`,
			};
		case "unavailable":
			return {
				code: AGENT_SPAWN_NOTIFY_UNAVAILABLE,
				message: `${what} is available only to Captain and, outside a Flow, to a Teammate in its own chat. ${instead}`,
			};
	}
}

/**
 * The FlowRun whose node visit the Turn belongs to: the Turn itself or any Turn above it was started for a node. Undefined for a
 * chat outside any Flow (Captain, a Teammate's direct chat and what hangs below them).
 */
export function callerFlowRunIdOf(source: { sqlite: SessionDbHandle["sqlite"] }, turnId: string | undefined): string | undefined {
	return readCallerFlowRunId(source, turnId);
}

type Source = { sqlite: SessionDbHandle["sqlite"] };

/** The refusal for a background Shell command (mode "background"), or undefined when the caller may start one. */
export function backgroundShellDenial(
	db: Source,
	caller: { surface?: ToolInvocationSurface; turnId?: string; actorId?: string },
	what: "background_command" | "handback" = "background_command",
): BackgroundDenial | undefined {
	const reason = backgroundShellCallerDenialReason(db, caller);
	if (!reason) return undefined;
	// handback_seconds hands a foreground command back as a background one, so it is refused wherever a background command is.
	return what === "handback"
		? denial(reason, "handback_seconds (handing a running foreground command back as a background command)", "Run the command in the foreground without handback_seconds (give timeout_ms for a long one).")
		: denial(reason, 'A background command (mode "background")', 'Run the command in the foreground: omit mode, or use mode "foreground" (give timeout_ms for a long one).');
}

/** The refusal for agent.spawn with mode "background", or undefined when the caller may use it. */
export function backgroundSpawnDenial(
	db: Source,
	caller: { surface?: ToolInvocationSurface; turnId?: string; actorId?: string },
): BackgroundDenial | undefined {
	const reason = backgroundSpawnCallerDenialReason(db, caller);
	return reason
		? denial(reason, 'agent.spawn with mode "background"', 'Spawn with mode "foreground" (or omit it) and use its result; spawn independent tasks in the same response to run them at the same time.')
		: undefined;
}
