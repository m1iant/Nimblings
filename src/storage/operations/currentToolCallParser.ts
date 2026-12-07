import type { JsonObject, JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";
import { parseJsonValue } from "../utils";

export type CurrentModelToolCallItem = {
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	producer_turn_id: string;
	model_tool_call_id: string;
	tool_id: string;
	arguments_json: JsonValue;
	provider_metadata?: JsonObject;
};

/**
 * Parses only the normalized durable Tool-call Item shape. Historical request
 * manifests and Tool-spec snapshots are intentionally not consulted.
 */
export function readCurrentModelToolCallItemSync(
	tx: StorageReader,
	itemId: string,
): CurrentModelToolCallItem | null {
	const row = tx.sqlite
		.prepare(
			`
			SELECT item_id, conversation_id, item_ordinal, producer_turn_id,
			       item_kind, json_body
			FROM conversation_items WHERE item_id=?
		`,
		)
		.get(itemId) as
		| {
				item_id: string;
				conversation_id: string;
				item_ordinal: number;
				producer_turn_id: string | null;
				item_kind: string;
				json_body: string | null;
		  }
		| undefined;
	if (!row) return null;
	return parseCurrentModelToolCallItem({
		...row,
		json_body: parseJsonValue(row.json_body),
	});
}

/** The same normalized parser for already-hydrated Items and batched reads. */
export function parseCurrentModelToolCallItem(row: {
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	producer_turn_id?: string | null;
	item_kind: string;
	json_body?: JsonValue;
}): CurrentModelToolCallItem | null {
	const body = row.json_body;
	if (
		row.item_kind !== "tool_call" ||
		!row.producer_turn_id ||
		!isRecord(body) ||
		!hasOnlyKeys(body, [
			"model_tool_call_id",
			"tool_id",
			"arguments_json",
			"provider_metadata",
		]) ||
		typeof body.model_tool_call_id !== "string" ||
		body.model_tool_call_id.length === 0 ||
		typeof body.tool_id !== "string" ||
		body.tool_id.length === 0 ||
		body.arguments_json === undefined ||
		(body.provider_metadata !== undefined &&
			body.provider_metadata !== null &&
			!isRecord(body.provider_metadata))
	) {
		return null;
	}
	return {
		item_id: row.item_id,
		conversation_id: row.conversation_id,
		item_ordinal: row.item_ordinal,
		producer_turn_id: row.producer_turn_id,
		model_tool_call_id: body.model_tool_call_id,
		tool_id: body.tool_id,
		arguments_json: body.arguments_json,
		...(isRecord(body.provider_metadata)
			? { provider_metadata: body.provider_metadata }
			: {}),
	};
}

function isRecord(value: JsonValue | undefined): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(
	value: Record<string, unknown>,
	allowed: readonly string[],
): boolean {
	const accepted = new Set(allowed);
	return Object.keys(value).every((key) => accepted.has(key));
}
