import {
	type JsonValue,
} from "../../core";
import { linkToolResultNormalizedArtifactInTx } from "../operations/artifactLinkFactOwner";
import { insertEventInTx } from "../eventInsert";
import { publishPreparedArtifactRecordInTx } from "../operations/executionArtifactFactOwner";
import type {
	StorageTransaction,
} from "../types";
import type { PreparedToolResultItem } from "../operations/toolResultCodec";
import { newStorageId, nowIso, stableJson } from "../utils";

export function appendAcceptedItemInTx(
	tx: StorageTransaction,
	input: {
		item_id?: string;
		conversation_id: string;
		item_kind:
			| "user_input"
			| "assistant_output"
			| "tool_call"
			| "tool_result"
			| "result_handoff"
			| "system";
		text_body?: string;
		json_body?: JsonValue;
		message_phase?: "commentary" | "final_answer";
		/** The assistant message was a provider refusal; the text is the refusal explanation. */
		refusal?: boolean;
		producer_turn_id?: string;
		created_at?: string;
	},
): { item_id: string; item_ordinal: number } {
	if ((input.text_body === undefined) === (input.json_body === undefined)) {
		throw new Error(
			"ConversationItem requires exactly one body representation.",
		);
	}
	if (input.producer_turn_id) {
		const producer = tx.sqlite
			.prepare(`
				SELECT 1 FROM turns t
				LEFT JOIN node_runs n ON n.node_run_id=t.node_run_id
				LEFT JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
				WHERE t.turn_id=? AND t.conversation_id=?
				  AND t.status NOT IN ('completed','failed','cancelled','interrupted')
				  AND (n.node_run_id IS NULL OR (
				    n.status NOT IN ('succeeded','failed','cancelled','interrupted')
				    AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')
				  ))
			`)
			.get(input.producer_turn_id, input.conversation_id);
		if (!producer) {
			throw new Error(
				`conversation_item_producer_fenced: ${input.producer_turn_id}`,
			);
		}
	}
	const next = tx.sqlite
		.prepare(`
			SELECT COALESCE(MAX(item_ordinal), 0) + 1 AS item_ordinal
			FROM conversation_items WHERE conversation_id = ?
		`)
		.get(input.conversation_id) as { item_ordinal: number };
	const itemId = input.item_id ?? newStorageId("item");
	const createdAt = input.created_at ?? nowIso();
	tx.sqlite
		.prepare(`
			INSERT INTO conversation_items (
			  item_id, conversation_id, item_ordinal, item_kind, text_body,
			  json_body, producer_turn_id, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`)
		.run(
			itemId,
			input.conversation_id,
			next.item_ordinal,
			input.item_kind,
			input.text_body ?? null,
			input.json_body === undefined ? null : stableJson(input.json_body),
			input.producer_turn_id ?? null,
			createdAt,
		);
	insertEventInTx(tx, {
		event_type: "conversation_item.published",
		subject_kind: "conversation_item",
		subject_id: itemId,
		occurred_at: createdAt,
		payload: {
			...(input.message_phase ? { phase: input.message_phase } : {}),
			...(input.refusal ? { refusal: true } : {}),
		},
	});
	return { item_id: itemId, item_ordinal: next.item_ordinal };
}

export function appendAttachmentOnlyAcceptedUserItemInTx(
	tx: StorageTransaction,
	input: {
		item_id?: string;
		conversation_id: string;
		created_at?: string;
	},
): { item_id: string; item_ordinal: number } {
	const next = tx.sqlite
		.prepare(`
			SELECT COALESCE(MAX(item_ordinal), 0) + 1 AS item_ordinal
			FROM conversation_items WHERE conversation_id = ?
		`)
		.get(input.conversation_id) as { item_ordinal: number };
	const itemId = input.item_id ?? newStorageId("item");
	const createdAt = input.created_at ?? nowIso();
	tx.sqlite
		.prepare(`
			INSERT INTO conversation_items (
			  item_id, conversation_id, item_ordinal, item_kind, text_body,
			  json_body, producer_turn_id, created_at
			) VALUES (?, ?, ?, 'user_input', NULL, NULL, NULL, ?)
		`)
		.run(itemId, input.conversation_id, next.item_ordinal, createdAt);
	insertEventInTx(tx, {
		event_type: "conversation_item.published",
		subject_kind: "conversation_item",
		subject_id: itemId,
		occurred_at: createdAt,
		payload: {},
	});
	return { item_id: itemId, item_ordinal: next.item_ordinal };
}

export function appendPreparedToolResultItemInTx(
	tx: StorageTransaction,
	input: {
		item: PreparedToolResultItem;
		conversation_id: string;
		turn_id: string;
		created_at: string;
	},
): { item_id: string; item_ordinal: number } {
	const item = input.item;
	if (
		item.item_kind !== "tool_result" ||
		item.conversation_id !== input.conversation_id ||
		item.producer_turn_id !== input.turn_id
	) {
		throw new Error("Prepared ToolResult item owner mismatches.");
	}
	if ((item.json_body === undefined) === (item.artifact_id === undefined)) {
		throw new Error(
			"Prepared ToolResult item requires exactly one normalized body.",
		);
	}
	const next = tx.sqlite
		.prepare(`
			SELECT COALESCE(MAX(item_ordinal), 0) + 1 AS item_ordinal
			FROM conversation_items WHERE conversation_id = ?
		`)
		.get(input.conversation_id) as { item_ordinal: number };
	tx.sqlite
		.prepare(`
			INSERT INTO conversation_items (
			  item_id, conversation_id, item_ordinal, item_kind, text_body,
			  json_body, producer_turn_id, created_at
			) VALUES (?, ?, ?, 'tool_result', NULL, ?, ?, ?)
		`)
		.run(
			item.item_id,
			input.conversation_id,
			next.item_ordinal,
			item.json_body === undefined ? null : stableJson(item.json_body),
			input.turn_id,
			input.created_at,
		);
	insertEventInTx(tx, {
		event_type: "conversation_item.published",
		subject_kind: "conversation_item",
		subject_id: item.item_id,
		occurred_at: input.created_at,
		payload: {},
	});
	if (item.artifact_id) {
		// Item published, then its body Artifact, then the link (history rejects a link before its Item).
		publishPreparedArtifactRecordInTx(tx, item.artifact_id);
		linkToolResultNormalizedArtifactInTx(tx, {
			artifact_id: item.artifact_id,
			conversation_item_id: item.item_id,
			occurred_at: input.created_at,
		});
	}
	return { item_id: item.item_id, item_ordinal: next.item_ordinal };
}
