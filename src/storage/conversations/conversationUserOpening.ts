import { noticeInputItemSql } from "./conversationInputBudget";

/** An applied user command opens a conversation; assignments and automatic work do not.
 * The caller keeps its ready-event watermark. Reopen additionally requires a new application event,
 * optionally with the source already owed there; Interrupt deliberately has no application watermark. */
export function userOpeningTurnSql(turn: string, appliedAfterEventSeq?: string, owedAtOpeningSql?: string): string {
	return `(${turn}.node_run_id IS NULL AND EXISTS(SELECT 1 FROM commands opening_command
 WHERE opening_command.status='applied' AND opening_command.applied_turn_id=${turn}.turn_id
 AND opening_command.target_conversation_id=${turn}.conversation_id${appliedAfterEventSeq === undefined ? "" : `
 AND EXISTS(SELECT 1 FROM events applied WHERE applied.subject_kind='command' AND applied.subject_id=opening_command.command_id
 AND applied.event_type='command.applied' AND applied.event_seq>${appliedAfterEventSeq}${owedAtOpeningSql ? ` AND (${owedAtOpeningSql})` : ""})`}
 AND (((opening_command.command_type='turn.retry_interrupted' OR (opening_command.command_type='captain.send_message' AND opening_command.captain_pending_choice='resume_with_report')) AND opening_command.target_turn_id=${turn}.retry_of_turn_id)
 OR (opening_command.command_type IN ('captain.send_message','ainode.send_message','steer.retarget_as_queue','turn.interrupt_and_run','queue.item.run_now')
 AND ${turn}.retry_of_turn_id IS NULL AND opening_command.input_item_id=${turn}.input_item_id
 AND NOT ${noticeInputItemSql(`${turn}.input_item_id`)}))))`;
}
