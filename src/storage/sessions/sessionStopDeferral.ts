import { MAX_NOTICE_DELIVERIES, noticeCarrierCountsSql } from "../sqlite/schema/schemaNoticeCarrier";
import type { SessionDbHandle } from "../types";

/**
 * Which Conversations a Session-wide Stop or Kill holds back. The notices of such a
 * Conversation are not queued as a notice Turn, and do not make its Teammate busy, until the action's summary has reached it: it
 * waits for its next real input or explicit Resume, whose Turn delivers the summary first. A notice Turn that opens meanwhile (the end of a Flow the person
 * started after the Stop) reads the summary only as a Reminder Item and writes no delivery row, so it neither lifts the hold nor uses up one of
 * the three deliveries (session-stop-fact-owner.ts, attachStopSummaryInTx).
 *
 * A Conversation is held back by an action while it is one of the action's receivers and
 *  - no delivery of the action's summary to it still counts (the summary Item still reaches its model requests), and
 *  - fewer than three deliveries were made (a summary carrier that keeps failing before the model answers does not hold the
 *    Conversation back for ever).
 * It is the rule of the summary delivery triggers (`noticeCarrierCountsSql` and the same limit of three), so a scan and a
 * trigger cannot disagree. This file reads only; it imports no owner, so every notice scan can use it.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

/**
 * SQL condition: the Conversation `conversationExpr` is held back by some Stop or Kill that has not yet reached it with its summary.
 * Without `source` this reads the Conversation's pending summary, regardless of a particular notice source.
 * With `source` only a notice whose source existed before the action is held: see `DeferralSource`.
 */
export function conversationDeferredSql(conversationExpr: string, source?: DeferralSource): string {
	return `EXISTS (${pendingReceiverSql(conversationExpr, source)})`;
}

/**
 * What a held-back notice is about, as SQL expressions of the scan that reads it. A Stop or Kill holds back only what already existed
 * when it was pressed: the source's creation is not after the action's `requested_at`, or the Turn that began it is one the action
 * ended (`scope_json.turn_ids`). Reminders additionally pass their establishing call event: new actions use their transaction watermark,
 * older actions retain the time comparison. What began later (a Flow the person started on the page, a command or a Nimbling of a Turn made after
 * it) is told as usual, and obeys a Pause or a hold like any notice.
 */
export type DeferralSource = {
	/** When the source (the command, the background round, the Flow) was created. */
	createdAtExpr: string;
	/** The Turn that began it, when it has one. */
	startedByTurnExpr?: string;
	/** Reminder's establishing call event. New actions compare it with their transaction watermark, including equal timestamps. */
	createdEventSeqExpr?: string;
};

/**
 * SQL condition: a Kill is under way, that is, one whose cleanup has not written its completion step. It holds off every new start
 * and every notice scan (a notice Turn is a new start); a Stop never does. A plain condition, usable in any scan.
 */
export const KILL_IN_PROGRESS_SQL = `EXISTS (SELECT 1 FROM session_stop_actions running_kill WHERE ${killInProgressCondition("running_kill")})`;

/** The one definition of "a Kill is under way" for the action row `alias`: a Kill without a completion step. Every scan, the reminders' timer and the admission share it. */
function killInProgressCondition(alias: string): string {
	return `${alias}.kind = 'kill'
		AND NOT EXISTS (SELECT 1 FROM session_stop_action_steps finished WHERE finished.stop_action_id = ${alias}.stop_action_id AND finished.step_key = 'complete')`;
}

/** The Kill whose completion step is not written yet (so new starts are held off), or null. */
export function readSessionKillInProgressSync(source: Source): { stop_action_id: string; client_command_id: string; requested_at: string } | null {
	return (source.sqlite.prepare(`
		SELECT running.stop_action_id, running.client_command_id, running.requested_at FROM session_stop_actions running
		WHERE ${killInProgressCondition("running")}
		ORDER BY running.rowid LIMIT 1
	`).get() as { stop_action_id: string; client_command_id: string; requested_at: string } | null) ?? null;
}

/** The receiver rows of an action that still owes its summary to the Conversation `conversationExpr` (and, with `source`, whose notice the action holds back). */
function pendingReceiverSql(conversationExpr: string, source?: DeferralSource): string {
	const before = source === undefined ? "" : `
		  AND (${sourceBeforeActionSql(source)}${source.startedByTurnExpr === undefined ? "" : `
		       OR EXISTS (SELECT 1 FROM json_each(pending_action.scope_json, '$.turn_ids') ended_turn WHERE ended_turn.value = ${source.startedByTurnExpr})`})`;
	return `SELECT 1 FROM session_stop_action_receivers pending_receiver
		JOIN session_stop_actions pending_action ON pending_action.stop_action_id = pending_receiver.stop_action_id
		WHERE pending_receiver.conversation_id = ${conversationExpr}
		  AND NOT EXISTS (
		    SELECT 1 FROM session_stop_summary_deliveries counted
		    WHERE counted.stop_action_id = pending_receiver.stop_action_id AND counted.conversation_id = pending_receiver.conversation_id
		      AND ${noticeCarrierCountsSql("counted.item_id")})
		  AND (SELECT COUNT(*) FROM session_stop_summary_deliveries given
		       WHERE given.stop_action_id = pending_receiver.stop_action_id AND given.conversation_id = pending_receiver.conversation_id) < ${MAX_NOTICE_DELIVERIES}${before}`;
}

function sourceBeforeActionSql(source: DeferralSource): string {
	if (source.createdEventSeqExpr === undefined) return `${source.createdAtExpr} <= pending_action.requested_at`;
	// A missing establishing event does not prove a source is newer. Valid reminder writers always record that event.
	return `CASE WHEN json_type(pending_action.scope_json, '$.source_event_seq_watermark') = 'integer'
		       THEN COALESCE(${source.createdEventSeqExpr} <= json_extract(pending_action.scope_json, '$.source_event_seq_watermark'), 1)
		       ELSE ${source.createdAtExpr} <= pending_action.requested_at END`;
}

/** Whether the Conversation is held back, whatever the source of its notices (see the file comment). */
export function isConversationDeferredSync(source: Source, conversationId: string): boolean {
	return Boolean(source.sqlite.prepare(`SELECT 1 WHERE ${conversationDeferredSql("?")}`).get(conversationId));
}

/** Whether a Flow's end is held back from the Conversation: the Flow was created before the action asked. */
export function isFlowRunTerminalDeferredSync(source: Source, conversationId: string, flowRunId: string): boolean {
	return Boolean(source.sqlite.prepare(`
		SELECT 1 FROM flow_runs deferred_flow WHERE deferred_flow.flow_run_id = @flow AND ${conversationDeferredSql("@conversation", { createdAtExpr: "deferred_flow.created_at" })}
	`).get({ flow: flowRunId, conversation: conversationId }));
}

/** The actions that still owe their summary to the Conversation, oldest first (the order they were asked in). */
export function pendingStopSummaryActionIdsSync(source: Source, conversationId: string): string[] {
	return (source.sqlite.prepare(`
		SELECT pending_receiver.stop_action_id AS stop_action_id
		FROM session_stop_action_receivers pending_receiver
		JOIN session_stop_actions action ON action.stop_action_id = pending_receiver.stop_action_id
		WHERE pending_receiver.conversation_id = ?
		  AND NOT EXISTS (
		    SELECT 1 FROM session_stop_summary_deliveries counted
		    WHERE counted.stop_action_id = pending_receiver.stop_action_id AND counted.conversation_id = pending_receiver.conversation_id
		      AND ${noticeCarrierCountsSql("counted.item_id")})
		  AND (SELECT COUNT(*) FROM session_stop_summary_deliveries given
		       WHERE given.stop_action_id = pending_receiver.stop_action_id AND given.conversation_id = pending_receiver.conversation_id) < ${MAX_NOTICE_DELIVERIES}
		ORDER BY action.requested_at, action.rowid
	`).all(conversationId) as Array<{ stop_action_id: string }>).map((row) => row.stop_action_id);
}
