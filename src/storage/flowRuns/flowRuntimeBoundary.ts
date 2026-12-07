import type { SessionDbHandle, StorageReader } from "../types";

export type FlowRunRuntimeBoundary = {
	flowRunId: string;
	status: string;
	latestEventSeq: number;
};

/** Reads one FlowRun and only Events whose normalized subject is that FlowRun. */
export function readFlowRunRuntimeBoundary(
	db: StorageReader,
	flowRunId: string,
): FlowRunRuntimeBoundary | undefined {
	const row = db.sqlite
		.prepare(`
			SELECT flow.flow_run_id, flow.status,
			  COALESCE((
			    SELECT MAX(event.event_seq) FROM events event
			    WHERE event.subject_kind='flow_run'
			      AND event.subject_id=flow.flow_run_id
			  ), 0) AS latest_event_seq
			FROM flow_runs flow WHERE flow.flow_run_id=?
		`)
		.get(flowRunId) as
		| { flow_run_id: string; status: string; latest_event_seq: number }
		| undefined;
	if (!row) return undefined;
	return {
		flowRunId: row.flow_run_id,
		status: row.status,
		latestEventSeq: Number(row.latest_event_seq),
	};
}

export function readLatestFlowRunEventSeq(
	db: StorageReader,
	flowRunId: string,
): number | undefined {
	return readFlowRunRuntimeBoundary(db, flowRunId)?.latestEventSeq;
}
