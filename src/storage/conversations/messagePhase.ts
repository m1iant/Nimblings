import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

export type AssistantMessagePhase = "commentary" | "final_answer";

/** The published event owns optional provider phase without changing the Item body. */
export function readAssistantMessagePhase(
	db: StorageReader,
	itemId: string,
): AssistantMessagePhase | undefined {
	const row = db.sqlite.prepare(`
		SELECT json_extract(payload_json, '$.phase') AS phase
		FROM events
		WHERE subject_kind='conversation_item' AND subject_id=?
		  AND event_type='conversation_item.published'
		ORDER BY event_seq LIMIT 1
	`).get(itemId) as { phase: string | null } | undefined;
	return row?.phase === "commentary" || row?.phase === "final_answer" ? row.phase : undefined;
}

/** The published event also records when an assistant message was a provider refusal. */
export function readAssistantMessageRefusal(
	db: StorageReader,
	itemId: string,
): boolean {
	const row = db.sqlite.prepare(`
		SELECT json_extract(payload_json, '$.refusal') AS refusal
		FROM events
		WHERE subject_kind='conversation_item' AND subject_id=?
		  AND event_type='conversation_item.published'
		ORDER BY event_seq LIMIT 1
	`).get(itemId) as { refusal: number | null } | undefined;
	return row?.refusal === 1;
}
