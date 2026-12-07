import { SHELL_EXIT_NOTICE_ID_SQL, shellBackgroundCallSql, REMINDER_NOTICE_ID_SQL } from "../../core";

/**
 * What makes a call the source of a runtime notice. There is no table of sources: a notice id names the call it reports
 * (shell_exit_ followed by the tool invocation id, reminder_ followed by the reminder id), and the call and its process (or reminder) are the facts.
 *
 *  - A background `shell.exec` call of Captain, or of a named Teammate outside any graph node, that has a managed process is told when the
 *    process ends. "Background" is the recorded call's mode, or a move to the background (tool_invocation_detachments).
 *  - A reminder (reminder) of Captain or of such a Teammate is told when it fires.
 *
 * The delivery trigger (sqlite/schemaRuntimeNotices.ts) holds the same rule; the SQL here is for the reads.
 */

/** Who may be told, by owner kind: Captain, or a named Teammate outside any graph node (its own Turn has no node). */
export function noticeOwnerSql(kind: "captain" | "teammate", callerTurn: string, callerActor: string): string {
	return kind === "captain"
		? `${callerActor}.actor_kind='captain'`
		: `${callerActor}.actor_kind='teammate' AND ${callerActor}.teammate_id IS NOT NULL AND ${callerTurn}.node_run_id IS NULL`;
}

/** Who may be told: Captain, or a named Teammate outside any graph node. */
export function noticeCallerSql(callerTurn: string, callerActor: string): string {
	return `(${noticeOwnerSql("captain", callerTurn, callerActor)} OR (${noticeOwnerSql("teammate", callerTurn, callerActor)}))`;
}

/**
 * The condition that a `tool_invocations` row is a background shell command whose end is told to its caller. Needs the call Item,
 * the caller's Turn and its Actor in the query under the given aliases (an inner join to the call Item: a direct invocation has none).
 */
export function shellNoticeSourceSql(names: { tool: string; callItem: string; callerTurn: string; callerActor: string }): string {
	return `(${names.tool}.tool_id='tool:shell.exec' AND ${noticeCallerSql(names.callerTurn, names.callerActor)}`
		+ ` AND ${shellBackgroundCallSql(names.callItem, names.tool)})`;
}

/** The notice id of the background command a `tool_invocations` row (alias `tool`) started. */
export const shellNoticeIdSql = (tool: string): string => SHELL_EXIT_NOTICE_ID_SQL(`${tool}.tool_invocation_id`);

/** The notice id of the reminder of a `reminders` row (alias `reminder`). */
export const reminderNoticeIdSql = (reminder: string): string => REMINDER_NOTICE_ID_SQL(`${reminder}.reminder_id`);
