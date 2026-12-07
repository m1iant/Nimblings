import type { SessionDbHandle } from "../../../../storage";
import { noticeCallerSql, shellNoticeSourceSql } from "../../../../storage/notices/runtimeNoticeSources";

/**
 * How many runtime notices the database owes a source for: the background shell commands of Captain or of a named Teammate outside any
 * graph node that have a managed process, plus the reminders of such callers. There is no table of sources; this counts what the rule
 * in storage/runtime-notice-sources.ts reads.
 */
export function countNoticeSources(db: Pick<SessionDbHandle, "sqlite">): number {
	const shell = db.sqlite.prepare(`
		SELECT COUNT(*) AS n FROM tool_invocations tool
		JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
		JOIN shell_processes process ON process.origin_tool_invocation_id=tool.tool_invocation_id
		WHERE ${shellNoticeSourceSql({ tool: "tool", callItem: "call_item", callerTurn: "caller", callerActor: "caller_actor" })}
	`).get() as { n: number };
	const reminders = db.sqlite.prepare(`
		SELECT COUNT(*) AS n FROM reminders reminder
		JOIN tool_invocations tool ON tool.tool_invocation_id=reminder.reminder_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
		WHERE ${noticeCallerSql("caller", "caller_actor")}
	`).get() as { n: number };
	return shell.n + reminders.n;
}
