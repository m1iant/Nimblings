/** Caller facts keep Turn actor and Conversation owner distinct. Each reader is lazy: no eager bundle adds reads. */
import type { SessionDbHandle } from "../types";
export type RuntimeFactSource = { sqlite: SessionDbHandle["sqlite"] };
/** Unknown is a real input to the rules, never an implicit Captain or ordinary Agent. */
export type RuntimeCallerIdentity =
	| { kind: "unknown" }
	| { kind: "known"; actorKind: "captain" | "teammate" | "ordinary" | "nimbling" };

export function runtimeCallerIdentity(actorKind: string | null | undefined): RuntimeCallerIdentity {
	if (actorKind === "captain" || actorKind === "teammate" || actorKind === "ordinary" || actorKind === "nimbling") return { kind: "known", actorKind };
	return { kind: "unknown" };
}
const TURN_CHAIN_SQL = `
	WITH RECURSIVE chain(turn_id, parent_turn_id, node_run_id) AS (
		SELECT turn_id, parent_turn_id, node_run_id FROM turns WHERE turn_id = ?
		UNION ALL
		SELECT t.turn_id, t.parent_turn_id, t.node_run_id FROM turns t JOIN chain c ON t.turn_id = c.parent_turn_id
	)`;
export function readCallerFlowRunId(source: { sqlite: SessionDbHandle["sqlite"] }, turnId: string | undefined): string | undefined {
	if (!turnId) return undefined;
	const row = source.sqlite
		.prepare(`${TURN_CHAIN_SQL}
			SELECT node.flow_run_id AS flow_run_id FROM chain JOIN node_runs node ON node.node_run_id = chain.node_run_id
			WHERE chain.node_run_id IS NOT NULL LIMIT 1`)
		.get(turnId) as { flow_run_id: string } | null | undefined;
	return row?.flow_run_id;
}
/** Include the caller and every delegating Turn, even when only the root has a node_run_id. */
export function readGraphTeammateSpawnCallerFacts(source: RuntimeFactSource, turnId: string | undefined) {
	if (!turnId) return undefined;
	return source.sqlite.prepare(`${TURN_CHAIN_SQL}
		SELECT COUNT(chain.node_run_id) AS in_node,
		       COUNT(actor.teammate_id) AS teammate_in_chain,
		       MAX(CASE WHEN chain.turn_id = ? THEN actor.teammate_id END) AS caller_teammate_id
		FROM chain
		JOIN turns t ON t.turn_id = chain.turn_id
		JOIN conversations c ON c.conversation_id = t.conversation_id
		LEFT JOIN actors actor ON actor.actor_id = COALESCE(t.actor_id, c.owner_actor_id)
			AND actor.actor_kind = 'teammate'
		HAVING COUNT(*) > 0
	`).get(turnId, turnId) as { in_node: number; teammate_in_chain: number; caller_teammate_id: string | null } | null;
}

export function readBackgroundCallerTurnFacts(db: RuntimeFactSource, turnId: string | undefined) {
	return turnId
		? (db.sqlite.prepare(`${TURN_CHAIN_SQL}
			SELECT
				(SELECT COUNT(*) FROM chain WHERE node_run_id IS NOT NULL) AS in_node,
				(SELECT actor.actor_kind FROM turns turn_row
					JOIN conversations conversation ON conversation.conversation_id = turn_row.conversation_id
					LEFT JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
					WHERE turn_row.turn_id = ?) AS actor_kind
		`).get(turnId, turnId) as { in_node: number; actor_kind: string | null })
		: undefined;
}
export function readRuntimeActorKind(db: RuntimeFactSource, actorId: string) {
	return ((db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id = ?").get(actorId) as { actor_kind: string } | null | undefined)?.actor_kind ?? null);
}
export function hasActiveFlowRun(db: RuntimeFactSource): boolean {
	return db.sqlite
		.prepare("SELECT 1 AS found FROM flow_runs WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted') LIMIT 1")
		.get() != null;
}
export function readNamedToolCallerFacts(db: RuntimeFactSource, turnId: string) {
	// actor_kind/teammate_id below belong to the Conversation owner, not Turn.actor_id.
	const row = db.sqlite.prepare(`SELECT actor.actor_kind AS actor_kind, actor.teammate_id AS teammate_id, turn_row.node_run_id AS node_run_id, turn_row.parent_turn_id AS parent_turn_id
			FROM turns turn_row
			JOIN conversations conversation ON conversation.conversation_id=turn_row.conversation_id
			LEFT JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE turn_row.turn_id=?`).get(turnId) as { actor_kind: string | null; teammate_id: string | null; node_run_id: string | null; parent_turn_id: string | null } | null | undefined;
	return row;
}
/** actor_kind/teammate_id here belong to the tool's Turn actor. */
export type ToolMoveCallerFacts = {
	tool_id: string;
	operation_status: string;
	outcome: string | null;
	actor_kind: string | null;
	node_run_id: string | null;
	mode: string | null;
	teammate_id: string | null;
	moved_at: string | null;
	moved_by: string | null;
};
export function readToolMoveCallerFacts(source: RuntimeFactSource, toolInvocationId: string): ToolMoveCallerFacts | undefined {
	return source.sqlite.prepare(`
		SELECT tool.tool_id, operation.operation_status, operation.outcome, caller_actor.actor_kind, caller_actor.teammate_id, caller.node_run_id,
		  json_extract(call_item.json_body, '$.arguments_json.mode') AS mode,
		  (SELECT moved.detached_at FROM tool_invocation_detachments moved WHERE moved.tool_invocation_id=tool.tool_invocation_id) AS moved_at,
		  (SELECT moved.detached_by FROM tool_invocation_detachments moved WHERE moved.tool_invocation_id=tool.tool_invocation_id) AS moved_by
		FROM tool_invocations tool
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		LEFT JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		LEFT JOIN turns caller ON caller.turn_id=call.turn_id
		LEFT JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
		WHERE tool.tool_invocation_id=?
	`).get(toolInvocationId) as ToolMoveCallerFacts | undefined;
}
export function readNoticeReceiverFacts(db: RuntimeFactSource, conversationId: string) {
	const owner = db.sqlite.prepare(`
		SELECT actor.actor_kind, actor.teammate_id FROM conversations conversation
		JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE conversation.conversation_id=? AND conversation.closed_at IS NULL
	`).get(conversationId) as { actor_kind: string; teammate_id: string | null } | null | undefined;
	return owner;
}

export type RuntimeSpawnTarget = { kind: "new" } | { kind: "teammate"; teammate_id: string } | { kind: "agent"; actor_id: string };

export function readSpawnTargetTeammateId(source: RuntimeFactSource, target: RuntimeSpawnTarget | undefined): string | undefined {
	if (!target || target.kind === "new") return undefined;
	if (target.kind === "teammate") return target.teammate_id;
	const row = source.sqlite.prepare("SELECT teammate_id FROM actors WHERE actor_id=? AND actor_kind='teammate'").get(target.actor_id) as { teammate_id: string | null } | null | undefined;
	return row?.teammate_id ?? undefined;
}
