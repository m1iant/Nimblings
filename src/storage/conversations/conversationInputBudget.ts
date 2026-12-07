import type { SessionDbHandle } from "../types";

/**
 * Where a budget segment starts. Two budgets count what happens after
 * the last real input to a conversation: the Teammate's 24 notice Turns and Captain's reminder chain. Both use this one definition.
 *
 * A REAL INPUT is a Turn that was made (the input was applied, it began being processed) from an input of a person or of Captain, in
 * this conversation. A task that an automatic Turn handed over (an agent.spawn from a Teammate's notice Turn, or from a task another
 * Teammate handed over) is neither: it is the system working on its own, so it is not a real input, it does not start a new segment,
 * and it is not a person's consent; it is counted with the automatic Turns of the segment (teammate-notice-turn-budget.ts). A task
 * from a Turn a person or Captain started, and every task from Captain, is a real input as before. So:
 *  - a message that is only queued is not one, withdrawing it does not move the segment back, and editing a queued message changes
 *    nothing (it is not applied until a Turn exists);
 *  - a Guide into a running Turn, an answer to a questionnaire and a node visit (a Turn of a NodeRun) are not one; neither is the
 *    retry of a Turn (the same input again), and a notice never is (the notice itself must not reset the budget it is counted in);
 *  - a notice is known by the delivery record that points at its Item (spawn, runtime notice, Flow end); never by the Item's own id or its text. A direct chat message to a
 *    Teammate is a real input like any other Turn: it needs no id.
 *
 * Nothing is stored: it is read from the conversation every time, so a restart cannot change it.
 */

/** SQL: the Item `itemExpr` is the input of a runtime notice. */
export function noticeInputItemSql(itemExpr: string): string {
	return `(EXISTS (SELECT 1 FROM agent_spawn_deliveries delivery WHERE delivery.item_id = ${itemExpr})
		OR EXISTS (SELECT 1 FROM captain_runtime_notice_deliveries delivery WHERE delivery.item_id = ${itemExpr})
		OR EXISTS (SELECT 1 FROM captain_flow_terminal_deliveries delivery WHERE delivery.item_id = ${itemExpr}))`;
}

/** Whether the Item is the input or the text of a runtime notice: the one judgement every reader uses (the delivery records, never the Item's id or text). */
export function isNoticeInputItemSync(source: { sqlite: SessionDbHandle["sqlite"] }, itemId: string | null | undefined): boolean {
	if (!itemId) return false;
	const row = source.sqlite.prepare(`SELECT ${noticeInputItemSql("@item")} AS notice`).get({ item: itemId }) as { notice: number };
	return row.notice === 1;
}

/** SQL: the Turn aliased `turn` is a notice Turn the runtime opened (not a retry of an earlier one). */
export function noticeTurnSql(turn: string): string {
	return `(${turn}.retry_of_turn_id IS NULL AND ${noticeInputItemSql(`${turn}.input_item_id`)})`;
}

/**
 * SQL: the Turn aliased `turn` is a task a Teammate, outside any graph, handed over with agent.spawn (in the background or the
 * foreground) to a Teammate. Captain's tasks, a Nimbling's task and a graph node's spawn are not this.
 */
export function teammateSpawnedTurnSql(turn: string): string {
	return `(${turn}.parent_turn_id IS NOT NULL
		AND EXISTS (SELECT 1 FROM agent_spawns task_spawn WHERE task_spawn.child_turn_id = ${turn}.turn_id)
		AND EXISTS (SELECT 1 FROM actors task_actor WHERE task_actor.actor_id = ${turn}.actor_id AND task_actor.actor_kind = 'teammate')
		AND EXISTS (SELECT 1 FROM turns task_parent JOIN actors task_parent_actor ON task_parent_actor.actor_id = task_parent.actor_id
			WHERE task_parent.turn_id = ${turn}.parent_turn_id AND task_parent.node_run_id IS NULL AND task_parent_actor.actor_kind = 'teammate'))`;
}

/**
 * SQL: the Teammate Turn aliased `turn` (outside any graph) runs without a person behind it: it is a notice Turn the runtime
 * opened, or a task another Teammate handed over. What such a Turn hands over with agent.spawn is automatic work.
 */
export function automaticOriginTurnSql(turn: string): string {
	return `(${turn}.node_run_id IS NULL
		AND EXISTS (SELECT 1 FROM actors origin_actor WHERE origin_actor.actor_id = ${turn}.actor_id AND origin_actor.actor_kind = 'teammate')
		AND (${noticeTurnSql(turn)} OR ${teammateSpawnedTurnSql(turn)}))`;
}

/**
 * SQL: the Turn aliased `turn` is an automatic task: a Teammate task whose parent Turn is itself automatic (a notice Turn, or a task
 * another Teammate handed over). A task handed over by a Turn that a person or Captain started is not: it is a real input like any other.
 */
export function teammateTaskTurnSql(turn: string): string {
	return `(${teammateSpawnedTurnSql(turn)}
		AND EXISTS (SELECT 1 FROM turns auto_parent WHERE auto_parent.turn_id = ${turn}.parent_turn_id AND ${automaticOriginTurnSql("auto_parent")}))`;
}

/** SQL: the Turn aliased `turn` is a real input that was applied (see the file comment). */
export function realInputTurnSql(turn: string): string {
	return `(${turn}.node_run_id IS NULL AND ${turn}.retry_of_turn_id IS NULL AND NOT ${noticeInputItemSql(`${turn}.input_item_id`)} AND NOT ${teammateTaskTurnSql(turn)})`;
}

export type LastRealInput = {
	turn_id: string;
	/** Position among the conversation's Turns (the order inputs were applied in). */
	turn_ordinal: number;
	/** Position of its input Item in the conversation (the order things were written in). */
	item_ordinal: number;
};

/** The newest real input of the conversation, or undefined when there is none. */
export function readLastRealInputSync(
	source: { sqlite: SessionDbHandle["sqlite"] },
	conversationId: string,
): LastRealInput | undefined {
	const row = source.sqlite.prepare(`
		SELECT turn.turn_id, turn.turn_ordinal, item.item_ordinal FROM turns turn
		JOIN conversation_items item ON item.item_id = turn.input_item_id
		WHERE turn.conversation_id = ? AND ${realInputTurnSql("turn")}
		ORDER BY turn.turn_ordinal DESC LIMIT 1
	`).get(conversationId) as LastRealInput | null | undefined;
	return row ?? undefined;
}
