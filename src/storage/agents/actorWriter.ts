import { insertEventInTx } from "../eventInsert";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import {
	newStorageId,
	nowIso,
} from "../utils";
import {
	requireOne,
} from "../writeChecks";

export type ActorKind = "captain" | "ordinary" | "teammate" | "nimbling";

export function ensureCaptainActorConversation(
	db: SessionDbHandle,
	input: {
		actor_id?: string;
		conversation_id?: string;
		title?: string;
		created_at?: string;
	} = {},
): { actor_id: string; conversation_id: string; created: boolean } {
	return db.transaction((tx) => {
		const actorId = input.actor_id ?? "actor_captain";
		const conversationId = input.conversation_id ?? "conversation_captain";
		const actor = tx.sqlite
			.prepare(`
				SELECT actor_kind, parent_actor_id, teammate_id, lifecycle
				FROM actors WHERE actor_id=?
			`)
			.get(actorId) as
			| {
					actor_kind: string;
					parent_actor_id: string | null;
					teammate_id: string | null;
					lifecycle: string;
			  }
			| undefined;
		const conversation = tx.sqlite
			.prepare(`
				SELECT owner_actor_id, owner_discriminator, closed_at
				FROM conversations WHERE conversation_id=?
			`)
			.get(conversationId) as
			| {
					owner_actor_id: string | null;
					owner_discriminator: string | null;
					closed_at: string | null;
			  }
			| undefined;
		if (!actor && !conversation) {
			const created = createActorConversationInTx(tx, {
				actor_id: actorId,
				actor_kind: "captain",
				conversation_id: conversationId,
				title: input.title,
				created_at: input.created_at,
			});
			return { ...created, created: true };
		}
		if (!actor || !conversation) {
			throw new Error(
				`captain_actor_conversation_pair_incomplete: ${actorId}/${conversationId}`,
			);
		}
		if (
			actor.actor_kind !== "captain" ||
			actor.parent_actor_id !== null ||
			actor.teammate_id !== null ||
			actor.lifecycle !== "active" ||
			conversation.owner_actor_id !== actorId ||
			conversation.owner_discriminator !== null ||
			conversation.closed_at !== null
		) {
			throw new Error(
				`captain_actor_conversation_pair_conflict: ${actorId}/${conversationId}`,
			);
		}
		return {
			actor_id: actorId,
			conversation_id: conversationId,
			created: false,
		};
	});
}

export type CreateActorConversationInput = {
	actor_id?: string;
	actor_kind: ActorKind;
	parent_actor_id?: string;
	teammate_id?: string;
	conversation_id?: string;
	title?: string;
	created_at?: string;
};

export function createActorConversation(
	db: SessionDbHandle,
	input: CreateActorConversationInput,
): { actor_id: string; conversation_id: string } {
	return db.transaction((tx) => createActorConversationInTx(tx, input));
}

/**
 * A Teammate owns exactly one Actor and Conversation per Session; every node
 * visit, spawned task and direct chat appends Turns to that Conversation.
 */
export function readTeammateOwnerInTx(
	tx: StorageReader,
	teammateId: string,
): { actor_id: string; conversation_id: string } | undefined {
	return tx.sqlite
		.prepare(`
			SELECT actor.actor_id, conversation.conversation_id
			FROM actors actor JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
			WHERE actor.actor_kind='teammate' AND actor.teammate_id=? AND actor.lifecycle='active'
		`)
		.get(teammateId) as { actor_id: string; conversation_id: string } | undefined;
}

export function createActorConversationInTx(
	tx: StorageTransaction,
	input: CreateActorConversationInput,
): { actor_id: string; conversation_id: string } {
	const actorId = input.actor_id ?? newStorageId("actor");
	const conversationId = input.conversation_id ?? newStorageId("conversation");
	const createdAt = input.created_at ?? nowIso();
	tx.sqlite
		.prepare(`
			INSERT INTO actors (
			  actor_id, actor_kind, parent_actor_id, teammate_id, lifecycle,
			  created_at, updated_at
			) VALUES (?, ?, ?, ?, 'active', ?, ?)
		`)
		.run(
			actorId,
			input.actor_kind,
			input.parent_actor_id ?? null,
			input.teammate_id ?? null,
			createdAt,
			createdAt,
		);
	tx.sqlite
		.prepare(`
			INSERT INTO conversations (
			  conversation_id, owner_actor_id, title, created_at
			) VALUES (?, ?, ?, ?)
		`)
		.run(conversationId, actorId, input.title ?? "", createdAt);
	insertEventInTx(tx, {
		event_type: "actor.created",
		subject_kind: "actor",
		subject_id: actorId,
		occurred_at: createdAt,
		payload: { actor_kind: input.actor_kind },
	});
	insertEventInTx(tx, {
		event_type: "conversation.created",
		subject_kind: "conversation",
		subject_id: conversationId,
		occurred_at: createdAt,
		payload: { title: input.title ?? "" },
	});
	return { actor_id: actorId, conversation_id: conversationId };
}

export type TransitionActorLifecycleInput = {
	actor_id: string;
	lifecycle: "closed" | "archived";
	terminal_at?: string;
};

export function transitionActorLifecycle(
	db: SessionDbHandle,
	input: TransitionActorLifecycleInput,
): void {
	db.transaction((tx) => transitionActorLifecycleInTx(tx, input));
}

export function transitionActorLifecycleInTx(
	tx: StorageTransaction,
	input: TransitionActorLifecycleInput,
): void {
	const at = input.terminal_at ?? nowIso();
	const actor = tx.sqlite
		.prepare("SELECT lifecycle FROM actors WHERE actor_id=?")
		.get(input.actor_id) as { lifecycle: string } | undefined;
	if (!actor) throw new Error(`actor_not_found: ${input.actor_id}`);
	if (actor.lifecycle === input.lifecycle) return;
	if (
		actor.lifecycle === "archived" ||
		(actor.lifecycle === "closed" && input.lifecycle !== "archived")
	) {
		throw new Error(`actor_lifecycle_fenced: ${input.actor_id}`);
	}
	const activeTurn = tx.sqlite
		.prepare(`
				SELECT turn_id FROM turns WHERE actor_id=?
				  AND status NOT IN ('completed','failed','cancelled','interrupted')
				LIMIT 1
			`)
		.get(input.actor_id) as { turn_id: string } | undefined;
	if (activeTurn) {
		throw new Error(
			`actor_lifecycle_active_turn: ${input.actor_id}/${activeTurn.turn_id}`,
		);
	}
	const changed = tx.sqlite
		.prepare(`
				UPDATE actors
				SET lifecycle=?, updated_at=?, terminal_at=?
				WHERE actor_id=? AND lifecycle=?
			`)
		.run(input.lifecycle, at, at, input.actor_id, actor.lifecycle);
	requireOne(changed.changes, `actor_lifecycle_raced: ${input.actor_id}`);
	insertEventInTx(tx, {
		event_type: "actor.lifecycle_changed",
		subject_kind: "actor",
		subject_id: input.actor_id,
		occurred_at: at,
		payload: { lifecycle: input.lifecycle },
	});
}
