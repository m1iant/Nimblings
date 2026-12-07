import { conversationInterruptCleanupSchema, type ConversationInterruptCleanup } from "../../core";
import { recomposeExecutionDependenciesInTx } from "../sessions/executionDependencyFactOwner";
import { parseEventDraft } from "../eventWriter";
import { stopExactTurnInTx } from "../sessions/executionScopeStop";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";
import { readShellProcessEndConfirmationSync } from "../operations/shellProcessEndConfirmation";

export type NodeConversationInterrupt = ConversationInterruptCleanup & { command_id: string; client_command_id: string; observation_event_seq: number };

/** Called inside the command transaction, before any owner receives cancellation. */
export function interruptNodeConversationInTx(tx: StorageTransaction, commandId: string, turnId: string, at: string) {
	const row = tx.sqlite.prepare(`SELECT t.conversation_id,t.node_run_id,n.flow_run_id,n.attempt
		FROM turns t JOIN node_runs n ON n.node_run_id=t.node_run_id WHERE t.turn_id=?`).get(turnId) as
		{ conversation_id: string; node_run_id: string; flow_run_id: string; attempt: number };
	const stopped = stopExactTurnInTx(tx, turnId, "interrupted", at, "this_turn_only", undefined, { kind: "user" });
	const fence = tx.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events WHERE event_type='turn.terminal' AND subject_kind='turn' AND subject_id=?").get(turnId) as { seq: number };
	const observation: ConversationInterruptCleanup = {
		state: "pending", ...row, old_turn_id: turnId, fence_event_seq: fence.seq,
		turn_ids: stopped.ended_turn_ids, operations: stopped.operations, resolved_operation_ids: [], error_codes: [],
	};
	appendObservation(tx, commandId, observation, at);
	// A provider that ignores cancellation cannot hold admission hostage. Its durable fence suffices;
	// commands, child tasks and real tool cleanups require their actual owners below.
	if (observation.turn_ids.length === 1 && observation.operations.every(op => op.operation_kind === "model"))
		appendObservation(tx, commandId, { ...observation, state: "prepared" }, at);
	return stopped;
}

/** Exact user command + terminal reason. This is also the executor's fence, independent of cleanup progress. */
export function readNodeConversationInterruptSync(db: StorageReader, turnId: string): NodeConversationInterrupt | undefined {
	const command = db.sqlite.prepare(`SELECT c.command_id FROM commands c JOIN turns t ON t.turn_id=c.target_turn_id
		JOIN node_runs n ON n.node_run_id=t.node_run_id
		JOIN events terminal ON terminal.subject_kind='turn' AND terminal.subject_id=t.turn_id AND terminal.event_type='turn.terminal'
		WHERE t.turn_id=? AND t.status='interrupted' AND c.target_conversation_id=t.conversation_id
		 AND c.command_type='conversation.interrupt' AND c.status='applied'
		 AND json_extract(terminal.payload_json,'$.status')='interrupted'
		 AND json_extract(terminal.payload_json,'$.stopped_by.kind')='user'
		ORDER BY terminal.event_seq DESC LIMIT 1`).get(turnId) as { command_id: string } | undefined;
	if (!command) return undefined;
	return readNodeInterruptCleanupByCommandSync(db, command.command_id);
}

export function readNodeInterruptCleanupByCommandSync(db: StorageReader, commandId: string): NodeConversationInterrupt | undefined {
	const event = db.sqlite.prepare(`SELECT event_seq,payload_json FROM events
		WHERE event_type='conversation.interrupt_cleanup_observed' AND subject_kind='command' AND subject_id=?
		ORDER BY event_seq DESC LIMIT 1`).get(commandId) as { event_seq: number; payload_json: string } | undefined;
	if (!event) return undefined;
	const observation = conversationInterruptCleanupSchema.parse(JSON.parse(event.payload_json));
	const exact = db.sqlite.prepare(`SELECT c.client_command_id FROM turns t JOIN node_runs n ON n.node_run_id=t.node_run_id
		JOIN commands c ON c.target_turn_id=t.turn_id
		JOIN events e ON e.event_seq=? AND e.subject_kind='turn' AND e.subject_id=t.turn_id AND e.event_type='turn.terminal'
		WHERE c.command_id=? AND c.command_type='conversation.interrupt' AND c.status='applied'
		 AND c.target_conversation_id=? AND t.conversation_id=? AND t.turn_id=? AND t.status='interrupted'
		 AND n.node_run_id=? AND n.flow_run_id=? AND n.attempt=?
		 AND json_extract(e.payload_json,'$.status')='interrupted' AND json_extract(e.payload_json,'$.stopped_by.kind')='user'`)
		.get(observation.fence_event_seq, commandId, observation.conversation_id, observation.conversation_id,
			observation.old_turn_id, observation.node_run_id, observation.flow_run_id, observation.attempt) as { client_command_id: string } | undefined;
	return exact ? { ...observation, command_id: commandId, client_command_id: exact.client_command_id, observation_event_seq: event.event_seq } : undefined;
}

/** Latest Turn of each open attempt; both pending and prepared keep the Teammate in this room. */
export function readOpenNodeConversationInterruptsSync(db: StorageReader, filter: { conversationId?: string; flowRunId?: string; includePausedPrepared?: boolean } = {}) {
	const rows = db.sqlite.prepare(`SELECT t.turn_id,n.graph_node_id,t.turn_ordinal,f.status AS flow_status FROM turns t
		JOIN node_runs n ON n.node_run_id=t.node_run_id JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
		WHERE t.status='interrupted' AND n.status IN ('running','waiting_input','waiting_agent','waiting_tool','paused')
		 AND f.status IN ('running','waiting_input','waiting_agent','waiting_tool','pausing','paused')
		 AND (? IS NULL OR t.conversation_id=?) AND (? IS NULL OR n.flow_run_id=?)
		 AND t.turn_ordinal=(SELECT MAX(last.turn_ordinal) FROM turns last WHERE last.node_run_id=n.node_run_id)
		 AND NOT EXISTS(SELECT 1 FROM node_results r WHERE r.node_run_id=n.node_run_id)
		 AND NOT EXISTS(SELECT 1 FROM node_runs later WHERE later.flow_run_id=n.flow_run_id AND later.graph_node_id=n.graph_node_id AND later.attempt>n.attempt)
		ORDER BY t.turn_ordinal DESC`).all(filter.conversationId ?? null, filter.conversationId ?? null, filter.flowRunId ?? null, filter.flowRunId ?? null) as Array<{ turn_id: string; graph_node_id: string; turn_ordinal: number; flow_status: string }>;
	return rows.flatMap(row => {
		const fact = readNodeConversationInterruptSync(db, row.turn_id);
		return fact && (filter.includePausedPrepared || fact.state !== "prepared" || !["paused", "pausing"].includes(row.flow_status))
			? [{ ...fact, graph_node_id: row.graph_node_id, turn_ordinal: row.turn_ordinal }] : [];
	});
}

/** A new host has no owner receipt for unfinished cleanup. Keep the reason visible until the user's Continue. */
export function markReopenedNodeInterruptsInTx(tx: StorageTransaction, at: string): void {
	for (const fact of readOpenNodeConversationInterruptsSync(tx, { includePausedPrepared: true })) {
		if (fact.state === "prepared") continue;
		appendObservation(tx, fact.command_id, { ...payloadOf(fact), state: "blocked", error_codes: ["interrupt_host_restarted"] }, at);
	}
}

/** Called only in the explicit flow.continue transaction, never by recovery or an Interrupt retry. */
export function confirmReopenedNodeInterruptsInTx(tx: StorageTransaction, flowRunId: string, at: string): void {
	for (const fact of readOpenNodeConversationInterruptsSync(tx, { flowRunId: flowRunId })) {
		if (!fact.error_codes.includes("interrupt_host_restarted")) continue;
		appendObservation(tx, fact.command_id, { ...payloadOf(fact), state: "prepared", error_codes: [],
			resolved_operation_ids: fact.operations.map(op => op.operation_id), confirmation: "user_continue_after_restart" }, at);
	}
}

/** Only the captured owner may publish an observation; stale retries never overwrite later progress. */
export function observeNodeInterruptCleanup(db: SessionDbHandle, expected: NodeConversationInterrupt,
	update: Pick<ConversationInterruptCleanup, "state" | "resolved_operation_ids" | "error_codes">, at: string): void {
	if (!db.transactionImmediate) throw new Error("Node Interrupt requires BEGIN IMMEDIATE");
	db.transactionImmediate(tx => {
		const current = readNodeInterruptCleanupByCommandSync(tx, expected.command_id);
		if (!current || current.state === "prepared" || current.observation_event_seq !== expected.observation_event_seq) return;
		appendObservation(tx, current.command_id, { ...payloadOf(current), ...update }, at);
		recomposeExecutionDependenciesInTx(tx, { node_run_id: current.node_run_id }, at);
	});
}
function payloadOf(fact: NodeConversationInterrupt): ConversationInterruptCleanup {
	const { command_id: ignoredCommand, client_command_id: ignoredClient, observation_event_seq: ignoredEvent,
		graph_node_id: ignoredGraphNode, turn_ordinal: ignoredOrdinal, ...payload } = fact as NodeConversationInterrupt & { graph_node_id?: string; turn_ordinal?: number };
	return payload;
}
function appendObservation(tx: StorageTransaction, commandId: string, payload: ConversationInterruptCleanup, at: string) {
	const event = parseEventDraft({ event_type: "conversation.interrupt_cleanup_observed", subject_kind: "command",
		subject_id: commandId, occurred_at: at, caused_by_event_seq: payload.fence_event_seq, payload });
	tx.sqlite.prepare("INSERT INTO events(event_type,occurred_at,subject_kind,subject_id,caused_by_event_seq,payload_json) VALUES(?,?,?,?,?,?)")
		.run(event.event_type, event.occurred_at, event.subject_kind, event.subject_id, event.caused_by_event_seq, stableJson(event.payload));
}

/** Separate from turnKeepsHistorySql: that function is part of the immutable schema hash.
 * Keep only an unanswered node's original input/frame, for later replies in that same attempt.
 */
export function nodeInterruptedTaskFrameSql(turn: string, current: string) {
	return `(${turn}.node_run_id IS NOT NULL AND ${turn}.node_run_id=${current}.node_run_id
	 AND ${turn}.turn_ordinal<${current}.turn_ordinal AND ${turn}.status='interrupted'
	 AND EXISTS(SELECT 1 FROM commands interrupt JOIN events terminal ON terminal.subject_kind='turn'
	  AND terminal.subject_id=${turn}.turn_id AND terminal.event_type='turn.terminal'
	  WHERE interrupt.command_type='conversation.interrupt' AND interrupt.status='applied'
	   AND interrupt.target_turn_id=${turn}.turn_id AND interrupt.target_conversation_id=${turn}.conversation_id
	   AND json_extract(terminal.payload_json,'$.status')='interrupted' AND json_extract(terminal.payload_json,'$.stopped_by.kind')='user'))`;
}

/** The first actual user reply after the fence; subsequent requests/checkpoints of that Turn keep the report. */
export function readNodeInterruptOpeningSync(db: StorageReader, turnId: string) {
	const current = db.sqlite.prepare("SELECT node_run_id,turn_ordinal,input_item_id FROM turns WHERE turn_id=?").get(turnId) as
		{ node_run_id: string | null; turn_ordinal: number; input_item_id: string } | undefined;
	if (!current?.node_run_id) return undefined;
	const source = db.sqlite.prepare(`SELECT earlier.turn_id FROM turns earlier WHERE earlier.node_run_id=? AND earlier.turn_ordinal<?
		ORDER BY earlier.turn_ordinal DESC LIMIT 1`).get(current.node_run_id, current.turn_ordinal) as { turn_id: string } | undefined;
	const fact = source && readNodeConversationInterruptSync(db, source.turn_id);
	if (!fact || fact.state !== "prepared") return undefined;
	const reply = db.sqlite.prepare(`SELECT 1 FROM commands c WHERE c.command_type='ainode.send_message' AND c.status='applied'
		AND c.applied_turn_id=? AND c.input_item_id=?`).get(turnId, current.input_item_id);
	if (!reply) return undefined;
	const tools = db.sqlite.prepare(`SELECT tool_id FROM tool_invocations WHERE tool_invocation_id IN (SELECT value FROM json_each(?))`)
		.all(JSON.stringify(fact.operations.filter(op => op.operation_kind === "tool").map(op => op.operation_id))) as { tool_id: string }[];
	return { fact, confirmation: fact.confirmation, userConfirmedCommand: fact.operations.some(op => op.operation_kind === "shell"
		&& readShellProcessEndConfirmationSync(db, op.operation_id)?.reason === "user_confirmed_ended"),
		commands: tools.some(tool => tool.tool_id === "tool:shell.exec") || fact.operations.some(op => op.operation_kind === "shell"),
		subAgents: fact.turn_ids.length > 1 };
}
