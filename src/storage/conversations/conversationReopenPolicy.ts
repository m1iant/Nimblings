import { REMINDER_NOTICE_ID_SQL } from "../../core";
import type { CommandRecord } from "../commands/commandTypes";
import { noticeOwedSql, RUNTIME_NOTICE_DELIVERIES } from "../notices/noticeDeliveryOwedSql";
import { reminderNoticeIdSql, shellNoticeIdSql } from "../notices/runtimeNoticeSources";
import { isNoticeInputItemSync } from "./conversationInputBudget";
import { userOpeningTurnSql } from "./conversationUserOpening";
import { readUnresolvedRetryableTurnIdSync, unresolvedRetryableTurnsSql } from "./namedAgentTurn";
import type { StorageTransaction } from "../types";

type Source = Pick<StorageTransaction, "sqlite">;

export type ConversationReopenBarrierFact = {
	epoch_id: string;
	opened_event_seq: number;
	closing: boolean;
};

export type ReopenNoticeSource = {
	kind: "shell" | "reminder" | "spawn" | "flow";
	source_id: string;
	conversation_id: string;
	established_event_seq: number;
};

function conversationReopenBarrierBodySql(conversationExpr: string): string {
	return `FROM session_runtime_epochs current_epoch
 JOIN conversations reopen_conversation ON reopen_conversation.conversation_id=${conversationExpr}
 JOIN events created ON created.subject_kind='conversation' AND created.subject_id=reopen_conversation.conversation_id AND created.event_type='conversation.created'
 WHERE current_epoch.ended_event_seq IS NULL AND (current_epoch.close_started_event_seq IS NOT NULL OR (created.event_seq<current_epoch.opened_event_seq
 AND EXISTS(SELECT 1 FROM session_runtime_epochs previous_epoch WHERE previous_epoch.opened_event_seq<current_epoch.opened_event_seq)
 AND NOT EXISTS(SELECT 1 FROM reopen_report_handoffs handoff WHERE handoff.conversation_id=reopen_conversation.conversation_id AND handoff.execution_epoch_id=current_epoch.epoch_id)
 AND NOT EXISTS(SELECT 1 FROM turns opener WHERE opener.conversation_id=reopen_conversation.conversation_id
 AND opener.ready_event_seq>current_epoch.opened_event_seq AND ${userOpeningTurnSql("opener", "current_epoch.opened_event_seq")})))`;
}

/** Derived in the writer's snapshot: no mutable/open-gate flag can race application. */
export function conversationReopenPendingSql(conversationExpr: string): string {
	return `EXISTS(SELECT 1 ${conversationReopenBarrierBodySql(conversationExpr)})`;
}

export function isConversationReopenNoticePendingSync(source: Source, conversationId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 WHERE ${conversationReopenPendingSql("?")}`).get(conversationId));
}

export function readConversationReopenBarrierSync(source: Source, conversationId: string): ConversationReopenBarrierFact | undefined {
	const row = source.sqlite.prepare(`
		SELECT current_epoch.epoch_id, current_epoch.opened_event_seq,
		       CASE WHEN current_epoch.close_started_event_seq IS NOT NULL THEN 1 ELSE 0 END AS closing
		${conversationReopenBarrierBodySql("?")}
		LIMIT 1
	`).get(conversationId) as { epoch_id: string; opened_event_seq: number; closing: number } | undefined;
	return row ? { epoch_id: row.epoch_id, opened_event_seq: row.opened_event_seq, closing: row.closing === 1 } : undefined;
}

export function conversationReopenSourceHeldSql(conversationExpr: string, establishedEventSeqExpr: string): string {
	return `EXISTS(SELECT 1 FROM session_runtime_epochs current_epoch
 JOIN conversations reopen_conversation ON reopen_conversation.conversation_id=${conversationExpr}
 JOIN events created ON created.subject_kind='conversation' AND created.subject_id=reopen_conversation.conversation_id AND created.event_type='conversation.created'
 WHERE current_epoch.ended_event_seq IS NULL AND (current_epoch.close_started_event_seq IS NOT NULL OR (created.event_seq<current_epoch.opened_event_seq
 AND EXISTS(SELECT 1 FROM session_runtime_epochs previous_epoch WHERE previous_epoch.opened_event_seq<current_epoch.opened_event_seq)
 AND NOT EXISTS(SELECT 1 FROM reopen_report_handoffs handoff WHERE handoff.conversation_id=reopen_conversation.conversation_id AND handoff.execution_epoch_id=current_epoch.epoch_id)
 AND NOT EXISTS(SELECT 1 FROM turns opener WHERE opener.conversation_id=reopen_conversation.conversation_id
 AND opener.ready_event_seq>current_epoch.opened_event_seq AND ${userOpeningTurnSql("opener", "current_epoch.opened_event_seq")})
 AND (COALESCE((${establishedEventSeqExpr}), 0) <= current_epoch.opened_event_seq
 OR EXISTS(SELECT 1 FROM ${unresolvedRetryableTurnsSql("reopen_conversation.conversation_id")})))))`;
}

export function readNoticeSourceReopenBlockSync(source: Source, notice: ReopenNoticeSource): ConversationReopenBarrierFact | undefined {
	const barrier = readConversationReopenBarrierSync(source, notice.conversation_id);
	if (!barrier) return undefined;
	if (barrier.closing) return barrier;
	if (notice.established_event_seq <= barrier.opened_event_seq) return barrier;
	if (readUnresolvedRetryableTurnIdSync(source, notice.conversation_id)) return barrier;
	return undefined;
}

export function readRuntimeNoticeReopenBlockSync(source: Source, noticeId: string): ConversationReopenBarrierFact | undefined {
	const notice = source.sqlite.prepare(`
		SELECT 'shell' AS kind, process.process_ref AS source_id, caller.conversation_id, started.event_seq AS established_event_seq
		FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		JOIN shell_processes process ON process.origin_tool_invocation_id=tool.tool_invocation_id
		JOIN events started ON started.operation_id=process.process_ref AND started.event_type='operation.starting'
		WHERE ${shellNoticeIdSql("tool")}=@notice
		UNION ALL
		SELECT 'reminder', reminder.reminder_id, reminder.conversation_id, started.event_seq
		FROM reminders reminder
		JOIN events started ON started.operation_id=reminder.reminder_id AND started.event_type='operation.starting'
		WHERE ${reminderNoticeIdSql("reminder")}=@notice
	`).get({ notice: noticeId }) as ReopenNoticeSource | null;
	return notice ? readNoticeSourceReopenBlockSync(source, notice) : undefined;
}

export function readAgentSpawnNoticeReopenBlockSync(source: Source, agentSpawnId: string): ConversationReopenBarrierFact | undefined {
	const notice = source.sqlite.prepare(`
		SELECT 'spawn' AS kind, spawn.agent_spawn_id AS source_id, caller.conversation_id, started.event_seq AS established_event_seq
		FROM agent_spawns spawn
		JOIN events started ON started.operation_id=spawn.agent_spawn_id AND started.event_type='operation.starting'
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns caller ON caller.turn_id=call.turn_id
		WHERE spawn.agent_spawn_id=?
	`).get(agentSpawnId) as ReopenNoticeSource | undefined;
	return notice ? readNoticeSourceReopenBlockSync(source, notice) : undefined;
}

export function readFlowRunNoticeReopenBlockSync(
	source: Source,
	flowRunId: string,
	conversationId: string,
): ConversationReopenBarrierFact | undefined {
	const row = source.sqlite.prepare(`
		SELECT MAX(event_seq) AS established_event_seq
		FROM events
		WHERE subject_kind = 'flow_run'
		  AND subject_id = ?
		  AND event_type IN ('flow_run.created', 'flow_run.continued')
	`).get(flowRunId) as { established_event_seq: number | null } | undefined;
	return readNoticeSourceReopenBlockSync(source, {
		kind: "flow",
		source_id: flowRunId,
		conversation_id: conversationId,
		established_event_seq: row?.established_event_seq ?? 0,
	});
}

export function readNoticeCommandReopenBlockSync(
	source: Source,
	command: Pick<CommandRecord, "input_item_id">,
): ConversationReopenBarrierFact | undefined {
	if (!command.input_item_id) return undefined;
	const runtime = source.sqlite.prepare(`SELECT notice_id FROM captain_runtime_notice_deliveries WHERE item_id=? ORDER BY delivery_id`)
		.all(command.input_item_id) as Array<{ notice_id: string }>;
	for (const row of runtime) {
		const block = readRuntimeNoticeReopenBlockSync(source, row.notice_id);
		if (block) return block;
	}
	const spawns = source.sqlite.prepare(`SELECT agent_spawn_id FROM agent_spawn_deliveries WHERE item_id=? ORDER BY delivery_id`)
		.all(command.input_item_id) as Array<{ agent_spawn_id: string }>;
	for (const row of spawns) {
		const block = readAgentSpawnNoticeReopenBlockSync(source, row.agent_spawn_id);
		if (block) return block;
	}
	const flows = source.sqlite.prepare(`
		SELECT delivery.flow_run_id, item.conversation_id
		FROM captain_flow_terminal_deliveries delivery
		JOIN conversation_items item ON item.item_id=delivery.item_id
		WHERE delivery.item_id=?
		ORDER BY delivery.delivery_id
	`).all(command.input_item_id) as Array<{ flow_run_id: string; conversation_id: string }>;
	for (const row of flows) {
		const block = readFlowRunNoticeReopenBlockSync(source, row.flow_run_id, row.conversation_id);
		if (block) return block;
	}
	return undefined;
}
/** The added inline path belongs only to a real opening after a host restart.
 * Ordinary Stop/Kill follow-ups retain their existing notice/summary ordering. */
export function reopenedNoticeSourceInTurnSql(caller: string, turnExpr: string, owedAtOpeningSql: string, owedAtHandBackSql: string): string {
	return `EXISTS(SELECT 1 FROM session_runtime_epochs inline_epoch JOIN turns opener ON opener.turn_id=${turnExpr}
 WHERE inline_epoch.ended_event_seq IS NULL AND inline_epoch.close_started_event_seq IS NULL
 AND EXISTS(SELECT 1 FROM session_runtime_epochs previous_epoch WHERE previous_epoch.opened_event_seq<inline_epoch.opened_event_seq)
 AND ${caller}.conversation_id=opener.conversation_id
 AND EXISTS(SELECT 1 FROM events source_ready WHERE source_ready.subject_kind='turn' AND source_ready.subject_id=${caller}.turn_id
 AND source_ready.event_type='turn.ready' AND source_ready.event_seq<inline_epoch.opened_event_seq)
 AND opener.ready_event_seq>inline_epoch.opened_event_seq AND (${userOpeningTurnSql("opener", "inline_epoch.opened_event_seq", owedAtOpeningSql)}
 OR (opener.node_run_id IS NULL AND EXISTS(SELECT 1 FROM reopen_report_handoffs handoff
 WHERE handoff.execution_epoch_id=inline_epoch.epoch_id AND handoff.conversation_id=opener.conversation_id
 AND handoff.after_event_seq<opener.ready_event_seq AND (${owedAtHandBackSql})))))`;
}

/** Reminder outcomes have no timeline Event. Freeze the actually owed fired members in the application Event,
 * before any later timer fires; timestamps cannot distinguish two facts in the same millisecond. */
export function reopenReminderSnapshotInTx(source: Pick<StorageTransaction, "sqlite">, turnId: string | undefined): { reopen_fired_reminder_ids?: string[] } {
	if (!turnId) return {};
	const turn = source.sqlite.prepare("SELECT conversation_id,input_item_id,retry_of_turn_id FROM turns WHERE turn_id=? AND node_run_id IS NULL").get(turnId) as { conversation_id: string; input_item_id: string; retry_of_turn_id: string | null } | undefined;
	if (!turn) return {};
	if (!turn.retry_of_turn_id && isNoticeInputItemSync(source, turn.input_item_id)) return {};
	return reopenConversationReminderSnapshotInTx(source, turn.conversation_id);
}
/** Capture before Run now applies its selected Send, which can itself open the gate. */
export function reopenConversationReminderSnapshotInTx(source: Pick<StorageTransaction, "sqlite">, conversationId: string): { reopen_fired_reminder_ids?: string[] } {
	if (!isConversationReopenNoticePendingSync(source, conversationId)) return {};
	return { reopen_fired_reminder_ids: (source.sqlite.prepare(`SELECT reminder.reminder_id FROM reminders reminder
	 WHERE reminder.conversation_id=? AND reminder.outcome='fired'
	 AND ${noticeOwedSql(RUNTIME_NOTICE_DELIVERIES, REMINDER_NOTICE_ID_SQL("reminder.reminder_id"))}
	 ORDER BY reminder.due_at,reminder.reminder_id`).all(conversationId) as Array<{ reminder_id: string }>).map(row => row.reminder_id) };
}
