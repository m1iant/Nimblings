import {
	type StoredEventDraft,
	parseEventDraft,
} from "./eventWriter";
import type { StorageTransaction } from "./types";
import { stableJson } from "./utils";

/**
 * Inserts one Event row inside the caller's transaction and returns its
 * sequence number. Storage-internal: it is not on the storage barrel, so code
 * outside src/storage still cannot write Events directly.
 */
export function insertEventInTx(
	tx: StorageTransaction,
	draft: StoredEventDraft,
): { event_seq: number } {
	const event = parseEventDraft(draft);
	const result = tx.sqlite
		.prepare(`
			INSERT INTO events (
			  event_type, occurred_at, operation_id, caused_by_event_seq,
			  subject_kind, subject_id, payload_json
			) VALUES (?, ?, ?, ?, ?, ?, ?)
		`)
		.run(
			event.event_type,
			event.occurred_at,
			event.operation_id,
			event.caused_by_event_seq,
			event.subject_kind,
			event.subject_id,
			stableJson(event.payload),
		);
	return { event_seq: Number(result.lastInsertRowid) };
}
