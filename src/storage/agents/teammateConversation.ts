import {
	createActorConversationInTx,
	readTeammateOwnerInTx,
} from "./actorWriter";
import type { SessionDbHandle } from "../types";

/**
 * A Teammate owns exactly one never-closed Conversation per Session. The
 * first AINode visit, spawned task or direct chat creates it; later callers
 * reuse it. Direct chat from the sidebar may be the first.
 */
export function ensureTeammateConversation(
	db: SessionDbHandle,
	input: { teammate_id: string; name?: string; created_at?: string },
): { actor_id: string; conversation_id: string; created: boolean } {
	return db.transaction((tx) => {
		const existing = readTeammateOwnerInTx(tx, input.teammate_id);
		if (existing) return { ...existing, created: false };
		const created = createActorConversationInTx(tx, {
			actor_kind: "teammate",
			teammate_id: input.teammate_id,
			title: input.name ?? input.teammate_id,
			created_at: input.created_at,
		});
		return { ...created, created: true };
	});
}
