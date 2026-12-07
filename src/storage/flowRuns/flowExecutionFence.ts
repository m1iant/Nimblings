import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { readSessionExecutionStateSync } from "../sessions/sessionExecutionControl";

export type FlowRunExecutionFence =
	| { kind: "session_paused"; controlSequence: number }
	| { kind: "open" }
	| { kind: "pause_pending"; pauseEventId: string }
	| { kind: "paused"; pauseEventId?: string }
	| {
			kind: "terminal";
			status: "succeeded" | "failed" | "cancelled" | "interrupted";
	  }
	| { kind: "missing" };

export type FlowRunExecutionStartTransactionResult<T> =
	| { kind: "started"; value: T }
	| { kind: "fenced"; fence: Exclude<FlowRunExecutionFence, { kind: "open" }> };

/**
 * Reads the one durable Flow execution-start authority. Callers that mutate a
 * start row/event must use this inside the same immediate transaction as the
 * mutation; an outer scheduler/checkpoint read is only an optimization.
 */
export function readFlowRunExecutionFenceSync(
	tx: StorageReader,
	flowRunId: string,
): FlowRunExecutionFence {
	const flowRun = tx.sqlite
		.prepare("SELECT status FROM flow_runs WHERE flow_run_id = ?")
		.get(flowRunId) as { status: string } | undefined;
	if (!flowRun) return { kind: "missing" };
	if (isTerminalStatus(flowRun.status)) {
		return { kind: "terminal", status: flowRun.status };
	}

	const latestPause = tx.sqlite
		.prepare(`
			SELECT event_seq FROM events
			WHERE event_type='flow_run.pausing'
			  AND subject_kind='flow_run' AND subject_id=?
			ORDER BY event_seq DESC LIMIT 1
		`)
		.get(flowRunId) as { event_seq: number } | undefined;
	const pauseEventId = latestPause ? String(latestPause.event_seq) : undefined;
	if (flowRun.status === "paused") {
		return pauseEventId ? { kind: "paused", pauseEventId } : { kind: "paused" };
	}
	if (flowRun.status === "pausing") {
		return {
			kind: "pause_pending",
			pauseEventId: pauseEventId ?? `flow-pause:${flowRunId}`,
		};
	}
	return ["running", "waiting_input", "waiting_agent", "waiting_tool"].includes(
		flowRun.status,
	)
		? { kind: "open" }
		: { kind: "missing" };
}

/**
 * Linearizes a Flow-scoped durable start against Pause/Continue/Stop. The
 * callback is never invoked when a fence has already won.
 */
export function runFlowRunExecutionStartTransaction<T>(
	db: SessionDbHandle,
	flowRunId: string,
	start: (tx: StorageTransaction) => T,
): FlowRunExecutionStartTransactionResult<T> {
	if (!db.transactionImmediate) {
		throw new Error(
			"Session DB does not support immediate Flow execution-start arbitration.",
		);
	}
	return db.transactionImmediate((tx) => {
		const session = readSessionExecutionStateSync(tx);
		if (session.status !== "running") return {
			kind: "fenced" as const,
			fence: { kind: "session_paused" as const, controlSequence: session.control_sequence },
		};
		const fence = readFlowRunExecutionFenceSync(tx, flowRunId);
		return fence.kind === "open"
			? { kind: "started" as const, value: start(tx) }
			: { kind: "fenced" as const, fence };
	});
}

function isTerminalStatus(
	status: string,
): status is "succeeded" | "failed" | "cancelled" | "interrupted" {
	return (
		status === "succeeded" ||
		status === "failed" ||
		status === "cancelled" ||
		status === "interrupted"
	);
}
