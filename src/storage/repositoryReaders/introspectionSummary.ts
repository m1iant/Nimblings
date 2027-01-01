import { conversationInputText, parseStoredConversationInput, type JsonValue } from "../../core";
import {
	asObject,
	contentSummary,
	json,
	readContent,
} from "../../introspection";
import { boundedList } from "../../introspection";
import type { IntrospectionRequest } from "../../introspection";
import type { IntrospectionListResult } from "../../introspection";
import type { StorageTransaction, StorageReader } from "../types";
import { parseJsonValue } from "../utils";

/** An internal scan bound, distinct from the visible list bound. */
export const INTROSPECTION_SCAN_LIMIT = 500;
export const candidateLimit = (request: IntrospectionRequest) =>
	request.grep ? INTROSPECTION_SCAN_LIMIT : 60;

export function buildIntrospectionList(
	items: readonly JsonValue[],
	request: IntrospectionRequest,
	more = false,
	scanned = items.length,
): JsonValue {
	const limit = candidateLimit(request);
	return {
		...asObject(boundedList(items, { max: limit, more })),
		scan_complete: !more && items.length <= limit,
		scanned: Math.min(scanned, limit),
	};
}

export function buildIntrospectionPage(
	result: IntrospectionListResult,
	request: IntrospectionRequest,
	map: (row: Record<string, JsonValue>) => JsonValue,
): JsonValue {
	if (Array.isArray(result))
		return buildIntrospectionList(
			result.map((row) => map(asObject(row))),
			request,
		);
	const page = result as Exclude<IntrospectionListResult, readonly JsonValue[]>;
	return buildIntrospectionList(
		page.items.map((row) => map(asObject(row))),
		request,
		!page.search_exhausted,
		page.inspected_count,
	);
}

export function pick(
	source: Record<string, JsonValue>,
	keys: readonly string[],
): Record<string, JsonValue> {
	return Object.fromEntries(
		keys
			.filter((key) => source[key] !== undefined)
			.map((key) => [key, source[key]!]),
	);
}

export function summaryText(
	value: string | undefined,
	request: IntrospectionRequest,
	max = 240,
): string | undefined {
	if (value === undefined || request.grep) return value;
	const chars = Array.from(value);
	return chars.length > max ? `${chars.slice(0, max).join("")}…` : value;
}

/** Small values preserve their type, including null and empty strings. */
export function summaryValue(
	value: JsonValue | undefined,
	request: IntrospectionRequest,
): JsonValue {
	if (value === undefined)
		return {
			available: false,
			reason: "This field was not persisted for this object.",
		};
	if (request.grep || Buffer.byteLength(JSON.stringify(value)) <= 2048)
		return { available: true, ...asObject(contentSummary(value)), value };
	return {
		available: true,
		...asObject(contentSummary(value)),
		complete: false,
	};
}

export function duration(
	source: Record<string, JsonValue>,
): Record<string, JsonValue> {
	const start = source.started_at ?? source.created_at;
	const end = source.terminal_at;
	if (typeof start !== "string" || typeof end !== "string") return {};
	const ms = Date.parse(end) - Date.parse(start);
	return Number.isFinite(ms) && ms >= 0 ? { duration_ms: ms } : {};
}

export function messageBody(row: Record<string, JsonValue>): {
	text?: string;
	body?: JsonValue;
	attachments: JsonValue[];
} {
	const body =
		typeof row.json_body === "string"
			? parseJsonValue(row.json_body)
			: (row.json_body ?? undefined);
	if (typeof row.text_body === "string")
		return { text: row.text_body, body, attachments: [] };
	const object = asObject(body);
	if (Array.isArray(object.parts)) {
		const stored = parseStoredConversationInput(object);
		return {
			text: conversationInputText(stored.parts),
			body,
			attachments: stored.parts.flatMap((part, ordinal) =>
				part.type === "image" || part.type === "file"
					? [
							json({
								artifact_id: part.artifact_id,
								...(part.filename ? { filename: part.filename } : {}),
								mime: part.mime,
								size_bytes: part.size_bytes,
								part_ordinal: ordinal,
							}),
						]
					: [],
			),
		};
	}
	return { body, attachments: [] };
}

export function messageAtSnapshot(
	tx: StorageReader,
	snapshot: number,
	itemId: string,
): Record<string, JsonValue> | undefined {
	return tx.sqlite
		.prepare(`SELECT item.*, published.occurred_at AS occurred_at
		FROM conversation_items item JOIN events published ON published.subject_kind='conversation_item'
		AND published.subject_id=item.item_id AND published.event_type='conversation_item.published'
		WHERE item.item_id=? AND published.event_seq<=?`)
		.get(itemId, snapshot) as Record<string, JsonValue> | undefined;
}

export function latestMessage(
	tx: StorageReader,
	snapshot: number,
	owner: { conversationId?: string; turnId?: string },
	assistantOnly = false,
): Record<string, JsonValue> | undefined {
	return tx.sqlite
		.prepare(`SELECT item.*, published.occurred_at AS occurred_at
		FROM conversation_items item JOIN events published ON published.subject_kind='conversation_item'
		AND published.subject_id=item.item_id AND published.event_type='conversation_item.published'
		WHERE published.event_seq<=? AND ${owner.turnId ? "item.producer_turn_id=?" : "item.conversation_id=?"}
		${assistantOnly ? "AND item.item_kind IN ('assistant_output','result_handoff')" : ""}
		ORDER BY published.event_seq DESC LIMIT 1`)
		.get(snapshot, owner.turnId ?? owner.conversationId!) as
		| Record<string, JsonValue>
		| undefined;
}

export function messageSummary(
	tx: StorageReader,
	row: Record<string, JsonValue>,
	request: IntrospectionRequest,
): Record<string, JsonValue> {
	const { text, body, attachments } = messageBody(row);
	const object = asObject(body);
	const kind = String(row.item_kind);
	const tool = kind === "tool_call" || kind === "tool_result";
	const invocation = tool
		? (tx.sqlite
				.prepare(
					`SELECT tool_invocation_id,tool_id FROM tool_invocations WHERE ${kind === "tool_call" ? "source_tool_call_item_id" : "result_item_id"}=?`,
				)
				.get(String(row.item_id)) as Record<string, JsonValue> | undefined)
		: undefined;
	return asObject(
		json({
			...pick(row, [
				"item_id",
				"conversation_id",
				"turn_id",
				"item_kind",
				"item_ordinal",
				"occurred_at",
				"event_seq",
			]),
			role: kind === "user_input" ? "user" : tool ? "tool" : "assistant",
			...(tool
				? {
						tool_id: invocation?.tool_id ?? object.tool_id,
						tool_invocation_id: invocation?.tool_invocation_id,
						summary:
							kind === "tool_call" ? "Tool call" : "Recorded tool result",
					}
				: {
						...(request.field
							? {}
							: request.grep && text !== undefined
								? { text: readContent(text) }
								: { preview: summaryText(text, request) }),
						text_chars: text === undefined ? 0 : Array.from(text).length,
					}),
			...(attachments.length ? { attachments } : {}),
		}),
	);
}
