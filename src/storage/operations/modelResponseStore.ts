import type {
	AssistantOutputPart,
	ModelResponse,
} from "../../model";
import type { JsonObject, JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";
import { parseJsonValue, stableJson } from "../utils";
import { readModelHostedToolCallsSync } from "./modelHostedSearchFacts";
import { readAssistantMessagePhase, readAssistantMessageRefusal } from "../conversations/messagePhase";
import { parseReasoningItemBody } from "../conversations/reasoningItem";

export function materializeModelResponseSync(
	tx: StorageReader,
	modelCallId: string,
): ModelResponse | null {
	const row = tx.sqlite
		.prepare(`
			SELECT call.model_call_id, call.turn_id, turn_row.conversation_id,
			       call.response_first_item_id, call.response_last_item_id,
			       call.usage_json, call.stop_reason, call.error_json,
			       operation.operation_status, operation.outcome
			FROM model_calls call
			JOIN operations operation ON operation.operation_id=call.model_call_id
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			WHERE call.model_call_id=?
		`)
		.get(modelCallId) as ModelResponseSqlRow | undefined;
	if (
		!row ||
		row.operation_status === "starting" ||
		row.operation_status === "running"
	) {
		return null;
	}
	const outputParts = readResponseItemRange(tx, row);
	const hostedToolCalls = readModelHostedToolCallsSync(tx, modelCallId);
	const assistantText = outputParts
		.filter(
			(
				part,
			): part is Extract<AssistantOutputPart, { kind: "assistant_text" }> =>
				part.kind === "assistant_text" && part.message_phase !== "commentary",
		)
		.map((part) => part.text)
		.join("");
	const toolCalls = outputParts
		.filter(
			(part): part is Extract<AssistantOutputPart, { kind: "tool_call" }> =>
				part.kind === "tool_call",
		)
		.map((part) => part.tool_call);
	return {
		status: responseStatus(row.outcome),
		...(assistantText ? { assistant_text: assistantText } : {}),
		...(outputParts.length > 0 ? { output_parts: outputParts } : {}),
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
		...(hostedToolCalls.length > 0 ? { hosted_tool_calls: hostedToolCalls } : {}),
		...(row.stop_reason
			? { stop_reason: row.stop_reason as ModelResponse["stop_reason"] }
			: {}),
		...(row.usage_json
			? { usage: parseJsonValue(row.usage_json) as ModelResponse["usage"] }
			: {}),
		...(row.error_json
			? { error: parseJsonValue(row.error_json) as ModelResponse["error"] }
			: {}),
	};
}

export function materializeModelResponseTextSync(
	tx: StorageReader,
	modelCallId: string,
): string | null {
	const response = materializeModelResponseSync(tx, modelCallId);
	return response ? stableJson(response) : null;
}

export function readModelToolCallItemSync(
	tx: StorageReader,
	input: {
		model_call_id: string;
		model_tool_call_id: string;
		tool_id: string;
	},
): {
	item_id: string;
	arguments_json: JsonValue;
} {
	const rows = tx.sqlite
		.prepare(`
			SELECT item.item_id, item.json_body
			FROM model_calls call
			JOIN turns turn_row ON turn_row.turn_id=call.turn_id
			JOIN conversation_items first_item ON first_item.item_id=call.response_first_item_id
			JOIN conversation_items last_item ON last_item.item_id=call.response_last_item_id
			JOIN conversation_items item
			  ON item.conversation_id=turn_row.conversation_id
			 AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
			WHERE call.model_call_id=? AND item.item_kind='tool_call'
			  AND item.producer_turn_id=call.turn_id
			  AND json_extract(item.json_body, '$.tool_id')=?
			  AND json_extract(item.json_body, '$.model_tool_call_id')=?
			ORDER BY item.item_ordinal
		`)
		.all(
			input.model_call_id,
			input.tool_id,
			input.model_tool_call_id,
		) as Array<{ item_id: string; json_body: string }>;
	if (rows.length !== 1) {
		throw new Error(
			rows.length === 0
				? "Model-origin ToolInvocation source item is missing."
				: "Model-origin ToolInvocation source item is duplicated.",
		);
	}
	const item = rows[0];
	const body = parseJsonValue(item?.json_body);
	if (
		!item ||
		!isObject(body) ||
		!hasOnlyKeys(body, [
			"model_tool_call_id",
			"tool_id",
			"arguments_json",
			"provider_metadata",
		]) ||
		body.tool_id !== input.tool_id ||
		body.model_tool_call_id !== input.model_tool_call_id ||
		body.arguments_json === undefined ||
		(body.provider_metadata !== null &&
			body.provider_metadata !== undefined &&
			!isObject(body.provider_metadata))
	) {
		throw new Error(
			"Model-origin ToolInvocation source item identity mismatches.",
		);
	}
	return {
		item_id: item.item_id,
		arguments_json: body.arguments_json,
	};
}

function readResponseItemRange(
	tx: StorageReader,
	row: ModelResponseSqlRow,
): AssistantOutputPart[] {
	if (!row.response_first_item_id && !row.response_last_item_id) {
		if (row.outcome === "success") {
			throw new Error(
				`ModelResponse ${row.model_call_id} has no response range.`,
			);
		}
		return [];
	}
	if (!row.response_first_item_id || !row.response_last_item_id) {
		throw new Error("ModelResponse item range is incomplete.");
	}
	const first = readCurrentConversationItem(tx, row.response_first_item_id);
	const last = readCurrentConversationItem(tx, row.response_last_item_id);
	if (
		!first ||
		!last ||
		first.conversation_id !== row.conversation_id ||
		last.conversation_id !== row.conversation_id ||
		first.producer_turn_id !== row.turn_id ||
		last.producer_turn_id !== row.turn_id ||
		first.item_ordinal > last.item_ordinal
	) {
		throw new Error("ModelResponse item range is invalid.");
	}
	const rows = tx.sqlite
		.prepare(`
			SELECT item_id, conversation_id, item_ordinal, item_kind, text_body,
			       json_body, producer_turn_id
			FROM conversation_items
			WHERE conversation_id=? AND item_ordinal BETWEEN ? AND ?
			ORDER BY item_ordinal
		`)
		.all(row.conversation_id, first.item_ordinal, last.item_ordinal) as
		| CurrentConversationItemSqlRow[];
	if (rows.length !== last.item_ordinal - first.item_ordinal + 1) {
		throw new Error("ModelResponse item range is not contiguous.");
	}
	return rows.map((item) => {
		if (item.producer_turn_id !== row.turn_id) {
			throw new Error(
				`ModelResponse item ${item.item_id} has another producer.`,
			);
		}
		if (item.item_kind === "assistant_output" && item.text_body !== null) {
			const messagePhase = readAssistantMessagePhase(tx, item.item_id);
			const refusal = readAssistantMessageRefusal(tx, item.item_id);
			return { kind: "assistant_text", text: item.text_body,
				...(messagePhase ? { message_phase: messagePhase } : {}), ...(refusal ? { refusal: true } : {}) };
		}
		if (item.item_kind === "system") {
			const reasoning = parseReasoningItemBody(item.json_body);
			if (reasoning) {
				return { kind: "reasoning", item_id: reasoning.item_id, summary: reasoning.summary,
					...(reasoning.encrypted_content ? { encrypted_content: reasoning.encrypted_content } : {}) } satisfies AssistantOutputPart;
			}
		}
		const body = parseJsonValue(item.json_body);
		if (
			item.item_kind === "tool_call" &&
			isObject(body) &&
			hasOnlyKeys(body, [
				"model_tool_call_id",
				"tool_id",
				"arguments_json",
				"provider_metadata",
			]) &&
			typeof body.model_tool_call_id === "string" &&
			typeof body.tool_id === "string" &&
			body.arguments_json !== undefined &&
			(body.provider_metadata === null ||
				body.provider_metadata === undefined ||
				isObject(body.provider_metadata))
		) {
			return {
				kind: "tool_call",
				tool_call: {
					tool_call_id: body.model_tool_call_id,
					tool_id: body.tool_id,
					arguments_json: body.arguments_json,
					...(isObject(body.provider_metadata)
						? {
								provider_metadata: body.provider_metadata as Record<
									string,
									JsonValue
								>,
							}
						: {}),
				},
			} satisfies AssistantOutputPart;
		}
		throw new Error(`Unexpected ModelResponse item ${item.item_id}.`);
	});
}

function readCurrentConversationItem(
	tx: StorageReader,
	itemId: string,
): CurrentConversationItemSqlRow | undefined {
	return tx.sqlite
		.prepare(`
			SELECT item_id, conversation_id, item_ordinal, item_kind, text_body,
			       json_body, producer_turn_id
			FROM conversation_items WHERE item_id=?
		`)
		.get(itemId) as CurrentConversationItemSqlRow | undefined;
}

function responseStatus(outcome: string | null): ModelResponse["status"] {
	if (outcome === "success") return "completed";
	if (outcome === "cancelled") return "cancelled";
	if (outcome === "interrupted") return "interrupted";
	return "failed";
}

function isObject(value: unknown): value is JsonObject {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(
	record: Record<string, unknown>,
	allowed: readonly string[],
): boolean {
	const keys = new Set(allowed);
	return Object.keys(record).every((key) => keys.has(key));
}

type ModelResponseSqlRow = {
	model_call_id: string;
	turn_id: string;
	conversation_id: string;
	operation_status: string;
	outcome: string | null;
	response_first_item_id: string | null;
	response_last_item_id: string | null;
	usage_json: string | null;
	stop_reason: string | null;
	error_json: string | null;
};

type CurrentConversationItemSqlRow = {
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	item_kind: string;
	text_body: string | null;
	json_body: string | null;
	producer_turn_id: string | null;
};
