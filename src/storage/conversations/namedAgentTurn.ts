import { nimblingDirectChatParentSql } from "../agents/directChatParent";
import type { SessionDbHandle } from "../types";

/**
 * The Turns of a named Agent that talks with the user outside any Graph node: Captain's, and Teammate/Nimbling direct chat Turns (and the
 * retry Turns made from them). Such a Turn can be resumed after a restart cut it off. A Teammate's Turn made for a node of a Graph or
 * made by an agent.spawn call (a delegated task) is not one: those belong to their Flow or to their spawn.
 *
 * One definition for the SQL that selects them and for the one-Turn question, so that recovery, the retry qualification, the schema
 * and the page agree on who may be resumed.
 */
export function namedAgentTurnSql(turn: string, actor: string): string {
	return `(${actor}.actor_kind = 'captain' OR (
	  ((${actor}.actor_kind = 'teammate' AND ${actor}.teammate_id IS NOT NULL AND ${turn}.parent_turn_id IS NULL)
	    OR (${actor}.actor_kind = 'nimbling' AND ${turn}.parent_turn_id IS ${nimblingDirectChatParentSql(`${turn}.conversation_id`, `${turn}.actor_id`)}))
	  AND ${turn}.node_run_id IS NULL
	  AND NOT EXISTS (SELECT 1 FROM agent_spawns named_spawn WHERE named_spawn.child_turn_id = ${turn}.turn_id)
	))`;
}

export function isNamedAgentTurnSync(source: { sqlite: SessionDbHandle["sqlite"] }, turnId: string): boolean {
	return Boolean(source.sqlite.prepare(`
		SELECT 1 FROM turns turn_row JOIN actors actor ON actor.actor_id = turn_row.actor_id
		WHERE turn_row.turn_id = ? AND ${namedAgentTurnSql("turn_row", "actor")}
	`).get(turnId));
}

/**
 * SQL (the FROM and WHERE of a query, aliases `interrupted` and `retryable`): the interrupted Turns of the Conversation
 * `conversationExpr` that are marked retryable and not retried yet. A message queued behind one waits for Resume. Only a
 * named Agent's Turn can carry the mark (the schema), so no further check of the owner is needed. The schema trigger
 * that stops such a message from being applied holds its own copy of this rule.
 */
export function unresolvedRetryableTurnsSql(conversationExpr: string): string {
	return `turns interrupted
		JOIN events retryable
		  ON retryable.event_type='turn.interrupted_retryable'
		 AND retryable.subject_kind='turn'
		 AND retryable.subject_id=interrupted.turn_id
		WHERE interrupted.conversation_id=${conversationExpr}
		  AND interrupted.status='interrupted'
		  AND NOT EXISTS (
		    SELECT 1 FROM events retried
		    WHERE retried.event_type IN ('turn.interrupted_retried','turn.interrupted_abandoned')
		      AND retried.subject_kind='turn'
		      AND retried.subject_id=interrupted.turn_id
		      AND retried.caused_by_event_seq=retryable.event_seq
		  )`;
}

/** The latest unresolved retryable Turn of the Conversation: the one Resume the Conversation waits for. */
export function readUnresolvedRetryableTurnIdSync(source: { sqlite: SessionDbHandle["sqlite"] }, conversationId: string): string | undefined {
	const row = source.sqlite.prepare(`
		SELECT interrupted.turn_id AS turn_id
		FROM ${unresolvedRetryableTurnsSql("?")}
		ORDER BY retryable.event_seq DESC LIMIT 1
	`).get(conversationId) as { turn_id: string } | undefined;
	return row?.turn_id;
}

/** The one retry Turn an applied Resume command made from its source Turn, if there is one. */
export function readExactRetryChildTurnIdSync(source: { sqlite: SessionDbHandle["sqlite"] }, commandId: string, sourceTurnId: string): string | undefined {
	const row = source.sqlite.prepare(`
		SELECT child.turn_id
		FROM commands command JOIN turns child ON child.turn_id = command.applied_turn_id
		WHERE command.command_id = ? AND command.command_type = 'turn.retry_interrupted' AND command.status = 'applied'
		  AND command.target_turn_id = ? AND child.retry_of_turn_id = command.target_turn_id
	`).get(commandId, sourceTurnId) as { turn_id: string } | undefined;
	return row?.turn_id;
}
