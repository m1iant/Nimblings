import { REMINDER_NOTICE_ID_PREFIX } from "../../core";
import { readOpenFlowRuns, readSnapshotBoundTeammateIds } from "../agents/teammateFlowFacts";
import type { SessionDbHandle } from "../types";

type Source = Pick<SessionDbHandle, "sqlite">;
type Block = { flow_run_id: string; flow_status: string };
export const REMINDER_NOTICE_FLOW_HELD_CODE = "reminder_notice_held_by_flow";
export const REMINDER_NOTICE_FLOW_HELD_MESSAGE = "A reminder notice waits until its bound Flow pauses or ends.";

/** Current binding comes from each running Flow's immutable snapshot, including contract-only refs. */
function boundFlowRun(source: Source, conversationId: string, allowPaused: boolean): Block | undefined {
	const owner = source.sqlite.prepare(`SELECT actor.teammate_id FROM conversations conversation
		JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE conversation.conversation_id=? AND actor.actor_kind='teammate'`).get(conversationId) as { teammate_id: string } | null;
	if (!owner) return undefined;
	for (const flowRun of readOpenFlowRuns(source)) {
		if (allowPaused && flowRun.status === "paused") continue;
		if (readSnapshotBoundTeammateIds(source, flowRun.graph_snapshot_id).includes(owner.teammate_id))
			return { flow_run_id: flowRun.flow_run_id, flow_status: flowRun.status };
	}
	return undefined;
}

/** A bound, unfinished Flow, paused included, prevents accepting a new reminder. Caller identity is checked separately. */
export function readReminderSetFlowRunBlockSync(source: Source, conversationId: string): Block | undefined {
	return boundFlowRun(source, conversationId, false);
}

/** Due reminders keep their fired fact and queued carrier. Only paused/terminal Flows release this delivery gate. */
export function readReminderNoticeFlowRunBlockSync(source: Source, noticeId: string): Block | undefined {
	if (!noticeId.startsWith(REMINDER_NOTICE_ID_PREFIX)) return undefined;
	const reminder = source.sqlite.prepare("SELECT conversation_id FROM reminders WHERE reminder_id=?")
		.get(noticeId.slice(REMINDER_NOTICE_ID_PREFIX.length)) as { conversation_id: string } | null;
	return reminder ? boundFlowRun(source, reminder.conversation_id, true) : undefined;
}

/** Authenticate all reminder members by their delivery records, never by the Item's text or ID prefix. */
export function readReminderCommandFlowRunBlockSync(source: Source, command: { input_item_id?: string | null }): Block | undefined {
	if (!command.input_item_id) return undefined;
	const members = source.sqlite.prepare(`SELECT reminder.conversation_id FROM captain_runtime_notice_deliveries delivery
		JOIN reminders reminder ON delivery.notice_id=? || reminder.reminder_id
		WHERE delivery.item_id=? ORDER BY delivery.delivery_id`).all(REMINDER_NOTICE_ID_PREFIX, command.input_item_id) as Array<{ conversation_id: string }>;
	for (const member of members) {
		const block = boundFlowRun(source, member.conversation_id, true);
		if (block) return block;
	}
	return undefined;
}
