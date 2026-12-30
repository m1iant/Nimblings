import type { JsonValue, ModelReasoningEffort } from "../../../core";
import type { ModelProviderClock, ModelProviderFetch } from "../../../codexAccount";
import { anthropicMessagesRequestBody } from "./messagesRequestBody";
import { ProviderRequestLifetime } from "../http/requestLifetime";
import { readProviderSseJsonEvents } from "../http/sse";
import { createProviderToolMappings, providerToolCallFromFunction } from "../http/toolNameMapping";
import type { ModelUsageCostRates } from "../../costEstimation";
import type { AdapterStreamInput } from "../adapter";
import type { ModelResponse, ModelStreamEvent } from "../../response";
import { finishProviderStream, openProviderStream, providerStreamFailure } from "../http/httpExchange";
import { failedProviderStreamError } from "../http/providerErrors";
import type { ResolvedRealProviderRequestAuth } from "../http/requestAuth";
import { elapsedMs, failedProviderEvent, modelCancellationEvent, providerToolCallStartedEvent, usageWithMetrics } from "../http/streamEvents";
import { isRecord, numberFrom, optionalNumber, stringFrom, sumOptionalNumbers } from "../http/valueReaders";

export async function* streamAnthropicMessages(
	input: AdapterStreamInput,
	config: {
		auth: ResolvedRealProviderRequestAuth;
		fetch: ModelProviderFetch;
		now: ModelProviderClock;
		defaultReasoningEffort?: ModelReasoningEffort;
		usageCostRates?: ModelUsageCostRates;
		lifetime: ProviderRequestLifetime;
	},
): AsyncIterable<ModelStreamEvent> {
	const toolMappings = createProviderToolMappings(input.request.tools);
	const requestBody = anthropicMessagesRequestBody(input, toolMappings, undefined, {
		defaultReasoningEffort: config.defaultReasoningEffort,
	});
	const abortSignal = config.lifetime.signal;
	const startedAtMs = config.now();
	if (!requestBody) {
		yield failedProviderEvent(
			input,
			"adapter_mapping_error",
			"Anthropic Messages API requests require at least one non-system message.",
		);
		return;
	}
	const preflightCancellation = modelCancellationEvent(input, abortSignal);
	if (preflightCancellation) {
		yield preflightCancellation;
		return;
	}

	const response = yield* openProviderStream(input, {
		providerName: "Anthropic",
		url: anthropicMessagesUrl(config.auth.baseUrl),
		body: requestBody,
		redactionReason: config.auth.redactionReason,
		headers: () => ({
			...config.auth.headers,
			"anthropic-version": "2023-06-01",
			"content-type": "application/json",
			accept: "text/event-stream",
		}),
		fetch: config.fetch,
		now: config.now,
		lifetime: config.lifetime,
	});
	if (!response) return;

	yield {kind:"request_progress",progress:{phase:"awaiting_output",evidence:"http_success_headers"}};
	const events: unknown[] = [];
	const toolStates = new Map<number, AnthropicToolCallState>();
	let terminalSeen = false;
	let messageId: string | undefined;
	let stopReason: string | undefined;
	let usage: ModelResponse["usage"] | undefined;
	try {
		for await (const event of readProviderSseJsonEvents(response.body, config.lifetime)) {
			const cancellation = modelCancellationEvent(input, abortSignal);
			if (cancellation) {
				yield cancellation;
				return;
			}
			if (event === "[DONE]") break;
			if (!isRecord(event)) continue;
			events.push(event);

			const type = typeof event.type === "string" ? event.type : "";
			if (terminalSeen) continue;
			if (type === "message_start") {
				if (isRecord(event.message)) {
					if (typeof event.message.id === "string" && event.message.id.length > 0)
						yield {kind:"request_progress",progress:{phase:"awaiting_output",evidence:"provider_acknowledgement"}};
					if (typeof event.message.id === "string")
						messageId = event.message.id;
					usage = mergeAnthropicUsage(usage, event.message.usage);
				}
				continue;
			}
			if (type === "content_block_delta") {
				const delta = isRecord(event.delta) ? event.delta : undefined;
				if (delta?.type === "text_delta" && typeof delta.text === "string") {
					if (delta.text.length > 0)
						yield { kind: "text_delta", text: delta.text };
				}
				if (
					delta?.type === "thinking_delta" &&
					typeof delta.thinking === "string" &&
					delta.thinking.length > 0
				) {
					yield { kind: "reasoning_delta", text: delta.thinking };
				}
				if (
					delta?.type === "input_json_delta" &&
					typeof delta.partial_json === "string"
				) {
					const state = anthropicToolStateForDelta(toolStates, event);
					if (state) {
						state.argumentsText += delta.partial_json;
						yield {
							kind: "tool_call_delta",
							tool_call_id: state.providerCallId,
							delta: { arguments_delta: delta.partial_json },
						};
					}
				}
				continue;
			}
			if (type === "content_block_start") {
				const state = rememberAnthropicToolCall(toolStates, event);
				const started = state
					? providerToolCallStartedEvent(
							toolMappings,
							state.providerName,
							state.providerCallId,
						)
					: undefined;
				if (started) yield started;
				continue;
			}
			if (type === "content_block_stop") {
				const state = anthropicToolStateForDelta(toolStates, event);
				if (state) {
					const parsed = providerToolCallFromFunction({
						mappings: toolMappings,
						providerName: state.providerName,
						argumentsText: state.argumentsText,
						providerCallId: state.providerCallId,
					});
					if (!parsed.ok) {
						terminalSeen = true;
						yield failedProviderEvent(
							input,
							"provider_stream_protocol_error",
							parsed.message,
							{ retryable: false },
						);
						return;
					}
					const blockIndex =
						typeof event.index === "number" && Number.isInteger(event.index) && event.index >= 0
							? event.index
							: undefined;
					yield {
						kind: "tool_call_completed",
						tool_call: parsed.toolCall,
						...(blockIndex !== undefined ? { output_index: blockIndex } : {}),
					};
				}
				continue;
			}
			if (type === "message_delta") {
				if (
					isRecord(event.delta) &&
					typeof event.delta.stop_reason === "string"
				) {
					stopReason = event.delta.stop_reason;
				}
				usage = mergeAnthropicUsage(usage, event.usage);
				continue;
			}
			if (type === "message_stop") {
				terminalSeen = true;
				yield completedAnthropicResponse({
					messageId,
					stopReason,
					usage,
					latencyMs: elapsedMs(startedAtMs, config.now()),
					usageCostRates: config.usageCostRates,
				});
				break;
			}
			if (type === "error") {
				terminalSeen = true;
				yield failedProviderStreamError(
					input,
					event,
					anthropicErrorMessage(event),
				);
				break;
			}
		}
	} catch (error) {
		yield* providerStreamFailure(input, "Anthropic", error, abortSignal);
		return;
	}

	yield* finishProviderStream(input, {
		response,
		eventCount: events.length,
		terminalSeen,
		abortSignal,
		missingTerminalMessage: "Anthropic Messages API stream ended before message_stop.",
	});
}

function anthropicMessagesUrl(baseUrl: string | undefined): string {
	return `${(baseUrl ?? "https://api.anthropic.com/v1").replace(/\/+$/g, "")}/messages`;
}

function completedAnthropicResponse(input: {
	messageId?: string;
	stopReason?: string;
	usage?: ModelResponse["usage"];
	latencyMs?: number;
	usageCostRates?: ModelUsageCostRates;
}): ModelStreamEvent {
	return {
		kind: "completed",
		response: {
			status: "completed",
			stop_reason: anthropicStopReason(input.stopReason),
			usage: usageWithMetrics(input.usage, input),
			provider_metadata: anthropicProviderMetadata(input),
		},
	};
}

function anthropicStopReason(
	value: string | undefined,
): ModelResponse["stop_reason"] {
	if (value === "max_tokens") return "length";
	if (value === "tool_use") return "tool_calls";
	if (value === "end_turn" || value === "stop_sequence") return "stop";
	return value ? "unknown" : "stop";
}

function mergeAnthropicUsage(
	current: ModelResponse["usage"] | undefined,
	value: unknown,
): ModelResponse["usage"] | undefined {
	if (!isRecord(value)) return current;
	const inputTokens =
		optionalNumber(value.input_tokens) ?? current?.input_tokens;
	const outputTokens =
		optionalNumber(value.output_tokens) ?? current?.output_tokens;
	const cachedInputTokens =
		sumOptionalNumbers(
			optionalNumber(value.cache_read_input_tokens),
			optionalNumber(value.cache_creation_input_tokens),
		) ?? current?.cached_input_tokens;
	return {
		input_tokens: inputTokens,
		output_tokens: outputTokens,
		cached_input_tokens: cachedInputTokens,
		total_tokens:
			typeof inputTokens === "number" && typeof outputTokens === "number"
				? inputTokens + outputTokens
				: current?.total_tokens,
		provider_usage: {
			...(current?.provider_usage ?? {}),
			...(value as Record<string, JsonValue>),
		},
	};
}

function anthropicProviderMetadata(input: {
	messageId?: string;
	stopReason?: string;
}): ModelResponse["provider_metadata"] {
	const metadata: Record<string, JsonValue> = {};
	if (input.messageId) metadata.provider_message_id = input.messageId;
	if (input.stopReason) metadata.provider_stop_reason = input.stopReason;
	return metadata;
}

function anthropicErrorMessage(event: Record<string, unknown>): string {
	const error = isRecord(event.error) ? event.error : event;
	return typeof error.message === "string"
		? error.message
		: "Anthropic Messages API stream returned an error event.";
}

type AnthropicToolCallState = {
	providerCallId: string;
	providerName: string;
	argumentsText: string;
};

function rememberAnthropicToolCall(
	states: Map<number, AnthropicToolCallState>,
	event: Record<string, unknown>,
): AnthropicToolCallState | undefined {
	const index = numberFrom(event.index);
	const contentBlock = isRecord(event.content_block)
		? event.content_block
		: undefined;
	if (index === undefined || contentBlock?.type !== "tool_use") {
		return undefined;
	}
	const providerCallId = stringFrom(contentBlock.id);
	const providerName = stringFrom(contentBlock.name);
	if (!providerCallId || !providerName) return undefined;
	const state = {
		providerCallId,
		providerName,
		argumentsText: "",
	};
	states.set(index, state);
	return state;
}

function anthropicToolStateForDelta(
	states: Map<number, AnthropicToolCallState>,
	event: Record<string, unknown>,
): AnthropicToolCallState | undefined {
	const index = numberFrom(event.index);
	return index === undefined ? undefined : states.get(index);
}
