import { isGraphAINodeActorConversationInTx } from "../flowRuns/aiNodeActorOwner";
import { namedAgentTurnSql } from "./namedAgentTurn";
import { readCallerFlowRunId } from "../sessions/runtimeCallerFacts";
import type { StorageReader } from "../types";

export type TurnOwnershipFacts = {
	kind: "captain" | "named-agent" | "node" | "spawned" | "flow-descendant" | "other" | "idle";
	turnId: string | null;
	actorKind: "captain" | "teammate" | "nimbling" | "ordinary" | null;
	actorId: string | null;
	actorDiscriminator: "actor_default_ai_node" | null;
	teammateId: string | null;
	closedAt: string | null;
	nodeRunId: string | null;
	parentTurnId: string | null;
	spawnMode: "foreground" | "background" | null;
	parentActorKind: string | null;
	namedDirect: boolean;
	callerFlowRunId: string | undefined;
	guideKind: "captain" | "agent" | "ainode" | null;
	interruptOwnerKind: "captain" | "ainode" | null;
	independent: boolean;
};

/** Exact Turn ownership, independent of liveness. An absent turnId reads an idle Conversation's owner. */
export function classifyTurnOwnerSync(tx: StorageReader, turnId: string | undefined, conversationId: string): TurnOwnershipFacts | undefined {
	const row = tx.sqlite.prepare(`SELECT t.turn_id AS turnId,actor.actor_kind AS actorKind,
		actor.actor_id AS actorId,actor.teammate_id AS teammateId,
		CASE WHEN t.turn_id IS NULL THEN c.owner_discriminator ELSE t.actor_discriminator END AS actorDiscriminator,
		actor.parent_actor_id AS actorParentId,c.closed_at AS closedAt,
		t.node_run_id AS nodeRunId,t.parent_turn_id AS parentTurnId,spawn.mode AS spawnMode,
		parent_actor.actor_kind AS parentActorKind,
		CASE WHEN ${namedAgentTurnSql("t", "actor")} THEN 1 ELSE 0 END AS namedDirect
		FROM conversations c LEFT JOIN turns t ON t.conversation_id=c.conversation_id AND t.turn_id=?
		LEFT JOIN actors actor ON actor.actor_id=CASE WHEN t.turn_id IS NULL THEN c.owner_actor_id ELSE t.actor_id END
		LEFT JOIN agent_spawns spawn ON spawn.child_turn_id=t.turn_id
		LEFT JOIN turns parent ON parent.turn_id=t.parent_turn_id
		LEFT JOIN actors parent_actor ON parent_actor.actor_id=parent.actor_id
		WHERE c.conversation_id=? AND (? IS NULL OR t.turn_id IS NOT NULL)`)
		.get(turnId ?? null, conversationId, turnId ?? null) as
		| (Omit<TurnOwnershipFacts, "kind" | "namedDirect" | "callerFlowRunId" | "guideKind" | "interruptOwnerKind" | "independent"> & {
			actorParentId: string | null; namedDirect: number;
		})
		| null;
	if (!row) return undefined;
	const callerFlowRunId = readCallerFlowRunId(tx, turnId);
	const ordinaryAINode = row.actorKind === "ordinary" && isGraphAINodeActorConversationInTx(tx, conversationId);
	const namedActor = row.actorKind === "teammate" || row.actorKind === "nimbling";
	const nodeConversation = (!row.actorParentId || ordinaryAINode || row.actorKind === "teammate") &&
		(row.actorDiscriminator === "actor_default_ai_node" || row.actorKind === "teammate" || ordinaryAINode);
	const { actorParentId, ...facts } = row;
	return {
		...facts,
		namedDirect: Boolean(row.turnId && row.namedDirect),
		callerFlowRunId: callerFlowRunId,
		guideKind: namedActor && !row.nodeRunId && !callerFlowRunId ? "agent"
			: row.parentTurnId ? null : row.actorKind === "captain" && !row.nodeRunId ? "captain"
			: row.nodeRunId && nodeConversation ? "ainode" : null,
		interruptOwnerKind: actorParentId && !ordinaryAINode && !namedActor ? null
			: row.actorKind === "captain" ? "captain"
			: namedActor || ordinaryAINode || row.actorDiscriminator === "actor_default_ai_node" ? "ainode" : null,
		// Foreground dependencies accept Guide but remain controlled by their caller.
		independent: !row.parentTurnId || Boolean(row.namedDirect) || row.spawnMode === "background",
		kind: !row.turnId ? "idle" : row.nodeRunId ? "node" : callerFlowRunId ? "flow-descendant"
			: row.actorKind === "captain" && !row.parentTurnId ? "captain"
			: row.namedDirect ? "named-agent" : row.spawnMode ? "spawned" : "other",
	};
}
