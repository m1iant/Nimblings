import { type JsonValue, normalizeHostedSearchActivity } from "../../../core";
import type { ModelUsageCostRates } from "../../costEstimation";
import type { ModelHostedToolCall, ModelResponse, ModelStreamEvent, ModelUrlCitation } from "../../response";
import { usageWithMetrics } from "../http/streamEvents";
import { isRecord, numberFrom, optionalNumber, stringFrom } from "../http/valueReaders";

export function openAiResponsesUrl(baseUrl: string | undefined): string {
	return `${(baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/g, "")}/responses`;
}

export function completedOpenAiResponse(
	event: Record<string, unknown>,
	options: {
		toolCallSeen?: boolean;
		commentaryMessageIds?: ReadonlySet<string>;
		latencyMs?: number;
		usageCostRates?: ModelUsageCostRates;
	} = {},
): ModelStreamEvent {
	const response =
		isRecord(event.response) && "status" in event.response
			? event.response
			: event;
	const completedOutput = openAiCompletedOutput(response, options.commentaryMessageIds);
	return {
		kind: "completed",
		response: {
			status: openAiResponseStatus(response),
			...(Array.isArray(response.output) ? { assistant_text: completedOutput.assistantText ?? "" }
				: completedOutput.assistantText ? { assistant_text: completedOutput.assistantText } : {}),
			...(completedOutput.hostedToolCalls.length > 0
				? { hosted_tool_calls: completedOutput.hostedToolCalls }
				: {}),
			...(completedOutput.citations.length > 0
				? { citations: completedOutput.citations }
				: {}),
			stop_reason: options.toolCallSeen
				? "tool_calls"
				: openAiStopReason(response),
			usage: usageWithMetrics(openAiUsage(response.usage), options),
			provider_metadata: openAiProviderMetadata(response),
		},
	};
}

const OPENAI_CITATION_LIMIT = 200;
const OPENAI_PROVENANCE_TEXT_LIMIT = 2_048;

export function openAiMessagePhase(value: unknown): "commentary" | "final_answer" | undefined {
	return value === "commentary" || value === "final_answer" ? value : undefined;
}

/** Summary sections and encrypted content of one finished reasoning item (done item or completed fallback). */
export function openAiReasoningItem(
	item: Record<string, unknown>,
	state: { parts: string[]; completed: boolean } | undefined,
): { item_id: string; summary: string[]; encrypted_content?: string } {
	const fromItem = Array.isArray(item.summary)
		? item.summary.flatMap((part) => isRecord(part) && typeof part.text === "string" ? [part.text] : [])
		: [];
	const summary = fromItem.length ? fromItem : (state?.parts ?? []).map((part) => part ?? "").filter((part) => part.length > 0);
	const encrypted = stringFrom(item.encrypted_content);
	return { item_id: String(item.id), summary, ...(encrypted ? { encrypted_content: encrypted } : {}) };
}

export function openAiMessageContent(item: Record<string, unknown>): { text: string; citations: ModelUrlCitation[]; refusal: boolean } {
	const rendered: string[] = [];
	const citations: ModelUrlCitation[] = [];
	let offset = 0;
	let refusal = false;
	for (const content of Array.isArray(item.content) ? item.content : []) {
		if (isRecord(content) && content.type === "refusal" && typeof content.refusal === "string") {
			// A refusal is the model's visible answer for this message; keep it as text and mark it.
			rendered.push(content.refusal);
			offset += content.refusal.length;
			refusal = true;
			continue;
		}
		if (!isRecord(content) || content.type !== "output_text") continue;
		const text = typeof content.text === "string" ? content.text : "";
		const local = openAiUrlCitations(content.annotations);
		citations.push(...local.map((citation) => ({ ...citation,
			...(citation.start_index !== undefined ? { start_index: citation.start_index + offset } : {}),
			...(citation.end_index !== undefined ? { end_index: citation.end_index + offset } : {}) })));
		rendered.push(renderOpenAiUrlCitations(text, local));
		offset += text.length;
	}
	return { text: rendered.join(""), citations, refusal };
}

function openAiCompletedOutput(response: Record<string, unknown>, commentaryMessageIds?: ReadonlySet<string>): {
	assistantText?: string;
	hostedToolCalls: ModelHostedToolCall[];
	citations: ModelUrlCitation[];
} {
	const hostedToolCalls: ModelHostedToolCall[] = [];
	const citations: ModelUrlCitation[] = [];
	const renderedText: string[] = [];
	let plainTextOffset = 0;
	for (const rawItem of Array.isArray(response.output) ? response.output : []) {
		if (!isRecord(rawItem)) continue;
		if (rawItem.type === "web_search_call") {
			const activity = normalizeHostedSearchActivity({provider_tool_call_id: rawItem.id, tool_id: "tool:web.search", status: rawItem.status, action: rawItem.action});
			if (activity) hostedToolCalls.push(activity);
			continue;
		}
		if (rawItem.type !== "message" || !Array.isArray(rawItem.content) || openAiMessagePhase(rawItem.phase) === "commentary" || (typeof rawItem.id === "string" && commentaryMessageIds?.has(rawItem.id))) {
			continue;
		}
		for (const rawContent of rawItem.content) {
			if (isRecord(rawContent) && rawContent.type === "refusal" && typeof rawContent.refusal === "string") {
				renderedText.push(rawContent.refusal);
				plainTextOffset += rawContent.refusal.length;
				continue;
			}
			if (!isRecord(rawContent) || rawContent.type !== "output_text") continue;
			const text = typeof rawContent.text === "string" ? rawContent.text : "";
			const localCitations = openAiUrlCitations(rawContent.annotations).slice(
				0,
				Math.max(0, OPENAI_CITATION_LIMIT - citations.length),
			);
			citations.push(
				...localCitations.map((citation) => ({
					...citation,
					...(citation.start_index !== undefined
						? { start_index: citation.start_index + plainTextOffset }
						: {}),
					...(citation.end_index !== undefined
						? { end_index: citation.end_index + plainTextOffset }
						: {}),
				})),
			);
			renderedText.push(renderOpenAiUrlCitations(text, localCitations));
			plainTextOffset += text.length;
		}
	}
	const assistantText = renderedText.join("");
	return {
		...(assistantText ? { assistantText } : {}),
		hostedToolCalls,
		citations,
	};
}

export function openAiHostedSearchActivity(event: Record<string, unknown>) {
	if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
		const item = isRecord(event.item) ? event.item : undefined;
		if (item?.type !== "web_search_call") return undefined;
		return normalizeHostedSearchActivity({provider_tool_call_id: item.id ?? event.item_id,
			tool_id: "tool:web.search", status: item.status, action: item.action});
	}
	const status = event.type === "response.web_search_call.in_progress" ? "in_progress"
		: event.type === "response.web_search_call.searching" ? "searching"
			: event.type === "response.web_search_call.completed" ? "completed" : undefined;
	return status ? normalizeHostedSearchActivity({provider_tool_call_id: event.item_id, tool_id: "tool:web.search", status}) : undefined;
}

function openAiUrlCitations(value: unknown): ModelUrlCitation[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((annotation) => {
		if (!isRecord(annotation) || annotation.type !== "url_citation") return [];
		const url = safeProviderHttpsUrl(annotation.url);
		if (!url) return [];
		const title = boundedProviderText(annotation.title);
		const startIndex = numberFrom(annotation.start_index);
		const endIndex = numberFrom(annotation.end_index);
		return [
			{
				type: "url_citation" as const,
				url,
				...(title ? { title } : {}),
				...(startIndex !== undefined ? { start_index: startIndex } : {}),
				...(endIndex !== undefined ? { end_index: endIndex } : {}),
			},
		];
	});
}

function renderOpenAiUrlCitations(
	text: string,
	citations: readonly ModelUrlCitation[],
): string {
	let rendered = text;
	let nextStart = text.length;
	for (const citation of [...citations].sort(
		(left, right) => (right.start_index ?? -1) - (left.start_index ?? -1),
	)) {
		const start = citation.start_index;
		const end = citation.end_index;
		if (
			start === undefined ||
			end === undefined ||
			start < 0 ||
			end <= start ||
			end > text.length ||
			end > nextStart
		) {
			continue;
		}
		const label = text.slice(start, end).replace(/[\\[\]]/g, "\\$&");
		rendered = `${rendered.slice(0, start)}[${label}](<${citation.url}>)${rendered.slice(end)}`;
		nextStart = start;
	}
	return rendered;
}

function boundedProviderText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, OPENAI_PROVENANCE_TEXT_LIMIT) : undefined;
}

function safeProviderHttpsUrl(value: unknown): string | undefined {
	if (
		typeof value !== "string" ||
		value.length > OPENAI_PROVENANCE_TEXT_LIMIT
	) {
		return undefined;
	}
	try {
		const parsed = new URL(value);
		if (
			parsed.protocol !== "https:" ||
			!parsed.hostname ||
			parsed.username ||
			parsed.password
		) {
			return undefined;
		}
		return parsed.toString();
	} catch {
		return undefined;
	}
}

function openAiResponseStatus(
	response: Record<string, unknown>,
): ModelResponse["status"] {
	return response.status === "cancelled" || response.status === "failed"
		? response.status
		: "completed";
}

function openAiStopReason(
	response: Record<string, unknown>,
): ModelResponse["stop_reason"] {
	const status = stringFrom(response.status);
	if (status === "cancelled") return "cancelled";
	if (status === "failed") return "error";
	const incompleteReason = openAiIncompleteReason(response);
	if (incompleteReason === "max_output_tokens") return "length";
	if (incompleteReason === "content_filter") return "content_filter";
	if (status === "incomplete") return "unknown";
	return "stop";
}

function openAiIncompleteReason(
	response: Record<string, unknown>,
): string | undefined {
	const details = isRecord(response.incomplete_details)
		? response.incomplete_details
		: undefined;
	return stringFrom(details?.reason);
}

function openAiUsage(value: unknown): ModelResponse["usage"] | undefined {
	if (!isRecord(value)) return undefined;
	const inputDetails = isRecord(value.input_tokens_details)
		? value.input_tokens_details
		: undefined;
	const outputDetails = isRecord(value.output_tokens_details)
		? value.output_tokens_details
		: undefined;
	return {
		input_tokens: optionalNumber(value.input_tokens),
		output_tokens: optionalNumber(value.output_tokens),
		reasoning_tokens: optionalNumber(outputDetails?.reasoning_tokens),
		cached_input_tokens: optionalNumber(inputDetails?.cached_tokens),
		total_tokens: optionalNumber(value.total_tokens),
		provider_usage: value as Record<string, JsonValue>,
	};
}

export function openAiReasoningDeltaText(
	event: Record<string, unknown>,
): string | undefined {
	const delta = stringFrom(event.delta) ?? stringFrom(event.text);
	return delta && delta.length > 0 ? delta : undefined;
}

function openAiProviderMetadata(
	response: Record<string, unknown>,
): ModelResponse["provider_metadata"] {
	const metadata: Record<string, JsonValue> = {};
	if (typeof response.id === "string")
		metadata.provider_response_id = response.id;
	if (typeof response.status === "string")
		metadata.provider_status = response.status;
	const incompleteReason = openAiIncompleteReason(response);
	if (incompleteReason) metadata.provider_incomplete_reason = incompleteReason;
	return metadata;
}

export function openAiErrorMessage(event: Record<string, unknown>): string {
	const responseError =
		isRecord(event.response) && isRecord(event.response.error)
			? event.response.error
			: undefined;
	const error = isRecord(event.error)
		? event.error
		: responseError ?? event;
	if (typeof error.message === "string" && error.message.trim()) {
		return error.message;
	}
	if (typeof event.error === "string" && event.error.trim()) {
		return event.error;
	}
	return "OpenAI Responses API stream returned an error event.";
}
