import type { StorageReader } from "../types";
import { rejectCommand } from "./commandWriteResults";

export function assertConversationAttachmentsAllowedInTx(tx: StorageReader, conversationId: string, content: unknown, linkedAttachment = false) {
	if (!linkedAttachment && !hasAttachments(content)) return;
	if (tx.sqlite.prepare(`SELECT 1 FROM conversations c JOIN actors a ON a.actor_id=c.owner_actor_id
		WHERE c.conversation_id=? AND a.actor_kind='nimbling'`).get(conversationId))
		rejectCommand("nimbling_attachments_unsupported", "Nimbling conversations do not accept images or files.");
}

function hasAttachments(content: unknown) {
	return !!content && typeof content === "object" && "parts" in content && Array.isArray(content.parts)
		&& content.parts.some(part => ["image", "file", "retained_image", "retained_file"].includes(part?.type));
}

export function assertReusableInputAllowedInTx(tx: StorageReader, conversationId: string, itemId: string) {
	const row = tx.sqlite.prepare(`SELECT i.json_body, EXISTS(SELECT 1 FROM artifact_links l
		WHERE l.conversation_item_id=i.item_id AND l.role='attachment') AS attached
		FROM conversation_items i WHERE i.item_id=? AND i.conversation_id=?`)
		.get(itemId, conversationId) as { json_body: string | null; attached: number } | undefined;
	if (!row) rejectCommand("input_unavailable", "The original input is unavailable.");
	assertConversationAttachmentsAllowedInTx(tx, conversationId, row.json_body && JSON.parse(row.json_body), !!row.attached);
	return row;
}
