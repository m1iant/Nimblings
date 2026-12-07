import { createActorConversationInTx } from "../agents/actorWriter";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

/**
 * A sidebar nimbling is a leaf Agent the user creates directly: a `nimbling` Actor
 * under the Session Captain with its own never-closed Conversation and no spawn
 * behind it. Its name is the Conversation title, `Nimbling 1`, `Nimbling 2`, ...
 */
export function createSidebarNimbling(
	db: SessionDbHandle,
	input: { created_at?: string } = {},
): { actor_id: string; conversation_id: string; name: string } {
	return db.transaction((tx) => {
		const captainActor = tx.sqlite
			.prepare("SELECT actor_id FROM actors WHERE actor_kind='captain' AND lifecycle='active' ORDER BY created_at, actor_id LIMIT 1")
			.get() as { actor_id: string } | undefined;
		if (!captainActor) throw new Error("sidebar_nimbling_captain_missing: this Session has no active Captain Actor.");
		const taken = new Set(
			(tx.sqlite
				.prepare(`
					SELECT conversation.title FROM conversations conversation
					JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
					WHERE actor.actor_kind='nimbling'
				`)
				.all() as { title: string }[]).map((row) => row.title.toLowerCase()),
		);
		let ordinal = listSidebarNimblingActorIdsInTx(tx).length + 1;
		let name = `Nimbling ${ordinal}`;
		while (taken.has(name.toLowerCase())) {
			ordinal += 1;
			name = `Nimbling ${ordinal}`;
		}
		const created = createActorConversationInTx(tx, {
			actor_kind: "nimbling",
			parent_actor_id: captainActor.actor_id,
			title: name,
			created_at: input.created_at,
		});
		return { ...created, name };
	});
}

/** Nimbling Actors that exist only through the sidebar (no spawned Turn in their Conversation). */
export function listSidebarNimblingActorIdsInTx(tx: StorageReader): string[] {
	return (
		tx.sqlite
			.prepare(`
				SELECT actor.actor_id FROM actors actor
				JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
				WHERE actor.actor_kind='nimbling'
				  AND NOT EXISTS (
				    SELECT 1 FROM turns turn_row
				    JOIN agent_spawns spawn ON spawn.child_turn_id=turn_row.turn_id
				    WHERE turn_row.conversation_id=conversation.conversation_id
				  )
				ORDER BY actor.created_at, actor.actor_id
			`)
			.all() as { actor_id: string }[]
	).map((row) => row.actor_id);
}

export function listSidebarNimblingActorIds(db: SessionDbHandle): string[] {
	return db.transaction((tx) => listSidebarNimblingActorIdsInTx(tx));
}
