import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { readOpenNodeConversationInterruptsSync, type NodeConversationInterrupt } from "../flowRuns/nodeConversationInterrupt";

/**
 * Where a Conversation's owner is right now. A Teammate (or an AINode's own
 * agent) is "in the room" of a node while that node's Turn works, waits on a
 * questionnaire, or has ended its reply in plain text and waits for the user.
 * Messages to the Conversation go wherever the room says, whichever page sent them.
 */
type RoomPlace = {
	conversation_id: string;
	flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
	turn_id: string;
};

export type ConversationRoom =
	| { kind: "none" }
	| (RoomPlace & { kind: "working" })
	/** Waiting on its own questionnaire (`tool:user.input_request`). */
	| (RoomPlace & { kind: "questionnaire"; input_request_id: string })
	/** Ended its reply in plain text; the node waits for the user's answer. */
	| (RoomPlace & { kind: "waiting_reply"; waiting_reason?: "user_interrupt" })
	| (RoomPlace & { kind: "interrupting"; interrupt_cleanup: NodeConversationInterrupt });

export type BlockedConversationRoom = Extract<
	ConversationRoom,
	{ kind: "questionnaire" | "waiting_reply" | "interrupting" }
>;

type RoomTurnRow = {
	turn_id: string;
	status: string;
	node_run_id: string;
	graph_node_id: string;
	flow_run_id: string;
};

/** A Flow that is ending or explicitly paused holds no rooms; node Interrupt retains its room. */
const LIVE_FLOW_STATUSES = "('running','waiting_input','waiting_agent','waiting_tool')";
/** A node waiting on its own questionnaire, Agent or Tool reads as waiting, not running. */
const LIVE_NODE_STATUSES = "('running','waiting_input','waiting_agent','waiting_tool')";

/**
 * `latest` is a node's newest Turn (joined with its `node` and `flow`): it ended
 * in plain text, so the running node has no result and waits for the user's reply.
 */
export function waitingReplyNodeTurnSql(flowRunStatuses: string, nodeStatuses: readonly ("running" | "paused")[]): string {
	const nodeStatusSql = nodeStatuses.length === 1 ? `node.status='${nodeStatuses[0]}'`
		: `node.status IN (${nodeStatuses.map(status => `'${status}'`).join(",")})`;
	return `
	latest.turn_ordinal=(
	  SELECT MAX(candidate.turn_ordinal) FROM turns candidate
	  WHERE candidate.node_run_id=latest.node_run_id
	)
	AND latest.status='completed' AND ${nodeStatusSql}
	AND flow.status IN ${flowRunStatuses}
	AND NOT EXISTS (SELECT 1 FROM node_results existing_result WHERE existing_result.node_run_id=node.node_run_id)
	-- A completion whose result is still being published is not a wait.
	AND NOT EXISTS (
	  SELECT 1 FROM tool_invocations tool
	  JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	  JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
	  WHERE call.turn_id=latest.turn_id AND tool.tool_id='tool:ai_node.complete'
	    AND operation.operation_status='finished' AND operation.outcome='success'
	    AND call.call_ordinal=(SELECT MAX(last_call.call_ordinal) FROM model_calls last_call WHERE last_call.turn_id=latest.turn_id)
	)`;
}
const WAITING_REPLY_NODE_TURN = waitingReplyNodeTurnSql(LIVE_FLOW_STATUSES, ["running"]);

/**
 * The nodes of one FlowRun that wait for the user's reply. Each still holds its
 * Teammate: the scheduler starts no other node of that Teammate meanwhile.
 */
export function readWaitingReplyNodeRunsSync(
	db: StorageReader,
	flowRunId: string,
): Array<{ node_run_id: string; graph_node_id: string; turn_ordinal: number }> {
	return (db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, latest.turn_ordinal
			FROM turns latest
			JOIN node_runs node ON node.node_run_id=latest.node_run_id
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE node.flow_run_id=? AND ${WAITING_REPLY_NODE_TURN}
		`)
		.all(flowRunId) as Array<{ node_run_id: string; graph_node_id: string; turn_ordinal: number }>).concat(
			readOpenNodeConversationInterruptsSync(db, { flowRunId: flowRunId }).filter(fact => fact.state === "prepared")
				.map(fact => ({ node_run_id: fact.node_run_id, graph_node_id: fact.graph_node_id, turn_ordinal: fact.turn_ordinal })),
		);
}

export function readConversationRoomSync(
	db: StorageReader,
	conversationId: string,
): ConversationRoom {
	const active = db.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.status, node.node_run_id, node.graph_node_id, node.flow_run_id
			FROM turns turn_row
			JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE turn_row.conversation_id=?
			  AND turn_row.status IN ('running','waiting_input','waiting_agent','waiting_tool')
			  AND node.status IN ${LIVE_NODE_STATUSES} AND flow.status IN ${LIVE_FLOW_STATUSES}
			ORDER BY turn_row.turn_ordinal DESC LIMIT 1
		`)
		.get(conversationId) as RoomTurnRow | null | undefined;
	if (active) {
		const room = {
			conversation_id: conversationId,
			flow_run_id: active.flow_run_id,
			node_run_id: active.node_run_id,
			graph_node_id: active.graph_node_id,
			turn_id: active.turn_id,
		};
		if (active.status === "waiting_input") {
			const pending = db.sqlite
				.prepare(`
					SELECT request.input_request_id FROM input_requests request
					JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
					JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
					WHERE call.turn_id=? AND request.status='pending'
					ORDER BY request.input_request_id LIMIT 1
				`)
				.get(active.turn_id) as { input_request_id: string } | null | undefined;
			if (pending)
				return { kind: "questionnaire", ...room, input_request_id: pending.input_request_id };
		}
		return { kind: "working", ...room };
	}
	// A node Turn that ended in plain text left the node running without a
	// result: the node waits for the user. A later direct chat (allowed while
	// the node was paused) does not take the Teammate out of that room.
	const waiting = db.sqlite
		.prepare(`
			SELECT latest.turn_id, latest.status, node.node_run_id, node.graph_node_id, node.flow_run_id
			FROM turns latest
			JOIN node_runs node ON node.node_run_id=latest.node_run_id
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE latest.conversation_id=? AND ${WAITING_REPLY_NODE_TURN}
			ORDER BY latest.turn_ordinal DESC LIMIT 1
		`)
		.get(conversationId) as RoomTurnRow | null | undefined;
	if (waiting)
		return {
			kind: "waiting_reply",
			conversation_id: conversationId,
			flow_run_id: waiting.flow_run_id,
			node_run_id: waiting.node_run_id,
			graph_node_id: waiting.graph_node_id,
			turn_id: waiting.turn_id,
		};
	const interrupted = readOpenNodeConversationInterruptsSync(db, { conversationId })[0];
	if (interrupted) {
		const place = { conversation_id: conversationId, flow_run_id: interrupted.flow_run_id, node_run_id: interrupted.node_run_id,
			graph_node_id: interrupted.graph_node_id, turn_id: interrupted.old_turn_id };
		return interrupted.state === "prepared" ? { kind: "waiting_reply", waiting_reason: "user_interrupt", ...place }
			: { kind: "interrupting", interrupt_cleanup: interrupted, ...place };
	}
	return { kind: "none" };
}

/** The AINodes of one FlowRun that wait for the user, one per Conversation. */
export function readFlowRunBlockedRoomsSync(
	db: StorageReader,
	flowRunId: string,
): BlockedConversationRoom[] {
	const conversations = db.sqlite
		.prepare(`
			SELECT DISTINCT turn_row.conversation_id FROM turns turn_row
			JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			WHERE node.flow_run_id=? AND node.status IN ${LIVE_NODE_STATUSES}
			ORDER BY turn_row.conversation_id
		`)
		.all(flowRunId) as Array<{ conversation_id: string }>;
	const blocked: BlockedConversationRoom[] = [];
	for (const { conversation_id: conversationId } of conversations) {
		const room = readConversationRoomSync(db, conversationId);
		if (
			(room.kind === "questionnaire" || room.kind === "waiting_reply" || room.kind === "interrupting") &&
			room.flow_run_id === flowRunId
		)
			blocked.push(room);
	}
	return blocked;
}
