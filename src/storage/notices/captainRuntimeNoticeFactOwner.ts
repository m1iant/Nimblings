import {
	readAgentSpawnNoticeReopenBlockSync,
	readConversationReopenBarrierSync,
	readRuntimeNoticeReopenBlockSync,
	reopenedNoticeSourceInTurnSql,
} from "../conversations/conversationReopenPolicy";
import { REDELIVERY_ID_MARKER, captainRuntimeNoticeBatchCommandId, captainRuntimeNoticeCommandId, SHELL_EXIT_NOTICE_ID_PREFIX, REMINDER_NOTICE_ID_PREFIX } from "../../core";
import { createHash } from "node:crypto";
import { readAgentSpawnNoticeInterruptBlockSync, readRuntimeNoticeInterruptBlockSync } from "../conversations/conversationInterruptNoticePolicy";
import { deliverAgentSpawnNoticeInputInTx, readAgentSpawnNoticeCallerSync, readQueueEligibleAgentSpawnNoticeInTx, recordAgentSpawnNoticeDeliveryInTx, type UndeliveredAgentSpawnNotice } from "../agents/agentSpawnDeliveryFactOwner";
import { readReminderNoticeFlowRunBlockSync } from "./reminderFlowPolicy";
import { appendRuntimeNoticeEndCorrectionsInTx, runtimeNoticeTextWithEndConfirmation } from "./runtimeNoticeEndConfirmation";

import { TEAMMATE_NOTICE_TURN_LIMIT_CODE, submitNoticeInputOwned } from "../conversations/conversationNoticeInput";
import { noticeCallerSql, shellNoticeIdSql, shellNoticeSourceSql, reminderNoticeIdSql } from "./runtimeNoticeSources";
import { reminderHeldSql, reminderQueueEligibleSql, reminderReportedSql, shellHeldSql, shellQueueEligibleSql, shellReportedSql, shellEndReportedSql } from "./noticeHandoverRules";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import {
	noticeHasCountingDeliverySql,
	nextNoticeDeliveryNoSync,
	NOTICE_OWNER_SQL,
	noticeOwedSql,
	noticeUnderDeliveryLimitSql,
	type NoticeOwnerKind,
	RUNTIME_NOTICE_DELIVERIES,
	AGENT_SPAWN_DELIVERIES,
	readNoticeDeliveryStatusSync,
} from "./noticeDeliveryOwedSql";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { nowIso } from "../utils";

/**
 * Facts of the runtime notices Captain (and, for a Shell command, a named Teammate outside any graph node) is owed: when a background Shell command it started ends (it is always told), and when a reminder it scheduled with tool:captain.reminder_set comes due. The call itself returned at
 * once; the outcome reaches Captain exactly once as a notice Item recorded in captain_runtime_notice_deliveries. Same shape as the
 * background spawn notices (agent-spawn-delivery-fact-owner.ts): a notice is due when its source has ended (the command ended, or
 * the reminder fired) and it has no delivery row. A source is the call itself (runtime-notice-sources.ts); nothing is registered. The three delivery functions serve both kinds of source; what differs is
 * only how a due source is read (one query per kind) and the text the caller renders from the row.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

const TERMINAL = "('completed','failed','cancelled','interrupted')";

/** One ended background Shell command whose Captain has not been told yet, with what its notice names. */
export type UndeliveredShellExitNotice = {
	source_kind: "shell_exit";
	/** When the command ended, the key the due notices are ordered by. */
	ended_at: string;
	notice_id: string;
	tool_invocation_id: string;
	model_tool_call_id: string | null;
	process_ref: string;
	command: string;
	cwd: string | null;
	exit_code: number | null;
	signal: string | null;
	timed_out: number | null;
	operation_status: "finished" | "crashed";
	operation_outcome: string | null;
	stdout_tail: string | null;
	stderr_tail: string | null;
	/** Why the runtime ended it when it did not end by itself (session_close, turn_interrupted, …). */
	cleanup_reason: string | null;
	/** A named Agent that stopped it with tool:shell.stop: `captain` or `teammate` with its id. Null for the page's Stop and every other ending. */
	stopped_by_agent_kind: string | null;
	stopped_by_teammate_id: string | null;
	caller_turn_id: string;
	caller_turn_status: string;
	caller_conversation_id: string;
};

/** One fired reminder whose Captain has not been told yet. */
export type UndeliveredReminderNotice = {
	source_kind: "reminder";
	ended_at: string;
	notice_id: string;
	reminder_id: string;
	note: string;
	created_at: string;
	due_at: string;
	fired_at: string;
	caller_turn_id: string;
	caller_turn_status: string;
	caller_conversation_id: string;
};

/** A due notice of either kind. */
export type UndeliveredRuntimeNotice = UndeliveredShellExitNotice | UndeliveredReminderNotice;

/** Builds the notice text from a due notice's own row; `deliveredAt` is when it is being handed over. */
type RuntimeNoticeRender = (notice: UndeliveredRuntimeNotice, deliveredAt: string) => string;

/**
 * The one rule for "this ended command is owed a notice Turn", shared by the scan and by the transaction that queues it.
 * The starting Captain Turn has ended. The runtime did not end the command as a side effect of stopping something larger: the
 * Session closed, a Flow ended, its Turn was interrupted or recovery cancelled it (cleanup reason), or an ancestor Stop
 * fenced it together with its Turn (diagnostic code ancestor_*). An end by itself, a lost one and a Stop of the command
 * alone on the page are reported, whatever became of the Turn that started it. A Conversation that a Session-wide Stop or Kill holds
 * back until its next real input is not sent a notice Turn, and no notice Turn is queued while a Kill is cleaning up
 * (session-stop-deferral.ts); a Kill's own fence is not reported.
 */
const SHELL_REPORTED_SQL = shellReportedSql("caller", "process");
/** A command's end is held back when the command began before the Stop or Kill, or in a Turn it ended; one that began later is told as usual. */
const SHELL_QUEUE_ELIGIBLE_SQL = shellQueueEligibleSql("caller", "process", "process_operation");

/**
 * The same rule for a fired reminder: only that the Turn that scheduled it has ended. Stopping that Turn does not cancel a
 * reminder (only the session-wide Kill does, in its own transaction), so a fired one is always owed; neither does a host
 * restart's interruption of the Turn.
 */
const REMINDER_REPORTED_SQL = reminderReportedSql("caller");
const REMINDER_QUEUE_ELIGIBLE_SQL = reminderQueueEligibleSql("caller", "reminder");
/** Who a notice Turn could be queued for: Captain, or a named Teammate outside any graph node (both may schedule a reminder). */
const QUEUE_CALLER_SQL = noticeCallerSql("caller", "caller_actor");

/** What makes a call a source (runtime-notice-sources.ts), and the notice id each kind of source has. */
const SHELL_SOURCE_SQL = shellNoticeSourceSql({ tool: "tool", callItem: "call_item", callerTurn: "caller", callerActor: "caller_actor" });
const SHELL_NOTICE_ID = shellNoticeIdSql("tool");
const REMINDER_NOTICE_ID = reminderNoticeIdSql("reminder");

const SHELL_UNDELIVERED_SQL = `
	SELECT 'shell_exit' AS source_kind, process_operation.terminal_at AS ended_at, ${shellNoticeIdSql("tool")} AS notice_id, tool.tool_invocation_id,
	       json_extract(call_item.json_body, '$.model_tool_call_id') AS model_tool_call_id,
	       process.process_ref, process.command, process.cwd, process.exit_code, process.signal, process.timed_out,
	       process_operation.operation_status AS operation_status, process_operation.outcome AS operation_outcome,
	       process.stdout_tail, process.stderr_tail,
	       json_extract(process.diagnostics_json, '$.cleanup_reason') AS cleanup_reason,
	       json_extract(process.diagnostics_json, '$.stopped_by_agent.kind') AS stopped_by_agent_kind,
	       json_extract(process.diagnostics_json, '$.stopped_by_agent.teammate_id') AS stopped_by_teammate_id,
	       caller.turn_id AS caller_turn_id, caller.status AS caller_turn_status, caller.conversation_id AS caller_conversation_id
	FROM tool_invocations tool
	JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns caller ON caller.turn_id=call.turn_id
	JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
	JOIN shell_processes process ON process.origin_tool_invocation_id=tool.tool_invocation_id
	JOIN operations process_operation ON process_operation.operation_id=process.process_ref
	WHERE ${SHELL_SOURCE_SQL}
	  AND process_operation.operation_status IN ('finished', 'crashed')
	  AND ${noticeOwedSql(RUNTIME_NOTICE_DELIVERIES, SHELL_NOTICE_ID)}
`;

/** A reminder is due once it has a `fired` outcome (a cancelled one never is). The caller is the Turn that scheduled it. */
const REMINDER_UNDELIVERED_SQL = `
	SELECT 'reminder' AS source_kind, reminder.outcome_at AS ended_at, ${reminderNoticeIdSql("reminder")} AS notice_id, reminder.reminder_id,
	       reminder.note, reminder.created_at, reminder.due_at, reminder.outcome_at AS fired_at,
	       caller.turn_id AS caller_turn_id, caller.status AS caller_turn_status, caller.conversation_id AS caller_conversation_id
	FROM reminders reminder
	JOIN tool_invocations tool ON tool.tool_invocation_id=reminder.reminder_id
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns caller ON caller.turn_id=call.turn_id
	JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
	WHERE reminder.outcome='fired' AND ${QUEUE_CALLER_SQL}
	  AND ${noticeOwedSql(RUNTIME_NOTICE_DELIVERIES, REMINDER_NOTICE_ID)}
`;

/** Both kinds of due notice, oldest first (by when the command ended or the reminder fired, then by notice id). */
function readDueNotices(source: Source, shellExtra: string, reminderExtra: string, ...params: unknown[]): UndeliveredRuntimeNotice[] {
	const shell = source.sqlite.prepare(`${SHELL_UNDELIVERED_SQL} ${shellExtra}`).all(...params as never[]) as UndeliveredShellExitNotice[];
	const reminders = source.sqlite.prepare(`${REMINDER_UNDELIVERED_SQL} ${reminderExtra}`).all(...params as never[]) as UndeliveredReminderNotice[];
	return [...shell, ...reminders].sort((a, b) =>
		(a.ended_at ?? "") < (b.ended_at ?? "") ? -1 : (a.ended_at ?? "") > (b.ended_at ?? "") ? 1 : a.notice_id < b.notice_id ? -1 : a.notice_id > b.notice_id ? 1 : 0);
}

/** Due notices of this Conversation: the current Turn or ended sources released by its opening. */
export function readUndeliveredRuntimeNoticesForTurnSync(source: Source, turnId: string): UndeliveredRuntimeNotice[] {
	// Not before the summary of a Stop or Kill reached the Conversation: the summary goes in first (session-stop-deferral.ts).
	const own = (reported: string, owedAtOpening: string, owedAtHandBack: string) => `AND (caller.turn_id=? OR (caller.status IN ${TERMINAL}
 AND ${reopenedNoticeSourceInTurnSql("caller", "?", owedAtOpening, owedAtHandBack)} AND ${reported}))`;
	return readDueNotices(source,
		`${own(shellEndReportedSql("process"), "EXISTS(SELECT 1 FROM events source_end WHERE source_end.operation_id=process_operation.operation_id AND source_end.event_type='operation.terminal' AND source_end.event_seq<applied.event_seq)",
			"EXISTS(SELECT 1 FROM events source_end WHERE source_end.operation_id=process_operation.operation_id AND source_end.event_type='operation.terminal' AND source_end.event_seq<handoff.after_event_seq)")} AND NOT ${shellHeldSql("caller", "process_operation")}`,
		`${own("1", "EXISTS(SELECT 1 FROM json_each(applied.payload_json,'$.reopen_fired_reminder_ids') fired WHERE fired.value=reminder.reminder_id)",
			"EXISTS(SELECT 1 FROM reopen_handback_steps step,json_each(step.detail_json,'$.reopen_fired_reminder_ids') fired WHERE step.action_id=handoff.action_id AND step.step_key='handoff:'||handoff.report_id||':'||handoff.conversation_id AND fired.value=reminder.reminder_id)")} AND NOT ${reminderHeldSql("caller", "reminder")}`,
		turnId, turnId).filter(notice => (notice.caller_turn_id === turnId || !readRuntimeNoticeInterruptBlockSync(source, notice.notice_id))
		&& (notice.source_kind !== "reminder" || !readReminderNoticeFlowRunBlockSync(source, notice.notice_id)));
}

/**
 * The Conversation of each due notice that a Session-wide Stop or Kill holds back until its Conversation's next real input (one entry
 * per notice): what the page counts as "waiting for your next message".
 */
export function readHeldBackRuntimeNoticeConversationsSync(source: Source): string[] {
	// Only sources established before the action wait; newer reminders and commands may still be delivered.
	return readDueNotices(source,
		`AND ${QUEUE_CALLER_SQL} AND ${SHELL_REPORTED_SQL} AND ${shellHeldSql("caller", "process_operation")}`,
		`AND ${QUEUE_CALLER_SQL} AND ${REMINDER_REPORTED_SQL} AND ${reminderHeldSql("caller", "reminder")}`)
		.map((notice) => notice.caller_conversation_id);
}

/**
 * Due notices (ended commands, fired reminders) of Turns that have ended, for the owner kind, oldest end first: each Captain conversation
 * gets a notice Turn for them (a command stopped together with its failed, stopped or interrupted Captain Turn has no end to report and
 * starts nothing); a named Teammate outside any graph node gets them in its own conversation.
 */
export function readUndeliveredRuntimeNoticesForQueueSync(source: Source, owner: NoticeOwnerKind): UndeliveredRuntimeNotice[] {
	const who = NOTICE_OWNER_SQL[owner];
	return readDueNotices(source, `AND ${who} AND ${SHELL_QUEUE_ELIGIBLE_SQL}`, `AND ${who} AND ${REMINDER_QUEUE_ELIGIBLE_SQL}`);
}

/**
 * Hands ended commands to a running Captain Turn: each becomes a system Item of that Turn, placed after everything the Turn
 * has produced so far, so its next model request reads it. A notice that was delivered meanwhile is skipped. Returns
 * the delivered notice ids.
 */
export function deliverRuntimeNoticesIntoTurn(
	db: SessionDbHandle,
	input: { turn_id: string; notice_ids: readonly string[]; render: RuntimeNoticeRender; at?: string },
): string[] {
	return db.transaction((tx) => {
		const turn = tx.sqlite.prepare(`SELECT conversation_id FROM turns WHERE turn_id=? AND status NOT IN ${TERMINAL}`)
			.get(input.turn_id) as { conversation_id: string } | undefined;
		if (!turn || readConversationReopenBarrierSync(tx, turn.conversation_id)?.closing) return [];
		const at = input.at ?? nowIso();
		appendRuntimeNoticeEndCorrectionsInTx(tx, input.turn_id, at);
		const delivered: string[] = [];
		const eligible = readUndeliveredRuntimeNoticesForTurnSync(tx, input.turn_id);
		for (const noticeId of input.notice_ids) {
			// Recheck the source and all gates in this transaction; an ended source stays in its own Conversation.
			const notice = readUndeliveredNoticeInTx(tx, noticeId);
			if (!notice || notice.caller_conversation_id !== turn.conversation_id || !eligible.some(candidate => candidate.notice_id === noticeId)) continue;
			if (notice.source_kind === "reminder" && readReminderNoticeFlowRunBlockSync(tx, notice.notice_id)) continue;
			const item = appendAcceptedItemInTx(tx, {
				conversation_id: turn.conversation_id,
				item_kind: "system",
				text_body: runtimeNoticeTextWithEndConfirmation(tx, notice, input.render(notice, at)),
				producer_turn_id: input.turn_id,
				created_at: at,
			});
			recordDeliveryInTx(tx, notice.notice_id, item.item_id, at);
			delivered.push(notice.notice_id);
		}
		return delivered;
	});
}

/**
 * Hands an ended command of an ended Turn to the conversation that started it as a new queued input: for Captain the ordinary
 * Captain FIFO, for a named Teammate its own conversation queue (the one user chat uses). It starts when the owner is idle,
 * after the work accepted before it, and is kept under Pause and Queue Hold. The client command id is fixed per notice, so
 * a repeated call never queues it twice. A Teammate that has used its 24 notice Turns gets none: `turn_limit_reached`, and
 * nothing is written.
 */
export function deliverRuntimeNoticeAsInput(
	db: SessionDbHandle,
	input: { notice_id: string; conversation_id: string; render: RuntimeNoticeRender; now?: string },
): { kind: "queued" | "held" | "already_delivered" | "turn_limit_reached" | "delivery_limit_reached" } {
	if (!db.transactionImmediate) throw new Error("Runtime notice input requires BEGIN IMMEDIATE.");
	return db.transactionImmediate(() => deliverRuntimeNoticeInputInTx(db, input));
}

function deliverRuntimeNoticeInputInTx(db: SessionDbHandle, input: Parameters<typeof deliverRuntimeNoticeAsInput>[1]): ReturnType<typeof deliverRuntimeNoticeAsInput> {
	if (readRuntimeNoticeReopenBlockSync(db, input.notice_id)) return { kind: "held" };
	// A notice is owed until a delivery still counts; three deliveries that never reached the model end the sending.
	if (alreadyDeliveredInTx(db, input.notice_id)) return { kind: "already_delivered" };
	if (!underDeliveryLimitInTx(db, input.notice_id)) return { kind: "delivery_limit_reached" };
	// The n-th delivery has its own command id (the first keeps the stored spelling), so a second input never meets the first.
	const clientCommandId = captainRuntimeNoticeCommandId(input.notice_id, nextNoticeDeliveryNoSync(db, RUNTIME_NOTICE_DELIVERIES, input.notice_id));
	// The target is the Captain Conversation of the Turn that started the command, not whatever the caller passes.
	const caller = readNoticeCallerInTx(db, input.notice_id);
	if (!caller) throw new Error(`captain_runtime_notice_unknown: ${input.notice_id}`);
	if (caller.conversation_id !== input.conversation_id) throw new Error(`captain_runtime_notice_target_mismatch: ${input.notice_id}`);
	const notice = readUndeliveredNoticeInTx(db, input.notice_id);
	if (!notice) throw new Error(`captain_runtime_notice_not_owed: ${input.notice_id} has not ended or is already delivered`);
	// The fixed command exists but its delivery was never recorded: an inconsistency to report, not something to call delivered.
	if (db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id=?").get(clientCommandId))
		throw new Error(`captain_runtime_notice_inconsistent: ${input.notice_id} has a queued command and no delivery`);
	const deliveredAt = input.now ?? nowIso();
	const admitted = submitNoticeInputOwned(db, {
		client_command_id: clientCommandId,
		conversation_id: input.conversation_id,
		text: runtimeNoticeTextWithEndConfirmation(db, notice, input.render(notice, deliveredAt)),
		...(input.now ? { now: input.now } : {}),
		afterAccepted: (tx, command) => {
			if (!command.input_item_id) throw new Error("Captain runtime notice Command is missing its input Item.");
			requireQueueEligibleInTx(tx, input.notice_id, input.conversation_id);
			recordDeliveryInTx(tx, input.notice_id, command.input_item_id, command.created_at);
		},
	});
	if (admitted.kind === "rejected" && admitted.code === TEAMMATE_NOTICE_TURN_LIMIT_CODE) return { kind: "turn_limit_reached" };
	if (admitted.kind === "rejected") throw new Error(`captain_runtime_notice_rejected: ${admitted.code}: ${admitted.message}`);
	if (admitted.kind === "conflict") throw new Error(`captain_runtime_notice_conflict: ${input.notice_id}`);
	return { kind: "queued" };
}

/** The Captain form of deliverRuntimeNoticeAsInput: Captain has no notice limit, so it is queued or already delivered. */
export function deliverCaptainRuntimeNoticeAsCaptainInput(
	db: SessionDbHandle,
	input: { notice_id: string; conversation_id: string; render: RuntimeNoticeRender; now?: string },
): { kind: "queued" | "held" | "already_delivered" } {
	const result = deliverRuntimeNoticeAsInput(db, input);
	if (result.kind === "turn_limit_reached") throw new Error(`captain_runtime_notice_rejected: ${TEAMMATE_NOTICE_TURN_LIMIT_CODE}: ${input.notice_id}`);
	// Three deliveries never read: nothing is queued, the same as for a notice that is already handled.
	return { kind: result.kind === "delivery_limit_reached" ? "already_delivered" : result.kind };
}

/**
 * The fixed command id of a batch: the same set of sources, delivered the same number of times, always gives the same id, whatever
 * the order they are passed in. `deliveryNos` holds the delivery number of each member that is delivered again (n >= 2; absent
 * or 1 = the first delivery). A batch of first deliveries keeps the digest, and so the id, it always had.
 */
export function captainRuntimeNoticeBatchClientCommandId(noticeIds: readonly string[], deliveryNos: ReadonlyMap<string, number> = new Map()): string {
	const lines = noticeIds.map((id) => {
		const deliveryNo = deliveryNos.get(id) ?? 1;
		return deliveryNo >= 2 ? `${id}#${REDELIVERY_ID_MARKER}${deliveryNo}` : id;
	}).sort();
	const digest = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 32);
	return captainRuntimeNoticeBatchCommandId(digest, [...noticeIds].some((id) => (deliveryNos.get(id) ?? 1) >= 2));
}

/** The same atomic carrier for Teammate notices; single-source delivery keeps its existing path and text. */
export function deliverRuntimeNoticesAsInputBatch(
	db: SessionDbHandle,
	input: { conversation_id: string; notice_ids: readonly string[]; render: RuntimeNoticeRender; label_sources?: boolean; now?: string },
): { kind: "queued" | "held" | "already_delivered" | "turn_limit_reached" } {
	return deliverNoticeSourcesAsInputBatch(db, { ...input, sources: input.notice_ids.map(id => ({ kind: "runtime_notice", id })) });
}

export type QueuedNoticeSource = { kind: "runtime_notice" | "agent_spawn"; id: string };

/** One immediate transaction owns the shared input and every source's delivery row. */
export function deliverNoticeSourcesAsInputBatch(
	db: SessionDbHandle,
	input: { conversation_id: string; sources: readonly QueuedNoticeSource[]; render: RuntimeNoticeRender; render_agent_spawn?: (notice: UndeliveredAgentSpawnNotice) => string; label_sources?: boolean; now?: string },
): ReturnType<typeof deliverRuntimeNoticesAsInputBatch> {
	// Classify and write under the same lock as Interrupt/input application, including every split batch.
	if (!db.transactionImmediate) throw new Error("Captain runtime notice batching requires BEGIN IMMEDIATE.");
	return db.transactionImmediate(() => deliverNoticeInputBatchesInTx(db, input));
}

function noticeSourceKey(source: QueuedNoticeSource): string {
	return source.kind === "runtime_notice" ? source.id : `agent_spawn:${source.id}`;
}

function deliverNoticeInputBatchesInTx(
	db: SessionDbHandle,
	input: Parameters<typeof deliverNoticeSourcesAsInputBatch>[1],
): ReturnType<typeof deliverRuntimeNoticesAsInputBatch> {
	if (input.sources.length === 0) return { kind: "already_delivered" };
	// Owed members only: one a delivery still counts for, or one already sent three times, is left out.
	const pendingSources = input.sources.filter((source) => {
		const status = readNoticeDeliveryStatusSync(db, source);
		return !status.counted && !status.exhausted;
	});
	if (pendingSources.length === 0) return { kind: "already_delivered" };
	for (const source of pendingSources) {
		const caller = source.kind === "runtime_notice" ? readNoticeCallerInTx(db, source.id) : readAgentSpawnNoticeCallerSync(db, source.id);
		const prefix = source.kind === "runtime_notice" ? "captain_runtime_notice" : "agent_spawn_notice";
		if (!caller) throw new Error(`${prefix}_unknown: ${source.id}`);
		if (caller.conversation_id !== input.conversation_id) throw new Error(`${prefix}_target_mismatch: ${source.id}`);
	}
	const reopenAllowed = pendingSources.filter((source) => !(
		source.kind === "runtime_notice"
			? readRuntimeNoticeReopenBlockSync(db, source.id)
			: readAgentSpawnNoticeReopenBlockSync(db, source.id)
	));
	if (reopenAllowed.length === 0) return { kind: "held" };
	// One input cannot carry both an Interrupt-held old source and eligible newer work: the former must not
	// escape with the latter, nor stop the latter starting. Partition here, where the source facts and delivery
	// writes are owned, so every caller (including restart) gets the same batches. Preserve encounter/member order.
	const groups: Array<{ held: boolean; sources: QueuedNoticeSource[] }> = [];
	for (const source of reopenAllowed) {
		const held = !!(source.kind === "runtime_notice" ? readRuntimeNoticeInterruptBlockSync(db, source.id) : readAgentSpawnNoticeInterruptBlockSync(db, source.id));
		const previous = groups.at(-1);
		if (previous?.held === held) previous.sources.push(source);
		else groups.push({ held, sources: [source] });
	}
	if (groups.length > 1) {
		const results = groups.map(group => deliverNoticeInputBatchesInTx(db, { ...input, sources: group.sources }));
		return results.find(result => result.kind === "queued") ?? results.find(result => result.kind === "turn_limit_reached") ?? results[0]!;
	}
	// The text covers exactly these sources, built from their own rows in the order given.
	const pending = reopenAllowed.map((source) => {
		if (source.kind === "runtime_notice") {
			const notice = readUndeliveredNoticeInTx(db, source.id);
			if (!notice) throw new Error(`captain_runtime_notice_not_owed: ${source.id} has not ended or is already delivered`);
			return { kind: "runtime_notice" as const, notice };
		}
		const notice = readQueueEligibleAgentSpawnNoticeInTx(db, source.id, input.conversation_id);
		if (!notice) throw new Error(`agent_spawn_notice_not_owed: ${source.id}`);
		return { kind: "agent_spawn" as const, notice };
	});
	if (input.label_sources && pending.length === 1) {
		const source = pending[0]!;
		const result = source.kind === "runtime_notice" ? deliverRuntimeNoticeInputInTx(db, {
			notice_id: source.notice.notice_id, conversation_id: input.conversation_id, render: input.render, ...(input.now ? { now: input.now } : {}),
		}) : deliverAgentSpawnNoticeInputInTx(db, {
			agent_spawn_id: source.notice.agent_spawn_id, conversation_id: input.conversation_id,
			text: input.render_agent_spawn!(source.notice), ...(input.now ? { now: input.now } : {}),
		});
		return { kind: result.kind === "delivery_limit_reached" ? "already_delivered" : result.kind };
	}
	const deliveryNos = new Map(reopenAllowed.map(source => [noticeSourceKey(source), nextNoticeDeliveryNoSync(db, source.kind === "runtime_notice" ? RUNTIME_NOTICE_DELIVERIES : AGENT_SPAWN_DELIVERIES, source.id)]));
	const clientCommandId = captainRuntimeNoticeBatchClientCommandId(reopenAllowed.map(noticeSourceKey), deliveryNos);
	if (db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id=?").get(clientCommandId))
		throw new Error(`captain_runtime_notice_inconsistent: batch of ${pending.length} has a queued command and no delivery`);
	const deliveredAt = input.now ?? nowIso();
	const admitted = submitNoticeInputOwned(db, {
		client_command_id: clientCommandId,
		conversation_id: input.conversation_id,
		text: pending.map((source) => {
			if (source.kind === "agent_spawn") {
				const text = input.render_agent_spawn!(source.notice);
				return input.label_sources && pending.length > 1 ? `Source: background Agent ${source.notice.agent_spawn_id}\n${text}` : text;
			}
			const notice = source.notice;
			const text = runtimeNoticeTextWithEndConfirmation(db, notice, input.render(notice, deliveredAt));
			return input.label_sources && pending.length > 1 ? `Source: ${notice.source_kind === "shell_exit" ? `background command ${notice.process_ref}` : `reminder ${notice.reminder_id}`}\n${text}` : text;
		}).join("\n\n"),
		...(input.now ? { now: input.now } : {}),
		afterAccepted: (tx, command) => {
			if (!command.input_item_id) throw new Error("Captain runtime notice Command is missing its input Item.");
			for (const source of pending) {
				if (source.kind === "runtime_notice") requireQueueEligibleInTx(tx, source.notice.notice_id, input.conversation_id);
				else if (!readQueueEligibleAgentSpawnNoticeInTx(tx, source.notice.agent_spawn_id, input.conversation_id)) throw new Error(`agent_spawn_notice_not_owed: ${source.notice.agent_spawn_id}`);
			}
			for (const source of pending) {
				if (source.kind === "runtime_notice") recordDeliveryInTx(tx, source.notice.notice_id, command.input_item_id, command.created_at);
				else recordAgentSpawnNoticeDeliveryInTx(tx, source.notice.agent_spawn_id, command.input_item_id, command.created_at);
			}
		},
	});
	if (admitted.kind === "rejected" && admitted.code === TEAMMATE_NOTICE_TURN_LIMIT_CODE) return { kind: "turn_limit_reached" };
	if (admitted.kind === "rejected") throw new Error(`captain_runtime_notice_rejected: ${admitted.code}: ${admitted.message}`);
	if (admitted.kind === "conflict") throw new Error(`captain_runtime_notice_conflict: batch of ${pending.length}`);
	return { kind: "queued" };
}

/** What a notice Item reports, for the page: the background Shell commands that ended and the reminders that came due. */
type RuntimeNoticeOfItem =
	| { source_kind: "shell_exit"; notice_id: string; process_ref: string; launching_operation_id: string }
	| { source_kind: "reminder"; notice_id: string; reminder_id: string; note: string; created_at: string; due_at: string; fired_at: string; delivered_at: string };

export function readRuntimeNoticeByItemSync(source: Source, itemId: string): RuntimeNoticeOfItem[] {
	const commands = source.sqlite.prepare(`
		SELECT 'shell_exit' AS source_kind, delivery.notice_id, process.process_ref, tool.tool_invocation_id AS launching_operation_id
		FROM captain_runtime_notice_deliveries delivery
		JOIN tool_invocations tool ON ${SHELL_NOTICE_ID}=delivery.notice_id
		JOIN shell_processes process ON process.origin_tool_invocation_id=tool.tool_invocation_id
		WHERE delivery.item_id=?
	`).all(itemId) as RuntimeNoticeOfItem[];
	const reminders = source.sqlite.prepare(`
		SELECT 'reminder' AS source_kind, delivery.notice_id, reminder.reminder_id, reminder.note, reminder.created_at, reminder.due_at,
		       reminder.outcome_at AS fired_at, delivery.created_at AS delivered_at
		FROM captain_runtime_notice_deliveries delivery
		JOIN reminders reminder ON ${REMINDER_NOTICE_ID}=delivery.notice_id
		WHERE reminder.outcome='fired' AND delivery.item_id=?
	`).all(itemId) as RuntimeNoticeOfItem[];
	return [...commands, ...reminders].sort((a, b) => (a.notice_id < b.notice_id ? -1 : a.notice_id > b.notice_id ? 1 : 0));
}

/** The trusted facts of one ended, undelivered notice, read from the source rows. The notice text is always built from these, never taken from a caller. */
function readUndeliveredNoticeInTx(source: Source, noticeId: string): UndeliveredRuntimeNotice | undefined {
	return readDueNotices(source, `AND ${SHELL_NOTICE_ID}=?`, `AND ${REMINDER_NOTICE_ID}=?`, noticeId)[0];
}

/** Re-reads, inside the queueing transaction, whether the notice is still owed and is for this Conversation; throws when not. */
function requireQueueEligibleInTx(tx: StorageReader, noticeId: string, conversationId: string): void {
	const row = readDueNotices(tx,
		`AND ${SHELL_NOTICE_ID}=? AND caller.conversation_id=? AND ${SHELL_QUEUE_ELIGIBLE_SQL}`,
		`AND ${REMINDER_NOTICE_ID}=? AND caller.conversation_id=? AND ${REMINDER_QUEUE_ELIGIBLE_SQL}`,
		noticeId, conversationId)[0];
	if (!row) throw new Error(`captain_runtime_notice_not_owed: ${noticeId} is not an ended command or a fired reminder, undelivered, of this Captain Conversation whose Turn has ended`);
}

/** The Turn and Conversation that started the command a notice reports. */
function readNoticeCallerInTx(source: Source, noticeId: string): { turn_id: string; conversation_id: string } | undefined {
	if (noticeId.startsWith(SHELL_EXIT_NOTICE_ID_PREFIX)) {
		return source.sqlite.prepare(`
			SELECT caller.turn_id, caller.conversation_id FROM tool_invocations tool
			JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns caller ON caller.turn_id=call.turn_id
			JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
			WHERE ${SHELL_NOTICE_ID}=? AND ${SHELL_SOURCE_SQL}
		`).get(noticeId) as { turn_id: string; conversation_id: string } | undefined;
	}
	if (noticeId.startsWith(REMINDER_NOTICE_ID_PREFIX)) {
		return source.sqlite.prepare(`
			SELECT caller.turn_id, caller.conversation_id FROM reminders reminder
			JOIN tool_invocations tool ON tool.tool_invocation_id=reminder.reminder_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns caller ON caller.turn_id=call.turn_id
			JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
			WHERE ${REMINDER_NOTICE_ID}=? AND ${QUEUE_CALLER_SQL}
		`).get(noticeId) as { turn_id: string; conversation_id: string } | undefined;
	}
	return undefined;
}

/** A delivery of the notice still counts: the Item that carried it still reaches the model (notice-delivery-owed-sql.ts). */
function alreadyDeliveredInTx(source: Source, noticeId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 WHERE ${noticeHasCountingDeliverySql(RUNTIME_NOTICE_DELIVERIES, "?")}`).get(noticeId));
}

/** Fewer than three deliveries were made of the notice. */
function underDeliveryLimitInTx(source: Source, noticeId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 WHERE ${noticeUnderDeliveryLimitSql(RUNTIME_NOTICE_DELIVERIES, "?")}`).get(noticeId));
}

function recordDeliveryInTx(tx: StorageTransaction, noticeId: string, itemId: string, at: string): void {
	tx.sqlite.prepare("INSERT INTO captain_runtime_notice_deliveries (notice_id, item_id, created_at) VALUES (?, ?, ?)")
		.run(noticeId, itemId, at);
}
