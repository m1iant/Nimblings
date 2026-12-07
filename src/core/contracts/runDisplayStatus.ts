/**
 * The status people see for a NodeRun, an attempt or a Turn.
 *
 * Work that has started and has not ended reads as running, whatever internal step it is in: after
 * each wait a NodeRun passes through `ready` for a few milliseconds before `running` again, and
 * waiting on a tool, a spawned Agent or a FlowRun is the work's own progress. Only two waits show:
 * waiting for the user (`waiting_input`, `waiting_interaction`, or an AINode waiting for a reply in
 * its room) and Captain waiting for an Agent it spawned. Work that has not started yet keeps
 * `ready` / `queued`, and paused, recovery and terminal states keep their own status. The internal
 * statuses stay for scheduling, wake-up and recovery.
 */
export type RunDisplaySubject = {
	/** It has entered running at least once (started_at is set). */
	started?: boolean;
	/** It waits for the user right now (questionnaire, input request or a room waiting for a reply). */
	needsUser?: boolean;
	/** The subject is the Captain agent. */
	isCaptain?: boolean;
};

const USER_WAITS = new Set(["waiting_input", "waiting_interaction"]);
const WORK_WAITS = new Set(["waiting_tool", "waiting_agent", "waiting_graph"]);
const NOT_STARTED = new Set(["pending", "ready", "queued", "starting"]);

export function displayRunStatus(status: string, subject: RunDisplaySubject = {}): string {
	if (USER_WAITS.has(status)) return status;
	const active = status === "running" || WORK_WAITS.has(status) || NOT_STARTED.has(status);
	if (!active) return status;
	if (subject.needsUser) return "waiting_input";
	if (subject.isCaptain && status === "waiting_agent") return status;
	if (NOT_STARTED.has(status) && !subject.started) return status;
	return "running";
}

export function isTerminalFlowRunStatus(status: string): status is 'succeeded' | 'failed' | 'cancelled' | 'interrupted' {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'interrupted'
}
