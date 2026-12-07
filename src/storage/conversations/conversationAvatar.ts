import type { StorageReader, StorageTransaction } from "../types";

export function readConversationAvatarIdsSync(db: StorageReader): Record<string, string> {
	const rows = db.sqlite.prepare(`
		SELECT conversation_id, avatar_id FROM conversations WHERE avatar_id IS NOT NULL
	`).all() as { conversation_id: string; avatar_id: string }[];
	return Object.fromEntries(rows.map(row => [row.conversation_id, row.avatar_id]));
}

/** Latest display preference, independent of the conversation's execution history. */
export function setConversationAvatarInTx(tx: StorageTransaction, conversationId: string, avatarId: string | null): boolean {
	return tx.sqlite.prepare(`
		UPDATE conversations SET avatar_id = ?
		WHERE conversation_id = ? AND closed_at IS NULL AND avatar_id IS NOT ?
	`).run(avatarId, conversationId, avatarId).changes > 0;
}
