import { conversationReopenSourceHeldSql, readFlowRunNoticeReopenBlockSync } from "../conversations/conversationReopenPolicy";
import { agentNoticeReportedSql } from "../agents/agentSpawnNoticeRule";
import { readCaptainFlowRunWatchSync } from "../flowRuns/flowAttentionFactOwner";
import { conversationDeferredSql, isFlowRunTerminalDeferredSync, KILL_IN_PROGRESS_SQL } from "../sessions/sessionStopDeferral";
import type { SessionDbHandle } from "../types";

/**
 * When a runtime notice is handed over, for each kind of source, as SQL conditions over the caller Turn and the
 * source rows under the aliases the reader passes. Each stage has its own rule and they are not folded into one
 * flag: a notice Turn may be queued only once the caller Turn ended; a still running caller reads its notice inside
 * its own Turn; an idle Teammate is busy with an owed notice whatever its caller's state.
 *
 * Holding back after a Session-wide Stop or Kill (F, K) comes from session-stop-deferral.ts; delivery counting from
 * notice-delivery-owed-sql.ts. The delivery triggers in sqlite/ hold their own copy of the source rule.
 */

const TERMINAL = "('completed','failed','cancelled','interrupted')";

/**
 * A background command's end is reported unless the runtime ended it as a side effect of stopping something larger
 * (ending its Flow, interrupting or killing) or fenced it together with its Turn (diagnostic
 * code ancestor_*). `process` is the `shell_processes` row.
 */
export function shellEndReportedSql(process: string): string {
	return `COALESCE(json_extract(${process}.diagnostics_json, '$.cleanup_reason'), '') NOT IN ('flow_terminal', 'turn_interrupted', 'recovery_cancel', 'session_kill')
		AND COALESCE(json_extract(${process}.diagnostics_json, '$.code'), '') NOT LIKE 'ancestor\\_%' ESCAPE '\\'`;
}

/** The caller Turn ended and the command's end is reported. */
export function shellReportedSql(callerTurn: string, process: string): string {
	return `${callerTurn}.status IN ${TERMINAL}
		AND ${shellEndReportedSql(process)}`;
}

/** A command's end is held back when the command began before the Stop or Kill, or in a Turn it ended. */
function shellDeferralSource(callerTurn: string, processOperation: string) {
	return { createdAtExpr: `${processOperation}.created_at`, startedByTurnExpr: `${callerTurn}.turn_id` };
}

/** A notice Turn may be queued for the command: reported, not held back by a Stop or Kill, no Kill cleaning up. */
export function shellQueueEligibleSql(callerTurn: string, process: string, processOperation: string): string {
	return `${shellReportedSql(callerTurn, process)}
		AND NOT ${shellHeldSql(callerTurn, processOperation)}
		AND NOT ${KILL_IN_PROGRESS_SQL}`;
}

/** SQL: a Stop or Kill holds the command's notice back (the caller's Conversation waits for its next real input). */
export function shellHeldSql(callerTurn: string, processOperation: string): string {
	return `(${shellStopHeldSql(callerTurn, processOperation)} OR ${conversationReopenSourceHeldSql(
		`${callerTurn}.conversation_id`,
		`SELECT MIN(shell_start.event_seq) FROM events shell_start WHERE shell_start.operation_id=${processOperation}.operation_id AND shell_start.event_type='operation.starting'`,
	)})`;
}

/** The Stop/Kill reason alone, for inventory that lists independent blockers. */
export function shellStopHeldSql(callerTurn: string, processOperation: string): string {
	return conversationDeferredSql(`${callerTurn}.conversation_id`, shellDeferralSource(callerTurn, processOperation));
}

/**
 * A fired reminder is reported once the Turn that scheduled it ended. Stopping that Turn does not cancel a reminder
 * (only the session-wide Kill does, in its own transaction), so a fired one is always owed.
 */
export function reminderReportedSql(callerTurn: string): string {
	return `${callerTurn}.status IN ${TERMINAL}`;
}

/** Queue carriers may precede Flow release. Actual inline/application writers separately enforce the bound-Flow gate. */
export function reminderQueueEligibleSql(callerTurn: string, reminder: string): string {
	return `${reminderReportedSql(callerTurn)} AND NOT ${reminderHeldSql(callerTurn, reminder)} AND NOT ${KILL_IN_PROGRESS_SQL}`;
}

/** SQL: only a reminder established before the Stop or Kill (or by a Turn it ended) is held back. */
export function reminderHeldSql(callerTurn: string, reminder: string): string {
	return `(${conversationReopenSourceHeldSql(
		`${callerTurn}.conversation_id`,
		`SELECT MIN(reminder_start.event_seq) FROM events reminder_start WHERE reminder_start.operation_id=${reminder}.reminder_id AND reminder_start.event_type='operation.starting'`,
	)} OR ${reminderStopHeldSql(callerTurn, reminder)})`;
}

export function reminderStopHeldSql(callerTurn: string, reminder: string): string {
	return conversationDeferredSql(`${callerTurn}.conversation_id`, {
		createdAtExpr: `${reminder}.created_at`, startedByTurnExpr: `${callerTurn}.turn_id`,
		createdEventSeqExpr: `(SELECT MIN(reminder_call.event_seq) FROM events reminder_call
		 WHERE reminder_call.operation_id=${reminder}.reminder_id AND reminder_call.event_type='operation.starting')`,
	});
}

/**
 * A background round's end is reported once the Turn that started it ended, unless the round has nothing to report
 * (agent-spawn-notice-rule.ts). `child` is the round's child Turn, `spawn` its `agent_spawns` row.
 */
export function spawnReportedSql(callerTurn: string, child: string): string {
	return `${callerTurn}.status IN ${TERMINAL}
		AND ${agentNoticeReportedSql(child)}`;
}

/** A round's result is held back when the round began before the Stop or Kill, or in a Turn it ended. */
export function spawnHeldSql(callerTurn: string, child: string): string {
	return `(${conversationReopenSourceHeldSql(
		`${callerTurn}.conversation_id`,
		`SELECT MIN(spawn_start.event_seq) FROM agent_spawns reopen_spawn JOIN events spawn_start ON spawn_start.operation_id=reopen_spawn.agent_spawn_id AND spawn_start.event_type='operation.starting' WHERE reopen_spawn.child_turn_id=${child}.turn_id`,
	)} OR ${spawnStopHeldSql(callerTurn, child)})`;
}

export function spawnStopHeldSql(callerTurn: string, child: string): string {
	return conversationDeferredSql(`${callerTurn}.conversation_id`, { createdAtExpr: `${child}.created_at`, startedByTurnExpr: `${callerTurn}.turn_id` });
}

/** A notice may be queued for the round: reported, not held back by a Stop or Kill, no Kill cleaning up. */
export function spawnQueueEligibleSql(callerTurn: string, child: string): string {
	return `${spawnReportedSql(callerTurn, child)}
		AND NOT ${spawnHeldSql(callerTurn, child)}
		AND NOT ${KILL_IN_PROGRESS_SQL}`;
}

type Source = { sqlite: SessionDbHandle["sqlite"] };

/**
 * An owed Flow end may go into a running Captain Turn (and so wakes Captain's wait): no graph.run of Captain waits on the
 * Flow (that call returns the end itself), and no Session-wide Stop or Kill holds it back from Captain's Conversation.
 * Read in that order; with no Captain Conversation there is nothing to hold it back.
 */
export function flowRunEndInTurnEligibleSync(source: Source, captainConversationId: string | undefined, flowRunId: string): boolean {
	if (captainConversationId && readFlowRunNoticeReopenBlockSync(source, flowRunId, captainConversationId)) return false;
	if (readCaptainFlowRunWatchSync(source, flowRunId).live) return false;
	return !(captainConversationId && isFlowRunTerminalDeferredSync(source, captainConversationId, flowRunId));
}

/** An owed Flow end a Session-wide Stop or Kill holds back from Captain until its next real input (and no graph.run waits on it). */
export function flowRunEndHeldSync(source: Source, captainConversationId: string, flowRunId: string): boolean {
	const reopenBlocked = Boolean(readFlowRunNoticeReopenBlockSync(source, flowRunId, captainConversationId));
	return !readCaptainFlowRunWatchSync(source, flowRunId).live && (reopenBlocked || isFlowRunTerminalDeferredSync(source, captainConversationId, flowRunId));
}
