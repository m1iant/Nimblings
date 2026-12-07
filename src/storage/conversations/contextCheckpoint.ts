import { createHash } from "node:crypto";
import { appendAcceptedItemInTx } from "./conversationItemWriter";
import { parseJsonValue } from "../utils";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

import { CONTEXT_CHECKPOINT_KIND } from "./historyKindConstants";

/** json_body.checkpoint_kind for Captain, AINode and Agent conversation checkpoints (the name lives in history-kind-constants.ts). */
export { CONTEXT_CHECKPOINT_KIND };

export type ContextCheckpointRow = {
	item_id: string;
	item_ordinal: number;
	producer_turn_id: string;
	model_call_id: string;
	text: string;
	created_at: string;
	source_item_count: number;
	/** Items (conversation Item ids, tool invocation ids or call ids) kept verbatim beside the checkpoint; later readers keep them too. */
	retained_item_ids: string[];
	/** Earlier NodeResults the checkpoint text covers; later requests leave them out. Newer ones stay verbatim. */
	covered_result_ids: string[];
	/**
	 * Items up to this ordinal were in the summarised request (unless retained); later readers cut there,
	 * not at the checkpoint's own ordinal, so input accepted while the summary was written stays.
	 */
	covered_through_ordinal: number;
};

export type ContextCompactionFacts = {
	modelCallIds: Set<string>;
	itemIds: Set<string>;
};

/**
 * Persist one continuation checkpoint produced by a compaction ModelCall of an
 * AINode or Agent conversation. The summarised Items stay in the database; the
 * checkpoint only changes where later requests start reading.
 */
export function publishContextCheckpoint(
	db: SessionDbHandle,
	input: {
		item_id?: string;
		conversation_id: string;
		turn_id: string;
		model_call_id: string;
		checkpoint_text: string;
		source_item_ids: readonly string[];
		retained_item_ids?: readonly string[];
		covered_result_ids?: readonly string[];
		/** Estimated size of the history the checkpoint text replaces (request estimator), for the transcript. */
		source_tokens?: number;
		created_at?: string;
	},
): { item_id: string; item_ordinal: number } {
	const text = input.checkpoint_text.trim();
	if (!text) throw new Error("Context checkpoint text is required.");
	if (input.source_item_ids.length === 0) throw new Error("Context checkpoint requires source items.");
	const sourceSha256 = createHash("sha256").update(JSON.stringify(input.source_item_ids), "utf8").digest("hex");
	return db.transaction((tx) => {
		const turn = tx.sqlite.prepare("SELECT conversation_id, status FROM turns WHERE turn_id=?").get(input.turn_id) as
			| { conversation_id: string; status: string }
			| undefined;
		if (!turn || turn.conversation_id !== input.conversation_id) throw new Error("Context checkpoint Turn ownership is invalid.");
		const call = tx.sqlite.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?").get(input.model_call_id) as { turn_id: string } | undefined;
		if (!call || call.turn_id !== input.turn_id) throw new Error("Context checkpoint ModelCall ownership is invalid.");
		// A later checkpoint also covers what the earlier one covered: those results were no longer sent to it.
		const previous = readLatestContextCheckpoint(tx, input.conversation_id, input.turn_id);
		const covered = new Set([...(previous?.covered_result_ids ?? []), ...(input.covered_result_ids ?? [])]);
		const summarisedThrough = (tx.sqlite.prepare(`
			SELECT max(item.item_ordinal) AS ordinal FROM conversation_items item JOIN json_each(?) source ON source.value=item.item_id
			WHERE item.conversation_id=?
		`).get(JSON.stringify(input.source_item_ids), input.conversation_id) as { ordinal: number | null } | undefined)?.ordinal ?? 0;
		const coveredThrough = Math.max(summarisedThrough, previous?.covered_through_ordinal ?? 0);
		return appendAcceptedItemInTx(tx, {
			item_id: input.item_id,
			conversation_id: input.conversation_id,
			item_kind: "system",
			json_body: {
				checkpoint_kind: CONTEXT_CHECKPOINT_KIND,
				text,
				model_call_id: input.model_call_id,
				source_item_count: input.source_item_ids.length,
				...(input.source_tokens !== undefined ? { source_tokens: input.source_tokens } : {}),
				source_item_ids: input.source_item_ids.slice(0, 512),
				source_sha256: sourceSha256,
				...(input.retained_item_ids?.length ? { retained_item_ids: [...input.retained_item_ids] } : {}),
				...(covered.size ? { covered_result_ids: [...covered] } : {}),
				covered_through_ordinal: coveredThrough,
			},
			producer_turn_id: input.turn_id,
			created_at: input.created_at,
		});
	});
}

/** Latest checkpoint visible to `currentTurnId`: produced by it or by an earlier settled Turn. */
export function readLatestContextCheckpoint(
	db: StorageReader,
	conversationId: string,
	currentTurnId: string,
): ContextCheckpointRow | undefined {
	const row = db.sqlite.prepare(`
		SELECT item.item_id, item.item_ordinal, item.producer_turn_id, item.json_body, item.created_at
		FROM conversation_items item
		JOIN turns producer ON producer.turn_id=item.producer_turn_id
		JOIN turns current ON current.turn_id=?
		WHERE item.conversation_id=? AND item.item_kind='system'
		  AND json_extract(item.json_body, '$.checkpoint_kind')=?
		  AND producer.turn_ordinal<=current.turn_ordinal
		  AND (producer.turn_id=current.turn_id OR producer.status IN ('completed','failed','cancelled','interrupted'))
		ORDER BY item.item_ordinal DESC
		LIMIT 1
	`).get(currentTurnId, conversationId, CONTEXT_CHECKPOINT_KIND) as
		| { item_id: string; item_ordinal: number; producer_turn_id: string; json_body: string | null; created_at: string }
		| undefined;
	if (!row) return undefined;
	const body = parseJsonValue(row.json_body);
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const text = body.text;
	const modelCallId = body.model_call_id;
	if (typeof text !== "string" || typeof modelCallId !== "string") return undefined;
	return {
		item_id: row.item_id,
		item_ordinal: row.item_ordinal,
		producer_turn_id: row.producer_turn_id,
		model_call_id: modelCallId,
		text,
		created_at: row.created_at,
		source_item_count: typeof body.source_item_count === "number" ? body.source_item_count : 0,
		retained_item_ids: Array.isArray(body.retained_item_ids)
			? body.retained_item_ids.filter((id): id is string => typeof id === "string")
			: [],
		covered_result_ids: Array.isArray(body.covered_result_ids)
			? body.covered_result_ids.filter((id): id is string => typeof id === "string")
			: [],
		covered_through_ordinal: typeof body.covered_through_ordinal === "number" ? body.covered_through_ordinal : row.item_ordinal,
	};
}

/**
 * Compaction ModelCalls of a conversation and the Items their responses produced.
 * Those Items are durable evidence but never ordinary replies or model history. A compaction call is
 * named `…_context_compaction[_N][.retry_K]`, so one that ended before its checkpoint was stored (or is
 * still running) is recognised too; a stored checkpoint also names its call.
 */
export function readContextCompactionFacts(
	db: StorageReader,
	conversationId: string,
	turnId?: string,
): ContextCompactionFacts {
	const checkpoints = db.sqlite.prepare(`
		SELECT json_extract(json_body, '$.model_call_id') AS model_call_id
		FROM conversation_items
		WHERE conversation_id=? AND item_kind='system'
		  AND json_extract(json_body, '$.checkpoint_kind')=?
		  ${turnId ? "AND producer_turn_id=?" : ""}
	`).all(...(turnId ? [conversationId, CONTEXT_CHECKPOINT_KIND, turnId] : [conversationId, CONTEXT_CHECKPOINT_KIND])) as Array<{ model_call_id: string | null }>;
	const named = db.sqlite.prepare(`
		SELECT call.model_call_id FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id
		WHERE turn.conversation_id=? ${turnId ? "AND call.turn_id=?" : ""} AND call.model_call_id GLOB '*_context_compaction*'
	`).all(...(turnId ? [conversationId, turnId] : [conversationId])) as Array<{ model_call_id: string }>;
	const modelCallIds = new Set([
		...checkpoints.flatMap((row) => (typeof row.model_call_id === "string" ? [row.model_call_id] : [])),
		...named.map((row) => row.model_call_id),
	]);
	const itemIds = new Set<string>();
	for (const modelCallId of modelCallIds) {
		const rows = db.sqlite.prepare(`
			SELECT item.item_id FROM model_calls model
			JOIN conversation_items first ON first.item_id=model.response_first_item_id
			JOIN conversation_items last ON last.item_id=model.response_last_item_id
			JOIN conversation_items item ON item.conversation_id=first.conversation_id
			  AND item.item_ordinal BETWEEN first.item_ordinal AND last.item_ordinal
			WHERE model.model_call_id=?
		`).all(modelCallId) as Array<{ item_id: string }>;
		for (const row of rows) itemIds.add(row.item_id);
	}
	return { modelCallIds, itemIds };
}

/** Ordinals for a set of Item ids in one conversation, batched for SQLite's variable limit. */
export function readConversationItemOrdinals(
	db: StorageReader,
	conversationId: string,
	itemIds: readonly string[],
): Map<string, number> {
	const ordinals = new Map<string, number>();
	const ids = [...new Set(itemIds)];
	for (let offset = 0; offset < ids.length; offset += 400) {
		const batch = ids.slice(offset, offset + 400);
		const rows = db.sqlite.prepare(`
			SELECT item_id, item_ordinal FROM conversation_items
			WHERE conversation_id=? AND item_id IN (${batch.map(() => "?").join(",")})
		`).all(conversationId, ...batch) as Array<{ item_id: string; item_ordinal: number }>;
		for (const row of rows) ordinals.set(row.item_id, row.item_ordinal);
	}
	return ordinals;
}

/**
 * Durable ids of what the Conversation's latest work ModelCall produced: the Items of its response
 * (reasoning, messages, tool calls) and its tool results. A compaction request that must leave out
 * the newest step leaves out this whole group, so a reasoning item never loses the calls it led to.
 */
export function readLatestResponseIds(db: StorageReader, conversationId: string): Set<string> {
	const call = db.sqlite.prepare(`
		SELECT call.model_call_id, first.item_ordinal AS first_ordinal, last.item_ordinal AS last_ordinal
		FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id
		JOIN conversation_items first ON first.item_id=call.response_first_item_id
		JOIN conversation_items last ON last.item_id=call.response_last_item_id
		WHERE turn.conversation_id=? AND call.model_call_id NOT GLOB '*_context_compaction*'
		ORDER BY last.item_ordinal DESC LIMIT 1
	`).get(conversationId) as { model_call_id: string; first_ordinal: number; last_ordinal: number } | undefined;
	if (!call) return new Set();
	const items = db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE conversation_id=? AND item_ordinal BETWEEN ? AND ?")
		.all(conversationId, call.first_ordinal, call.last_ordinal) as Array<{ item_id: string }>;
	const tools = db.sqlite.prepare("SELECT tool_invocation_id, result_item_id FROM tool_invocations WHERE source_model_call_id=?")
		.all(call.model_call_id) as Array<{ tool_invocation_id: string; result_item_id: string | null }>;
	return new Set([...items.map((row) => row.item_id), ...tools.flatMap((row) => [row.tool_invocation_id, ...(row.result_item_id ? [row.result_item_id] : [])])]);
}