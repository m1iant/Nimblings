import type { JsonValue } from "../../core";
import type { ReasoningItemSnapshot } from "../../core";

/** json_body.kind of a `system` conversation Item that stores one provider reasoning item. */
export const REASONING_ITEM_KIND = "reasoning";

/**
 * Stored shape of a provider reasoning item. The summary is the readable trace shown
 * to people; the encrypted content is opaque and only ever replayed to the same model.
 */
export function reasoningItemBody(snapshot: ReasoningItemSnapshot): JsonValue {
	return {
		kind: REASONING_ITEM_KIND,
		provider_item_id: snapshot.item_id,
		summary: [...snapshot.summary],
		...(snapshot.encrypted_content ? { encrypted_content: snapshot.encrypted_content } : {}),
		provider_id: snapshot.provider_id,
		model_id: snapshot.model_id,
	};
}

export function parseReasoningItemBody(body: unknown): ReasoningItemSnapshot | undefined {
	const parsed: unknown = typeof body === "string" ? safeParse(body) : body;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.kind !== REASONING_ITEM_KIND) return undefined;
	if (typeof record.provider_item_id !== "string" || typeof record.provider_id !== "string" || typeof record.model_id !== "string") return undefined;
	const summary = Array.isArray(record.summary) ? record.summary.filter((part): part is string => typeof part === "string") : [];
	return {
		item_id: record.provider_item_id,
		summary,
		...(typeof record.encrypted_content === "string" && record.encrypted_content.length > 0 ? { encrypted_content: record.encrypted_content } : {}),
		provider_id: record.provider_id,
		model_id: record.model_id,
	};
}

function safeParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
