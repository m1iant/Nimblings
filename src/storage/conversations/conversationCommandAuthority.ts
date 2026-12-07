import type { StorageTransaction, StorageReader } from "../types";
import { isGraphAINodeActorConversationInTx } from "../flowRuns/aiNodeActorOwner";

/** The Conversation page acts as its exact owner; a spawned ordinary Agent gains no Nimbling authority. */
export function isConversationCommandOwnerSync(tx: StorageReader, conversationId: string, actorId: string): boolean {
	const owner = tx.sqlite.prepare(`SELECT actor.actor_kind, conversation.owner_discriminator
		FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE conversation.conversation_id=? AND actor.actor_id=?`).get(conversationId, actorId) as {
		actor_kind: string; owner_discriminator: string | null;
	} | undefined;
	if (!owner) return false;
	if (owner.actor_kind === "captain" || owner.actor_kind === "teammate") return true;
	if (owner.actor_kind === "nimbling") return owner.owner_discriminator === null;
	return owner.actor_kind === "ordinary" && isGraphAINodeActorConversationInTx(tx, conversationId);
}
