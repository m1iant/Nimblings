import { readNoticeSourceInterruptBlockSync } from "../conversations/conversationInterruptNoticePolicy";
import { readAgentSpawnNoticeReopenBlockSync, readConversationReopenBarrierSync, reopenedNoticeSourceInTurnSql } from "../conversations/conversationReopenPolicy";
import { agentSpawnNoticeCommandId, agentSpawnBackgroundSql } from "../../core";
import { TEAMMATE_NOTICE_TURN_LIMIT_CODE, submitNoticeInputOwned } from "../conversations/conversationNoticeInput";
import { spawnHeldSql, spawnQueueEligibleSql, spawnReportedSql } from "../notices/noticeHandoverRules";
import { noticeCallerSql } from "../notices/runtimeNoticeSources";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import { NOTICE_OWNER_SQL, type NoticeOwnerKind } from "../notices/noticeDeliveryOwedSql";
import {
	AGENT_SPAWN_DELIVERIES,
	nextNoticeDeliveryNoSync,
	noticeHasCountingDeliverySql,
	noticeOwedSql,
	noticeUnderDeliveryLimitSql,
} from "../notices/noticeDeliveryOwedSql";
import { stopExactTurnInTx } from "../sessions/executionScopeStop";
import { shellStopFenceSql } from "../operations/shellStopFence";
import type { TurnStoppedBy } from "../conversations/turnTerminalDiagnostics";
import type { SessionDbHandle, StorageTransaction } from "../types";
import { nowIso, parseJsonValue } from "../utils";

/**
 * Facts of agent.spawn calls in notify mode. The call itself ended at admission;
 * the child round runs on its own, and once it has ended its outcome reaches the
 * caller as a notice Item recorded in agent_spawn_deliveries. The result is owed until a delivery still counts (the Item that carried
 * it still reaches the model); one whose carrier never did is sent again, three deliveries at most (notice-delivery-owed-sql.ts).
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

const TERMINAL = "('completed','failed','cancelled','interrupted')";

/** One ended background round whose caller has not received it yet, with what its notice names. */
export type UndeliveredAgentSpawnNotice = {
	agent_spawn_id: string;
	model_tool_call_id: string | null;
	child_turn_id: string;
	child_status: "completed" | "failed" | "cancelled" | "interrupted";
	ended_at: string;
	child_actor_id: string;
	child_actor_kind: string;
	child_teammate_id: string | null;
	child_conversation_id: string;
	caller_turn_id: string;
	caller_turn_status: string;
	caller_conversation_id: string;
	caller_node_run_id: string | null;
	caller_actor_kind: string | null;
	caller_actor_id: string | null;
	/** The task text the spawn gave the child. */
	task_text: string | null;
};


const UNDELIVERED_SQL = `
	SELECT spawn.agent_spawn_id,
	       json_extract(call_item.json_body, '$.model_tool_call_id') AS model_tool_call_id,
	       child.turn_id AS child_turn_id, child.status AS child_status, child.terminal_at AS ended_at,
	       child_actor.actor_id AS child_actor_id, child_actor.actor_kind AS child_actor_kind,
	       child_actor.teammate_id AS child_teammate_id, child.conversation_id AS child_conversation_id,
	       caller.turn_id AS caller_turn_id, caller.status AS caller_turn_status,
	       caller.conversation_id AS caller_conversation_id, caller.node_run_id AS caller_node_run_id,
	       caller_actor.actor_kind AS caller_actor_kind, caller_actor.actor_id AS caller_actor_id,
	       json_extract(task.json_body, '$.text') AS task_text
	FROM agent_spawns spawn
	JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
	JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns caller ON caller.turn_id=call.turn_id
	JOIN conversations caller_conversation ON caller_conversation.conversation_id=caller.conversation_id
	LEFT JOIN actors caller_actor ON caller_actor.actor_id=caller_conversation.owner_actor_id
	JOIN turns child ON child.turn_id=spawn.child_turn_id
	JOIN actors child_actor ON child_actor.actor_id=child.actor_id
	LEFT JOIN conversation_items task ON task.item_id=child.input_item_id
	WHERE ${agentSpawnBackgroundSql("spawn")} AND child.status IN ${TERMINAL}
	  AND ${noticeOwedSql(AGENT_SPAWN_DELIVERIES, "spawn.agent_spawn_id")}
`;

/** Ended notify rounds of this Conversation, including old sources released by this real opening. */
export function readUndeliveredAgentSpawnNoticesForTurnSync(source: Source, turnId: string): UndeliveredAgentSpawnNotice[] {
	return readAgentSpawnInlineSources(source, turnId, "reopened");
}

/** Explicit inline writes retain their same-Conversation contract; the runtime scan only adds old sources at reopen. */
function readAgentSpawnInlineSources(source: Source, turnId: string, priorCaller: "reopened" | "same_conversation"): UndeliveredAgentSpawnNotice[] {
	const scope = priorCaller === "reopened" ? reopenedNoticeSourceInTurnSql("caller", "?", "EXISTS(SELECT 1 FROM events source_end WHERE source_end.subject_kind='turn' AND source_end.subject_id=child.turn_id AND source_end.event_type='turn.terminal' AND source_end.event_seq<applied.event_seq)",
		"EXISTS(SELECT 1 FROM events source_end WHERE source_end.subject_kind='turn' AND source_end.subject_id=child.turn_id AND source_end.event_type='turn.terminal' AND source_end.event_seq<handoff.after_event_seq)")
		: "caller.conversation_id=(SELECT conversation_id FROM turns WHERE turn_id=?)";
	const notices = source.sqlite.prepare(`${UNDELIVERED_SQL}
		AND NOT ${spawnHeldSql("caller", "child")}
		AND (caller.turn_id=? OR (caller.status IN ${TERMINAL}
		  AND ${scope} AND ${spawnReportedSql("caller", "child")}))
		ORDER BY child.terminal_at, spawn.agent_spawn_id
	`).all(turnId, turnId) as UndeliveredAgentSpawnNotice[];
	return notices.filter(notice => {
		if (notice.caller_turn_id === turnId) return true;
		// Ready moves each time a child resumes after a tool; its dispatch event never moves.
		const started = source.sqlite.prepare("SELECT event_seq FROM events WHERE operation_id=? AND event_type='operation.starting'")
			.get(notice.agent_spawn_id) as { event_seq: number };
		return !readNoticeSourceInterruptBlockSync(source, { kind: "spawn", source_id: notice.agent_spawn_id,
			conversation_id: notice.caller_conversation_id, established_event_seq: started.event_seq });
	});
}

/**
 * The Conversation of each ended, undelivered notify round that a Session-wide Stop or Kill holds back until its Conversation's next
 * real input (one entry per notice): what the page counts as "waiting for your next message".
 */
export function readHeldBackAgentSpawnNoticeConversationsSync(source: Source): string[] {
	return (source.sqlite.prepare(`${UNDELIVERED_SQL}
		AND ${noticeCallerSql("caller", "caller_actor")}
		AND ${spawnReportedSql("caller", "child")}
		AND ${spawnHeldSql("caller", "child")}
	`).all() as UndeliveredAgentSpawnNotice[]).map((notice) => notice.caller_conversation_id);
}

/**
 * Ended, undelivered notify rounds of ended Turns of the owner kind, each of which becomes a notice input of that owner's own
 * conversation: Captain's (a Captain Turn's round becomes a Captain notice Turn) or a named Teammate's outside any graph node (a Turn
 * still running reads its own notice before its next request, and an ended Turn of a Teammate whose notice came while another
 * Turn ran waits for the queue). A round stopped together with its failed, stopped or interrupted Turn has no result to report and
 * starts nothing.
 */
export function readUndeliveredAgentSpawnNoticesForQueueSync(source: Source, owner: NoticeOwnerKind): UndeliveredAgentSpawnNotice[] {
	return source.sqlite.prepare(`${UNDELIVERED_SQL}
		AND ${NOTICE_OWNER_SQL[owner]} AND ${spawnQueueEligibleSql("caller", "child")}
		ORDER BY child.terminal_at, spawn.agent_spawn_id
	`).all() as UndeliveredAgentSpawnNotice[];
}

/** The same queue admission facts, re-read under the batch's immediate transaction. */
export function readQueueEligibleAgentSpawnNoticeInTx(source: Source, agentSpawnId: string, conversationId: string): UndeliveredAgentSpawnNotice | undefined {
	return source.sqlite.prepare(`${UNDELIVERED_SQL}
		AND spawn.agent_spawn_id=? AND caller.conversation_id=? AND ${spawnQueueEligibleSql("caller", "child")}
	`).get(agentSpawnId, conversationId) as UndeliveredAgentSpawnNotice | undefined;
}

/** How an ended child round turned out: its final answer, or its failure diagnostics. */
export function readAgentSpawnChildOutcomeSync(
	source: Source,
	childTurnId: string,
): { text?: string; error?: { code: string; message: string }; stopped_by?: { kind: string; reason?: string; actor_id?: string; teammate_id?: string } } {
	const terminal = source.sqlite.prepare(`
		SELECT payload_json FROM events
		WHERE subject_kind='turn' AND subject_id=? AND event_type='turn.terminal'
		ORDER BY event_seq DESC LIMIT 1
	`).get(childTurnId) as { payload_json: string } | undefined;
	const payload = terminal ? parseJsonValue(terminal.payload_json) : undefined;
	const diagnostics = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.diagnostics : undefined;
	const error = diagnostics && typeof diagnostics === "object" && !Array.isArray(diagnostics)
		&& typeof diagnostics.code === "string" && typeof diagnostics.message === "string"
		? { code: diagnostics.code, message: diagnostics.message }
		: undefined;
	const stoppedBy = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.stopped_by : undefined;
	const stopper = stoppedBy && typeof stoppedBy === "object" && !Array.isArray(stoppedBy) && typeof stoppedBy.kind === "string"
		? {
			kind: stoppedBy.kind,
			...(typeof stoppedBy.reason === "string" ? { reason: stoppedBy.reason } : {}),
			...(typeof stoppedBy.actor_id === "string" ? { actor_id: stoppedBy.actor_id } : {}),
			...(typeof stoppedBy.teammate_id === "string" ? { teammate_id: stoppedBy.teammate_id } : {}),
		}
		: undefined;
	// The final answer is the latest response's non-commentary text, as for a direct chat Turn.
	const rows = source.sqlite.prepare(`
		SELECT item.text_body FROM model_calls call
		JOIN conversation_items first_item ON first_item.item_id=call.response_first_item_id
		JOIN conversation_items last_item ON last_item.item_id=call.response_last_item_id
		JOIN conversation_items item ON item.conversation_id=first_item.conversation_id
		  AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
		LEFT JOIN events published ON published.subject_kind='conversation_item'
		  AND published.subject_id=item.item_id AND published.event_type='conversation_item.published'
		WHERE call.model_call_id=(
		    SELECT latest.model_call_id FROM model_calls latest
		    WHERE latest.turn_id=? AND latest.response_first_item_id IS NOT NULL
		    ORDER BY latest.call_ordinal DESC LIMIT 1)
		  AND item.item_kind='assistant_output' AND item.producer_turn_id=?
		  AND COALESCE(json_extract(published.payload_json, '$.phase'), '') != 'commentary'
		ORDER BY item.item_ordinal
	`).all(childTurnId, childTurnId) as Array<{ text_body: string | null }>;
	const text = rows.map((row) => row.text_body ?? "").join("").trim();
	return { ...(text ? { text } : {}), ...(error ? { error } : {}), ...(stopper ? { stopped_by: stopper } : {}) };
}

/**
 * Hands ended background rounds to a running caller Turn: each becomes a system Item of that Turn, placed
 * after everything the Turn has produced so far, so the caller's next model request reads it. A
 * round that was delivered meanwhile is skipped. Returns the delivered spawn ids.
 */
export function deliverAgentSpawnNoticesIntoTurn(
	db: SessionDbHandle,
	input: { turn_id: string; notices: ReadonlyArray<{ agent_spawn_id: string; text: string }>; at?: string },
): string[] {
	if (input.notices.length === 0) return [];
	return db.transaction((tx) => {
		const turn = tx.sqlite.prepare(`SELECT conversation_id FROM turns WHERE turn_id=? AND status NOT IN ${TERMINAL}`)
			.get(input.turn_id) as { conversation_id: string } | undefined;
		if (!turn || readConversationReopenBarrierSync(tx, turn.conversation_id)?.closing) return [];
		const at = input.at ?? nowIso();
		const delivered: string[] = [];
		const eligible = readAgentSpawnInlineSources(tx, input.turn_id, "same_conversation");
		for (const notice of input.notices) {
			if (!eligible.some(candidate => candidate.agent_spawn_id === notice.agent_spawn_id)) continue;
			if (alreadyDeliveredInTx(tx, notice.agent_spawn_id)) continue;
			const item = appendAcceptedItemInTx(tx, {
				conversation_id: turn.conversation_id,
				item_kind: "system",
				text_body: notice.text,
				producer_turn_id: input.turn_id,
				created_at: at,
			});
			recordDeliveryInTx(tx, notice.agent_spawn_id, item.item_id, at);
			delivered.push(notice.agent_spawn_id);
		}
		return delivered;
	});
}

/**
 * Within the batch owner's immediate transaction, hands an ended background round of an ended Turn to its caller as a queued input
 * (Captain's, or a named Teammate's): the conversation's ordinary FIFO starts it when the caller is idle, after the work
 * accepted before it, and keeps it under Pause and Queue Hold. The client command id is fixed per spawn, so a repeated
 * call never queues it twice. A Teammate that has used its 24 notice Turns gets none: the round stays undelivered.
 */
export function deliverAgentSpawnNoticeInputInTx(
	db: SessionDbHandle,
	input: { agent_spawn_id: string; conversation_id: string; text: string; now?: string },
): { kind: "queued" | "held" | "already_delivered" | "turn_limit_reached" | "delivery_limit_reached" } {
	if (readAgentSpawnNoticeReopenBlockSync(db, input.agent_spawn_id)) return { kind: "held" };
	if (alreadyDeliveredInTx(db, input.agent_spawn_id)) return { kind: "already_delivered" };
	if (!underDeliveryLimitInTx(db, input.agent_spawn_id)) return { kind: "delivery_limit_reached" };
	// The n-th delivery has its own command id (the first keeps the stored spelling), so a second input never meets the first.
	const clientCommandId = agentSpawnNoticeClientCommandId(input.agent_spawn_id, nextNoticeDeliveryNoSync(db, AGENT_SPAWN_DELIVERIES, input.agent_spawn_id));
	// The target is the conversation of the Turn that started the round, not whatever the caller passes (the same check as a runtime
	// notice's): a result handed to another conversation would reach somebody who never asked for it.
	const caller = readAgentSpawnNoticeCallerSync(db, input.agent_spawn_id);
	if (!caller) throw new Error(`agent_spawn_notice_unknown: ${input.agent_spawn_id}`);
	if (caller.conversation_id !== input.conversation_id) throw new Error(`agent_spawn_notice_target_mismatch: ${input.agent_spawn_id}`);
	if (db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id=?").get(clientCommandId))
		return { kind: "already_delivered" };
	const admitted = submitNoticeInputOwned(db, {
		client_command_id: clientCommandId,
		conversation_id: input.conversation_id,
		text: input.text,
		...(input.now ? { now: input.now } : {}),
		afterAccepted: (tx, command) => {
			if (!command.input_item_id) throw new Error("Agent spawn notice Command is missing its input Item.");
			recordDeliveryInTx(tx, input.agent_spawn_id, command.input_item_id, command.created_at);
		},
	});
	if (admitted.kind === "rejected" && admitted.code === TEAMMATE_NOTICE_TURN_LIMIT_CODE) return { kind: "turn_limit_reached" };
	if (admitted.kind === "rejected") throw new Error(`agent_spawn_notice_rejected: ${admitted.code}: ${admitted.message}`);
	if (admitted.kind === "conflict") throw new Error(`agent_spawn_notice_conflict: ${input.agent_spawn_id}`);
	return { kind: "queued" };
}

/** The client command id of the `deliveryNo`-th delivery of a spawn's result (the first keeps the spelling stored rows carry). */
function agentSpawnNoticeClientCommandId(agentSpawnId: string, deliveryNo = 1): string {
	return agentSpawnNoticeCommandId(agentSpawnId, deliveryNo);
}

/** The background spawns whose results a notice Item carries, in source delivery order. */
export function readAgentSpawnDeliveriesByItemSync(
	source: Source,
	itemId: string,
): Array<{ agent_spawn_id: string; child_turn_id: string; child_actor_id: string; child_conversation_id: string; child_status: string; child_teammate_id: string | null }> {
	return source.sqlite.prepare(`
		SELECT delivery.agent_spawn_id, child.turn_id AS child_turn_id, child.actor_id AS child_actor_id,
		       child.conversation_id AS child_conversation_id, child.status AS child_status,
		       actor.teammate_id AS child_teammate_id
		FROM agent_spawn_deliveries delivery
		JOIN agent_spawns spawn ON spawn.agent_spawn_id=delivery.agent_spawn_id
		JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN actors actor ON actor.actor_id=child.actor_id
		WHERE delivery.item_id=? ORDER BY delivery.delivery_id
	`).all(itemId) as ReturnType<typeof readAgentSpawnDeliveriesByItemSync>;
}

export function readAgentSpawnNoticeCallerSync(source: Source, agentSpawnId: string): { conversation_id: string } | undefined {
	return source.sqlite.prepare(`
		SELECT caller.conversation_id FROM agent_spawns spawn
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		WHERE spawn.agent_spawn_id=?
	`).get(agentSpawnId) as { conversation_id: string } | undefined;
}

/**
 * Stops exactly one notify round: the child Turn and what it owns. Other work of the same Agent (a
 * Teammate's other Turns, queued or running) is untouched. Returns the stopped Turn ids, so the runtime
 * can abort their in-flight provider calls.
 */
export function cancelAgentSpawnNotifyChild(
	db: SessionDbHandle,
	input: { agent_spawn_id: string; terminal_at?: string; stopped_by?: TurnStoppedBy },
): { kind: "cancelled"; turn_ids: string[]; shell_process_refs: string[] } | { kind: "already_terminal" } {
	return db.transaction((tx) => {
		const row = tx.sqlite.prepare(`
			SELECT child.turn_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
			WHERE spawn.agent_spawn_id=? AND ${agentSpawnBackgroundSql("spawn")} AND child.status NOT IN ${TERMINAL}
		`).get(input.agent_spawn_id) as { turn_id: string } | undefined;
		if (!row) return { kind: "already_terminal" as const };
		const closure = stopExactTurnInTx(tx, row.turn_id, "cancelled", input.terminal_at ?? nowIso(), "turn_and_everything_started", undefined, input.stopped_by);
		return {
			kind: "cancelled" as const,
			turn_ids: closure.turn_ids,
			// Managed processes the stopped Turns started: the fence recorded them cancelled, the caller must really stop them.
			shell_process_refs: closure.operations.filter((operation) => operation.operation_kind === "shell").map((operation) => operation.operation_id),
		};
	});
}

/**
 * The background processes a notify round started (the child Turn and every Turn below it) whose Operation a stop already
 * ended without the host's confirmation (see shell-stop-fence.ts): the ones a second Stop must still clean up when the host
 * holds them. Read only; which of them the host holds is the caller's to ask.
 */
export function readSpawnChildStopFencedShellRefsSync(source: Source, agentSpawnId: string): string[] {
	const rows = source.sqlite.prepare(`
		WITH RECURSIVE scope(turn_id) AS (
		  SELECT spawn.child_turn_id FROM agent_spawns spawn WHERE spawn.agent_spawn_id=?
		  UNION
		  SELECT child.turn_id FROM scope JOIN turns child ON child.parent_turn_id=scope.turn_id
		)
		SELECT process.process_ref FROM shell_processes process
		JOIN operations operation ON operation.operation_id=process.process_ref
		JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN scope ON scope.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
		WHERE operation.operation_status IN ('finished','crashed') AND ${shellStopFenceSql("process")}
		ORDER BY process.process_ref
	`).all(agentSpawnId) as Array<{ process_ref: string }>;
	return rows.map((row) => row.process_ref);
}

/** A delivery of the result still counts: the Item that carried it still reaches the model (notice-delivery-owed-sql.ts). */
function alreadyDeliveredInTx(source: Source, agentSpawnId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 WHERE ${noticeHasCountingDeliverySql(AGENT_SPAWN_DELIVERIES, "?")}`).get(agentSpawnId));
}

/** Fewer than three deliveries were made of the result. */
function underDeliveryLimitInTx(source: Source, agentSpawnId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 WHERE ${noticeUnderDeliveryLimitSql(AGENT_SPAWN_DELIVERIES, "?")}`).get(agentSpawnId));
}

export { recordDeliveryInTx as recordAgentSpawnNoticeDeliveryInTx };

function recordDeliveryInTx(tx: StorageTransaction, agentSpawnId: string, itemId: string, at: string): void {
	tx.sqlite.prepare("INSERT INTO agent_spawn_deliveries (agent_spawn_id, item_id, created_at) VALUES (?, ?, ?)")
		.run(agentSpawnId, itemId, at);
}
