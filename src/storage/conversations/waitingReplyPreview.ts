import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { readWaitingReplyNodeRunsSync, waitingReplyNodeTurnSql } from "./conversationRoom";
import { readOpenNodeConversationInterruptsSync } from "../flowRuns/nodeConversationInterrupt";

/**
 * Page-only preview of replies still owed after Continue, including a paused Flow.
 * This does not acquire a Conversation room or make a node eligible for dispatch.
 * Running Flows use the ordinary reader unchanged; terminal Flows stay empty.
 */
export function readWaitingReplyNodeRunsIncludingPausedSync(
	db: StorageReader,
	flowRunId: string,
): Array<{ node_run_id: string; graph_node_id: string; turn_ordinal: number }> {
	const paused = db.sqlite.prepare(
		"SELECT 1 FROM flow_runs WHERE flow_run_id=? AND status IN ('paused','pausing')",
	).get(flowRunId);
	if (!paused) return readWaitingReplyNodeRunsSync(db, flowRunId);
	// A paused plain-text reply has the same completion/result facts as a live
	// waiting reply; only the Flow and node status checks admit the paused state.
	const replies = db.sqlite.prepare(`
		SELECT node.node_run_id, node.graph_node_id, latest.turn_ordinal
		FROM turns latest
		JOIN node_runs node ON node.node_run_id=latest.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		WHERE node.flow_run_id=? AND ${waitingReplyNodeTurnSql("('paused','pausing')", ["running", "paused"])}
	`).all(flowRunId) as Array<{ node_run_id: string; graph_node_id: string; turn_ordinal: number }>;
	return replies.concat(readOpenNodeConversationInterruptsSync(db, { flowRunId: flowRunId, includePausedPrepared: true })
		.map(fact => ({ node_run_id: fact.node_run_id, graph_node_id: fact.graph_node_id, turn_ordinal: fact.turn_ordinal })));
}
