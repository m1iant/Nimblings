import { z } from "zod";
import type { StorageTransaction, StorageReader } from "../types";

// Pure schema/read owner: Command admission imports this without a writer cycle.
export const inputDeliveryCancelledSchema = z.object({
	client_command_id: z.string().min(1).max(2048),
}).strict();

export function readInputDeliveryFenceSync(tx: StorageReader, clientCommandId: string): {
	conversation_id: string; event_seq: number;
} | null {
	return tx.sqlite.prepare(`
		SELECT subject_id AS conversation_id, event_seq FROM events
		WHERE event_type='conversation.input_delivery_cancelled'
		  AND json_extract(payload_json, '$.client_command_id')=?
		ORDER BY event_seq LIMIT 1
	`).get(clientCommandId) as {conversation_id: string; event_seq: number} | null;
}
