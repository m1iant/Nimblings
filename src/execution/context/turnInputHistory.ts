import type { ModelInputContentPart } from "../../core";
import type { SessionDbHandle, StorageReader } from "../../storage";
import { appliedTurnInputAnswered, readTurnSteersSync } from "../../storage";

type AppliedTurnInput = {
	itemId: string;
	itemOrdinal: number;
	text: string;
	content: readonly ModelInputContentPart[];
	jsonBody: string | null;
	deliveryEventSeq: number;
};

/**
 * User inputs enter history at their actual ModelCall boundary, never at admission. In a Turn that
 * ended unsuccessfully, an input no successful call ever answered is left out (`appliedTurnInputAnswered`).
 */
export function readAppliedTurnInputs(db: StorageReader, turnId: string): AppliedTurnInput[] {
	return readTurnSteersSync(db, turnId).flatMap((steer) => {
		if (!steer.application) return [];
		if (!appliedTurnInputAnswered(db, turnId, steer.application.model_call_id)) return [];
		const item = db.sqlite.prepare("SELECT item_ordinal, json_body FROM conversation_items WHERE item_id=?")
			.get(steer.input_item_id) as { item_ordinal: number; json_body: string | null };
		return [{ itemId: steer.input_item_id, itemOrdinal: item.item_ordinal,
			text: steer.text, content: steer.parts, jsonBody: item.json_body,
			deliveryEventSeq: steer.application.event_seq }];
	});
}

/** A Tool result occupies its call's position, preserving one settled batch's call order. */
export function orderCausalTurnItems<T>(db: StorageReader, items: Array<{
	itemId: string; orderItemId?: string; deliveryEventSeq?: number; value: T;
}>): T[] {
	if (!items.length) return [];
	const ids = items.filter((item) => item.deliveryEventSeq === undefined)
		.map((item) => item.orderItemId ?? item.itemId);
	const rows = db.sqlite.prepare(`
		SELECT subject_id, event_seq FROM events
		WHERE event_type='conversation_item.published' AND subject_kind='conversation_item'
		  AND subject_id IN (SELECT value FROM json_each(?))
	`).all(JSON.stringify(ids)) as Array<{ subject_id: string; event_seq: number }>;
	const order = new Map(rows.map((row) => [row.subject_id, row.event_seq]));
	return items.map((item, index) => {
		const sequence = item.deliveryEventSeq ?? order.get(item.orderItemId ?? item.itemId);
		if (sequence === undefined) throw new Error(`Causal history Item ${item.itemId} has no publication boundary.`);
		return { value: item.value, sequence, index };
	}).sort((left, right) => left.sequence - right.sequence || left.index - right.index)
		.map((item) => item.value);
}
