import { insertEventInTx } from "../eventInsert";
import type { SessionDbHandle, StorageTransaction } from "../types";
import {
	newStorageId,
	nowIso,
} from "../utils";
import {
	requireOne,
} from "../writeChecks";

export function createDefaultAINodeConversation(
	db: SessionDbHandle,
	input: { conversation_id?: string; title?: string; created_at?: string } = {},
): { conversation_id: string } {
	return db.transaction((tx) =>
		createDefaultAINodeConversationInTx(tx, input),
	);
}

export function createDefaultAINodeConversationInTx(
	tx: StorageTransaction,
	input: { conversation_id?: string; title?: string; created_at?: string } = {},
): { conversation_id: string } {
	const conversationId = input.conversation_id ?? newStorageId("conversation");
	const createdAt = input.created_at ?? nowIso();
	const title = input.title ?? "";
	tx.sqlite
		.prepare(`
			INSERT INTO conversations (
			  conversation_id, owner_discriminator, title, created_at
			) VALUES (?, 'actor_default_ai_node', ?, ?)
		`)
		.run(conversationId, title, createdAt);
	insertEventInTx(tx, {
		event_type: "conversation.created",
		subject_kind: "conversation",
		subject_id: conversationId,
		occurred_at: createdAt,
		payload: { title },
	});
	return { conversation_id: conversationId };
}

export function updateConversationTitle(
	db: SessionDbHandle,
	conversationId: string,
	title: string,
	at = nowIso(),
	/** Change the title only while it still reads this (a generated title never replaces a rename). */
	onlyIfCurrent?: string,
): boolean {
	return db.transaction((tx) => {
		const current = tx.sqlite
			.prepare("SELECT title FROM conversations WHERE conversation_id=?")
			.get(conversationId) as { title: string } | undefined;
		if (!current) throw new Error(`conversation_not_found: ${conversationId}`);
		if (current.title === title || (onlyIfCurrent !== undefined && current.title !== onlyIfCurrent)) return false;
		const changed = tx.sqlite
			.prepare(
				"UPDATE conversations SET title=? WHERE conversation_id=? AND title=?",
			)
			.run(title, conversationId, current.title);
		requireOne(changed.changes, `conversation_title_raced: ${conversationId}`);
		insertEventInTx(tx, {
			event_type: "conversation.title_updated",
			subject_kind: "conversation",
			subject_id: conversationId,
			occurred_at: at,
			payload: { title },
		});
		return true;
	});
}

export function closeConversation(
	db: SessionDbHandle,
	conversationId: string,
	closedAt = nowIso(),
): void {
	db.transaction((tx) => closeConversationInTx(tx, conversationId, closedAt));
}

export function closeConversationInTx(
	tx: StorageTransaction,
	conversationId: string,
	closedAt = nowIso(),
): void {
	const changed = tx.sqlite
		.prepare(`
				UPDATE conversations SET closed_at=?
				WHERE conversation_id=? AND closed_at IS NULL
				  AND NOT EXISTS (
				    SELECT 1 FROM turns turn_row
				    WHERE turn_row.conversation_id=conversations.conversation_id
				      AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
				  )
			`)
		.run(closedAt, conversationId);
	requireOne(changed.changes, `conversation_close_fenced: ${conversationId}`);
	insertEventInTx(tx, {
		event_type: "conversation.closed",
		subject_kind: "conversation",
		subject_id: conversationId,
		occurred_at: closedAt,
		payload: {},
	});
}
