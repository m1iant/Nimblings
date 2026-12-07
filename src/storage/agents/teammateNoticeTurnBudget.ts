import { teammateTaskTurnSql, noticeInputItemSql, noticeTurnSql, realInputTurnSql } from "../conversations/conversationInputBudget";
import type { SessionDbHandle } from "../types";

/**
 * How many automatic Turns a Teammate has used (the segment rule has one definition shared with Captain, see
 * conversation-input-budget.ts).
 *
 * An automatic Turn is a Turn the system opens for the Teammate without a person: a notice Turn the runtime opens from a notice
 * (the result of a background Nimbling or Agent, the end of a background command), or a task that an automatic Turn handed over with
 * agent.spawn (a Teammate's notice Turn, or a task another Teammate handed over, handing it on). A Teammate gets at most 24 of them after the last real input to it. Past that it does not open another notice
 * Turn: the notices stay owed, the Teammate stays busy (kind notice_turn_limit), and an automatic Turn's spawn onto it is refused
 * (agent_spawn_teammate_budget; agent-spawn.ts), so two Teammates cannot hand each other work forever with nobody
 * taking part. The next real input (a person's message, a task from Captain) starts a new count. This is not a Session Pause and holds nothing else back.
 *
 * Nothing is stored for this: the count is read from the Teammate's conversation every time, so it survives a restart
 * and cannot drift.
 *  - The count starts after the newest real input: the newest Turn made from a person's or Captain's input (a chat message, a
 *    queued message once applied, a task handed over by Captain or by a Turn a person started). A message that is only queued does not start it, withdrawing or editing one
 *    changes nothing; a Guide, a questionnaire answer, a node visit, an automatic task and a notice never start one. The source is never read from
 *    the text or an id: a notice is the Item a delivery record points to.
 *  - Used = the notice Turns after that point (also when one was interrupted, the count is not given back) plus notices still
 *    queued and not yet started. A queued notice the user cancelled is no longer queued and does not count. A notice shown inside
 *    a running Turn is not an input and uses none of the 24.
 */
export const TEAMMATE_NOTICE_TURN_LIMIT = 24;

export type TeammateNoticeTurnBudget = {
	conversation_id: string;
	used: number;
	limit: number;
	reached: boolean;
};

const BUDGET_SQL = `
	SELECT
	  (SELECT COUNT(*) FROM turns notice_turn
	   WHERE notice_turn.conversation_id=@conversation
	     AND (${noticeTurnSql("notice_turn")} OR (notice_turn.retry_of_turn_id IS NULL AND ${teammateTaskTurnSql("notice_turn")}))
	     AND notice_turn.turn_ordinal > COALESCE((
	       SELECT MAX(real_turn.turn_ordinal) FROM turns real_turn
	       WHERE real_turn.conversation_id=@conversation AND ${realInputTurnSql("real_turn")}), 0))
	  + (SELECT COUNT(*) FROM commands command
	     WHERE command.queue_scope='conversation:' || @conversation AND command.status='queued'
	       AND command.command_type IN ('ainode.send_message','steer.retarget_as_queue')
	       AND ${noticeInputItemSql("command.input_item_id")}) AS used
`;

export function readTeammateNoticeTurnBudgetSync(
	source: { sqlite: SessionDbHandle["sqlite"] },
	conversationId: string,
): TeammateNoticeTurnBudget {
	const row = source.sqlite.prepare(BUDGET_SQL).get({ conversation: conversationId }) as { used: number };
	return {
		conversation_id: conversationId,
		used: row.used,
		limit: TEAMMATE_NOTICE_TURN_LIMIT,
		reached: row.used >= TEAMMATE_NOTICE_TURN_LIMIT,
	};
}
