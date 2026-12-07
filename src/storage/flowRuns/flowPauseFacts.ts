import type { StorageTransaction } from "../types";

export type FlowRunPauseReason = { reason: "user_pause" | "node_execution_limit" | "node_failure_limit" | "flow_execution_limit" }
	| { reason: "host_reopen"; epoch_id: string; retry_node_run_ids: string[] };

/** Only the currently effective pause is a capability fact. Historical pauses remain immutable events. */
export function readFlowRunPauseFactsSync(source: Pick<StorageTransaction, "sqlite">, flowRunId: string) {
	const row = source.sqlite.prepare(`SELECT e.event_seq,e.caused_by_event_seq,e.payload_json FROM events e JOIN flow_runs f ON f.flow_run_id=e.subject_id
	 WHERE f.flow_run_id=? AND f.status IN ('pausing','paused') AND e.event_type IN ('flow_run.pausing','flow_run.paused')
	 ORDER BY e.event_seq DESC LIMIT 1`).get(flowRunId) as { event_seq: number; caused_by_event_seq: number | null; payload_json: string } | undefined;
	if (!row) return undefined;
	const payload = JSON.parse(row.payload_json) as FlowRunPauseReason;
	return {
		...payload, pause_event_seq: row.event_seq, caused_by_event_seq: row.caused_by_event_seq,
		is_host_reopen: payload.reason === "host_reopen"
	};
}
