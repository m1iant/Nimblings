import { displayRunStatus } from "../../core";

/**
 * The status shown for a status whose subject's start is not known here: a tool call, a spawned
 * Agent or a FlowRun reads as running, Captain waiting for its Agent stays waiting (see
 * `src/core/contracts/runDisplayStatus.ts`). Where the AppServer sends `display_status`, use that instead:
 * it also knows whether the work has started, so a NodeRun passing through `ready` between two
 * running steps stays running.
 */
export type RunStatusSubject = { isCaptain?: boolean };

/** A NodeRun (or Progress attempt) as people see it: started and unfinished is running. */
export function nodeRunDisplayStatus(run: { status: string; started_at?: string }): string {
	return displayRunStatus(run.status, { started: Boolean(run.started_at) });
}

const ACTIVE_FLOW_STATUSES = new Set(["queued", "running", "waiting_input", "waiting_interaction", "waiting_agent", "waiting_tool", "waiting_graph"]);

/**
 * Whether a FlowRun is still under way, so its running nodes keep the green pulse. Its own waits
 * summarise its nodes: `waiting_tool` / `waiting_agent` while a node waits on a tool or its spawned Agent, `waiting_input`
 * while one parallel branch waits for the user and another works on. Each node's own status picks
 * green or yellow; paused, recovery and terminal Flows show no pulse.
 */
export function flowRunShowsRunning(flowRunStatus: string | undefined): boolean {
	return flowRunStatus !== undefined && ACTIVE_FLOW_STATUSES.has(flowRunStatus);
}

/** A canvas node's runtime overlay as people see it. */
export function runtimeDisplayStatus(runtime: { status?: string; started?: boolean; needs_user_input?: boolean } | undefined): string | undefined {
	return runtime?.status === undefined ? undefined
		: displayRunStatus(runtime.status, { started: runtime.started === true, needsUser: runtime.needs_user_input === true });
}

/** A Turn as people see it; only Captain keeps waiting for its spawned Agent. */
export function turnDisplayStatus(turn: { status: string; started_at?: string; actor: { kind: string; actor_kind?: string } }): string {
	return displayRunStatus(turn.status, { started: Boolean(turn.started_at), isCaptain: turn.actor.kind === "actor" && turn.actor.actor_kind === "captain" });
}
