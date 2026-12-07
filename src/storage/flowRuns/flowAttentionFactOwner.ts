import { readCountingFlowRunTerminalDeliveriesSync } from "../notices/captainFlowTerminalNoticeFactOwner";
import { materializeToolResult } from "../operations/toolResultCodec";
import { readNormalizedToolResultItemSync } from "../operations/toolResultItemReader";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { parseJsonValue } from "../utils";

/**
 * Facts about the events recorded in the middle of a FlowRun, and about what Captain was told of a FlowRun. Nothing writes the slow-check event or pushes these events to Captain; what stays is the reading of what is recorded, for the terminal result of a graph.run, for the page and for introspection. Every event is an existing event of
 * the FlowRun, ordered by event_seq:
 *
 * - a NodeRun failed (`node_run.terminal` with status failed), also when other branches keep running;
 * - an AINode asked the user: a questionnaire (`input_request.created`) or a reply in plain text that
 *   left the node waiting for the user (the node Turn's `turn.terminal`).
 *
 * Received means at or below the cursor that Captain's own results carry: a graph.run result records `after_event_seq`. These
 * facts were written once and never change, so the cursor needs no table of its own.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

const TERMINAL_TURN = "('completed','failed','cancelled','interrupted')";

export type FlowRunAttentionFact = {
	event_seq: number;
	kind: "node_failed" | "user_question";
	node_run_id: string;
	graph_node_id: string;
	/** user_question: a questionnaire, or a plain-text reply that waits for the user. */
	question_style?: "questionnaire" | "text";
	input_request_id?: string;
	/** user_question: the asking Turn and its Conversation. */
	turn_id?: string;
	conversation_id?: string;
	/** node_failed: the NodeRun's recorded error. */
	error_json?: string | null;
};

/**
 * The attention events of one FlowRun with after < event_seq <= through, oldest first. Questions are
 * listed whether or not they are still open.
 */
export function readFlowRunAttentionFactsSync(
	source: Source,
	flowRunId: string,
	range: { after: number; through?: number },
): FlowRunAttentionFact[] {
	const after = Math.max(0, Math.trunc(range.after));
	const through = range.through ?? Number.MAX_SAFE_INTEGER;
	const facts: FlowRunAttentionFact[] = [];
	for (const row of source.sqlite.prepare(`
		SELECT event.event_seq, node.node_run_id, node.graph_node_id, node.error_json
		FROM node_runs node
		JOIN events event ON event.subject_kind='node_run' AND event.subject_id=node.node_run_id
		  AND event.event_type='node_run.terminal' AND json_extract(event.payload_json,'$.status')='failed'
		WHERE node.flow_run_id=? AND event.event_seq>? AND event.event_seq<=?
	`).all(flowRunId, after, through) as Array<{ event_seq: number; node_run_id: string; graph_node_id: string; error_json: string | null }>) {
		facts.push({ kind: "node_failed", ...row });
	}
	for (const row of source.sqlite.prepare(`
		SELECT event.event_seq, request.input_request_id,
		       node.node_run_id, node.graph_node_id,
		       turn.turn_id, turn.conversation_id
		FROM node_runs node
		JOIN turns turn ON turn.node_run_id=node.node_run_id
		JOIN model_calls call ON call.turn_id=turn.turn_id
		JOIN tool_invocations tool ON tool.source_model_call_id=call.model_call_id
		JOIN input_requests request ON request.input_request_id=tool.tool_invocation_id
		JOIN events event ON event.subject_kind='input_request' AND event.subject_id=request.input_request_id
		  AND event.event_type='input_request.created'
		WHERE node.flow_run_id=? AND event.event_seq>? AND event.event_seq<=?
	`).all(flowRunId, after, through) as Array<{
		event_seq: number; input_request_id: string; node_run_id: string;
		graph_node_id: string; turn_id: string; conversation_id: string;
	}>) {
		facts.push({
			kind: "user_question", question_style: "questionnaire", event_seq: row.event_seq,
			node_run_id: row.node_run_id, graph_node_id: row.graph_node_id, input_request_id: row.input_request_id,
			turn_id: row.turn_id, conversation_id: row.conversation_id,
		});
	}
	// A node Turn that ended without completing or failing its node ended in plain text: it waits for the user.
	for (const row of source.sqlite.prepare(`
		SELECT event.event_seq, turn.turn_id, turn.conversation_id, node.node_run_id, node.graph_node_id
		FROM node_runs node
		JOIN turns turn ON turn.node_run_id=node.node_run_id AND turn.status='completed'
		JOIN events event ON event.subject_kind='turn' AND event.subject_id=turn.turn_id
		  AND event.event_type='turn.terminal'
		WHERE node.flow_run_id=? AND event.event_seq>? AND event.event_seq<=?
		  AND NOT EXISTS (
		    SELECT 1 FROM tool_invocations tool
		    JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		    JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		    WHERE call.turn_id=turn.turn_id AND tool.tool_id IN ('tool:ai_node.complete','tool:ai_node.fail')
		      AND operation.operation_status='finished' AND operation.outcome='success'
		      AND call.call_ordinal=(SELECT MAX(last_call.call_ordinal) FROM model_calls last_call WHERE last_call.turn_id=turn.turn_id)
		  )
	`).all(flowRunId, after, through) as Array<{ event_seq: number; turn_id: string; conversation_id: string; node_run_id: string; graph_node_id: string }>) {
		facts.push({
			kind: "user_question", question_style: "text", event_seq: row.event_seq,
			node_run_id: row.node_run_id, graph_node_id: row.graph_node_id,
			turn_id: row.turn_id, conversation_id: row.conversation_id,
		});
	}
	return facts.sort((left, right) => left.event_seq - right.event_seq);
}

/** One Captain graph.run call that waited on, or reported on, a FlowRun. */
type CaptainFlowRunConsumer = {
	operation_status: string;
	turn_status: string;
	after_event_seq?: number;
};

type CaptainFlowRunWatch = {
	flow_run_id: string;
	/** A Captain graph.run on this FlowRun is waiting right now. */
	live: boolean;
	/**
	 * Captain received the end of this FlowRun: a tool result (a delivery of channel tool_result) or any other delivery that counts.
	 */
	terminal_reported_by?: "tool" | "notice";
	/** Every attention event at or below this has reached Captain (by a graph.run result). */
	cursor: number;
	/** Every cursor Captain received for this FlowRun, ascending. */
	cursors: number[];
};

export function readCaptainFlowRunWatchSync(source: Source, flowRunId: string): CaptainFlowRunWatch {
	const consumers = readCaptainFlowRunConsumers(source, flowRunId);
	let cursor = 0;
	let terminal: CaptainFlowRunWatch["terminal_reported_by"];
	let live = false;
	const cursors = new Set<number>();
	for (const consumer of consumers) {
		if (consumer.after_event_seq !== undefined) cursors.add(consumer.after_event_seq);
		if (["starting", "running"].includes(consumer.operation_status) && !TERMINAL_TURN.includes(`'${consumer.turn_status}'`)) live = true;
		if (consumer.after_event_seq !== undefined) cursor = Math.max(cursor, consumer.after_event_seq);
	}
	// A delivery Captain never read (its Turn ended before any answer) is not news Captain has.
	const deliveries = readCountingFlowRunTerminalDeliveriesSync(source, flowRunId);
	// A result Captain received is the news itself and comes first, as it did when it was read from the result.
	if (deliveries.some((delivery) => delivery.channel === "tool_result")) terminal = "tool";
	// Any other delivery (an in-turn item, a notice Turn) also means Captain was told.
	if (!terminal && deliveries.length > 0) terminal = "notice";
	return {
		flow_run_id: flowRunId,
		live,
		...(terminal ? { terminal_reported_by: terminal } : {}),
		cursor,
		cursors: [...cursors].sort((left, right) => left - right),
	};
}

function readCaptainFlowRunConsumers(source: Source, flowRunId: string): CaptainFlowRunConsumer[] {
	const rows = source.sqlite.prepare(`
		SELECT operation.operation_status, turn.status AS turn_status, tool.result_item_id, result.json_body AS result_body
		FROM tool_invocations tool
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=call.turn_id
		JOIN actors actor ON actor.actor_id=turn.actor_id AND actor.actor_kind='captain'
		JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
		LEFT JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE tool.tool_id='tool:graph.run' AND EXISTS (
		    SELECT 1 FROM commands command WHERE command.command_type='graph.run' AND command.applied_flow_run_id=?
		      AND command.client_command_id='captain_run_' || turn.turn_id || '_' || call.model_call_id || '_' || json_extract(source.json_body,'$.model_tool_call_id'))
		ORDER BY operation.created_at, tool.rowid
	`).all(flowRunId) as Array<{
		operation_status: string; turn_status: string; result_item_id: string | null; result_body: string | null;
	}>;
	return rows.map((row) => {
		const structured = row.result_item_id ? readResult(source, row.result_item_id, row.result_body).structured : undefined;
		const after = structured?.flow_run_id === flowRunId && typeof structured.after_event_seq === "number" ? structured.after_event_seq : undefined;
		return { operation_status: row.operation_status, turn_status: row.turn_status, ...(after !== undefined ? { after_event_seq: after } : {}) };
	});
}

function readResult(source: Source, itemId: string, body: string | null): { structured?: Record<string, unknown>; error_code?: string } {
	let structured: unknown;
	let errorCode: unknown;
	if (body) {
		const envelope = parseJsonValue(body) as { payload?: { structured?: unknown }; error?: { code?: unknown } | null } | undefined;
		structured = envelope?.payload?.structured;
		errorCode = envelope?.error?.code;
	} else {
		try {
			const result = materializeToolResult(source as StorageTransaction, readNormalizedToolResultItemSync(source as StorageTransaction, itemId));
			structured = result.structured;
			errorCode = result.error?.code;
		} catch { return {}; }
	}
	return {
		...(structured && typeof structured === "object" && !Array.isArray(structured) ? { structured: structured as Record<string, unknown> } : {}),
		...(typeof errorCode === "string" ? { error_code: errorCode } : {}),
	};
}
