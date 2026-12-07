import { REMINDER_NOTICE_ID_SQL } from "../../core";
import { noticeOwedSql, RUNTIME_NOTICE_DELIVERIES } from "../notices/noticeDeliveryOwedSql";
import { isNoticeInputItemSync, noticeInputItemSql } from "./conversationInputBudget";
import { userOpeningTurnSql } from "./conversationUserOpening";
import type { StorageTransaction } from "../types";
/** Derived in the writer's snapshot: no mutable/open-gate flag can race application. */
export function conversationReopenPendingSql(conversationExpr: string): string {
	return `EXISTS(SELECT 1 FROM session_runtime_epochs current_epoch
 JOIN conversations reopen_conversation ON reopen_conversation.conversation_id=${conversationExpr}
 JOIN events created ON created.subject_kind='conversation' AND created.subject_id=reopen_conversation.conversation_id AND created.event_type='conversation.created'
 WHERE current_epoch.ended_event_seq IS NULL AND (current_epoch.close_started_event_seq IS NOT NULL OR (created.event_seq<current_epoch.opened_event_seq
 AND EXISTS(SELECT 1 FROM session_runtime_epochs previous_epoch WHERE previous_epoch.opened_event_seq<current_epoch.opened_event_seq)
	 AND NOT EXISTS(SELECT 1 FROM reopen_report_handoffs handoff WHERE handoff.conversation_id=reopen_conversation.conversation_id AND handoff.execution_epoch_id=current_epoch.epoch_id)
 AND NOT EXISTS(SELECT 1 FROM turns opener WHERE opener.conversation_id=reopen_conversation.conversation_id
 AND opener.ready_event_seq>current_epoch.opened_event_seq AND ${userOpeningTurnSql("opener", "current_epoch.opened_event_seq")}))))`;
}
export function isConversationReopenNoticePendingSync(source: Pick<StorageTransaction, "sqlite">, conversationId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 WHERE ${conversationReopenPendingSql("?")}`).get(conversationId));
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
