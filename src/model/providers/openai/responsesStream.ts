import type { ModelReasoningEffort } from "../../../core";
import type { ModelProviderClock, ModelProviderFetch } from "../../../codexAccount";
import { CodexStickyRouting } from "../codex/stickyRouting";
import { codexChatGptTransportModelId, openAiResponsesRequestBody } from "./responsesRequestBody";
import { ProviderRequestLifetime } from "../http/requestLifetime";
import { readProviderSseJsonEvents } from "../http/sse";
import { createProviderToolMappings, providerToolCallFromFunction, splitEmbeddedThoughtSignature } from "../http/toolNameMapping";
import { ProviderRequestDiagnosticsTracker, providerResponseDiagnostics } from "../http/requestDiagnostics";
import type { ModelUsageCostRates } from "../../costEstimation";
import type { AdapterStreamInput } from "../adapter";
import type { ModelStreamEvent } from "../../response";
import { finishProviderStream, openProviderStream, providerStreamFailure } from "../http/httpExchange";
import { failedProviderStreamError } from "../http/providerErrors";
import type { ResolvedRealProviderRequestAuth } from "../http/requestAuth";
import { elapsedMs, failedProviderEvent, modelCancellationEvent, providerToolCallStartedEvent } from "../http/streamEvents";
import { isRecord, stringFrom } from "../http/valueReaders";
import { completedOpenAiResponse, openAiErrorMessage, openAiHostedSearchActivity, openAiMessageContent, openAiMessagePhase, openAiReasoningDeltaText, openAiReasoningItem, openAiResponsesUrl } from "./responsesOutput";

export async function* streamOpenAiResponses(
	input: AdapterStreamInput,
	config: {
		auth: ResolvedRealProviderRequestAuth;
		fetch: ModelProviderFetch;
		now: ModelProviderClock;
		defaultReasoningEffort?: ModelReasoningEffort;
		usageCostRates?: ModelUsageCostRates;
		lifetime: ProviderRequestLifetime;
		/** Present only for the Codex ChatGPT backend. */
		routing?: CodexStickyRouting;
		diagnostics: ProviderRequestDiagnosticsTracker;
	},
): AsyncIterable<ModelStreamEvent> {
	const toolMappings = createProviderToolMappings(input.request.tools);
	const requestBody = openAiResponsesRequestBody(input, toolMappings, {
		modelId: config.auth.usesCodexChatGptModelRouting
			? codexChatGptTransportModelId(input.request.model.model_id)
			: input.request.model.model_id,
		requireInstructions: config.auth.requiresInstructions,
		storeFalse: config.auth.requiresStoreFalse,
		omitMaxOutputTokens: config.auth.omitsMaxOutputTokens,
		defaultReasoningEffort: config.defaultReasoningEffort,
	});
	const abortSignal = config.lifetime.signal;
	const startedAtMs = config.now();
	const preflightCancellation = modelCancellationEvent(input, abortSignal);
	if (preflightCancellation) {
		yield preflightCancellation;
		return;
	}
	const response = yield* openProviderStream(input, {
		providerName: "OpenAI",
		url: openAiResponsesUrl(config.auth.baseUrl),
		body: requestBody,
		redactionReason: config.auth.redactionReason,
		headers: () => ({ ...config.auth.headers,
			...(config.routing?.requestHeaders(input.request.provenance) ?? {}),
			"content-type": "application/json", accept: "text/event-stream" }),
		fetch: config.fetch,
		now: config.now,
		lifetime: config.lifetime,
		beforeRequestProgress: async (headers, wire) => {
			if (input.onRequestDiagnostics) await input.onRequestDiagnostics(config.diagnostics.request(input, requestBody, wire, new Headers(headers)));
		},
		afterResponseHeaders: async (response) => {
			await input.onRequestDiagnostics?.(providerResponseDiagnostics(response));
		},
	});
	if (!response) return;

	// The backend names the host that served this Turn; later requests of the Turn replay it.
	config.routing?.observeResponse(input.request.provenance, response.headers);
	yield {kind:"request_progress",progress:{phase:"awaiting_output",evidence:"http_success_headers"}};
	const events: unknown[] = [];
	const toolStates = new Map<string, OpenAiToolCallState>();
	const messageStates = new Map<string, { phase?: "commentary" | "final_answer"; allText: string; streamed: boolean; completed: boolean }>();
	const reasoningStates = new Map<string, { parts: string[]; completed: boolean }>();
	let terminalSeen = false;
	let toolCallSeen = false;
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
			if (type === "response.created" && isRecord(event.response) && typeof event.response.id === "string" && event.response.id.length > 0) {
				yield {kind:"request_progress",progress:{phase:"awaiting_output",evidence:"provider_acknowledgement"}};
				continue;
			}
			const hosted = openAiHostedSearchActivity(event);
			if (hosted) yield { kind: "hosted_tool_call", tool_call: hosted };
			if (type === "response.output_text.delta") {
				if (typeof event.delta === "string" && event.delta.length > 0) {
					const id = typeof event.item_id === "string" ? event.item_id : undefined;
					const state = id ? messageStates.get(id) : undefined;
					if (state) state.allText += event.delta;
					if (state) state.streamed = true;
					yield { kind: "text_delta", text: event.delta,
						...(id ? { message_id: id } : {}),
						...(state?.phase ? { message_phase: state.phase } : {}) };
				}
				continue;
			}
			if (type === "response.reasoning_text.delta") {
				const text = openAiReasoningDeltaText(event);
				if (text) yield { kind: "reasoning_delta", text };
				continue;
			}
			if (type === "response.reasoning_summary_text.delta") {
				const text = openAiReasoningDeltaText(event);
				const itemId = stringFrom(event.item_id);
				const summaryIndex = typeof event.summary_index === "number" ? event.summary_index : 0;
				if (text) {
					if (itemId) {
						const state = reasoningStates.get(itemId) ?? { parts: [], completed: false };
						state.parts[summaryIndex] = `${state.parts[summaryIndex] ?? ""}${text}`;
						reasoningStates.set(itemId, state);
					}
					// The summary is the readable trace of hidden reasoning; it streams on its own kind.
					yield { kind: "reasoning_summary_delta", text, ...(itemId ? { item_id: itemId } : {}), summary_index: summaryIndex };
				}
				continue;
			}
			if (type === "response.refusal.delta") {
				const text = stringFrom(event.delta);
				const id = stringFrom(event.item_id);
				if (text) {
					const state = id ? messageStates.get(id) : undefined;
					if (state) { state.allText += text; state.streamed = true; }
					yield { kind: "text_delta", text, ...(id ? { message_id: id } : {}) };
				}
				continue;
			}
			if (type === "response.output_item.added") {
				const item = isRecord(event.item) ? event.item : undefined;
				if (item?.type === "message" && typeof item.id === "string") {
					messageStates.set(item.id, { phase: openAiMessagePhase(item.phase), allText: "", streamed: false, completed: false });
				}
				if (item?.type === "reasoning" && typeof item.id === "string" && !reasoningStates.has(item.id)) {
					reasoningStates.set(item.id, { parts: [], completed: false });
				}
				const hostedStarted = openAiHostedToolCallStartedEvent(event);
				if (hostedStarted) yield hostedStarted;
				const state = rememberOpenAiToolCall(toolStates, event);
				const started = state
					? providerToolCallStartedEvent(
							toolMappings,
							state.providerName,
							openAiToolCallId(state),
						)
					: undefined;
				if (started) yield started;
				continue;
			}
			if (type === "response.function_call_arguments.delta") {
				const state = rememberOpenAiToolCall(toolStates, event);
				if (state && typeof event.delta === "string") {
					state.argumentsText += event.delta;
					yield {
						kind: "tool_call_delta",
						tool_call_id: openAiToolCallId(state),
						delta: { arguments_delta: event.delta },
					};
				}
				continue;
			}
			if (type === "response.function_call_arguments.done") {
				const state = rememberOpenAiToolCall(toolStates, event);
				if (state && typeof event.arguments === "string") {
					state.argumentsText = event.arguments;
				}
				continue;
			}
			if (type === "response.output_item.done") {
				const item = isRecord(event.item) ? event.item : undefined;
				const outputIndex = optionalOutputIndex(event.output_index);
				if (item?.type === "reasoning" && typeof item.id === "string") {
					yield completeReasoningItem(item, item.id, reasoningStates, outputIndex);
					continue;
				}
				if (item?.type === "message" && typeof item.id === "string") {
					const prior = messageStates.get(item.id);
					const phase = openAiMessagePhase(item.phase) ?? prior?.phase;
					const content = openAiMessageContent(item);
					if (!content.text && prior?.allText) content.text = prior.allText;
					const pending = !prior?.streamed ? content.text : "";
					if (pending) yield { kind: "text_delta", text: pending, message_id: item.id,
						...(phase ? { message_phase: phase } : {}) };
					if (prior?.streamed && phase && phase !== prior.phase)
						yield { kind: "text_delta", text: "", message_id: item.id, message_phase: phase };
					yield { kind: "message_completed", message_id: item.id,
						...(outputIndex !== undefined ? { output_index: outputIndex } : {}),
						...(phase ? { message_phase: phase } : {}), text: content.text,
						...(content.citations.length ? { citations: content.citations } : {}),
						...(content.refusal ? { refusal: true } : {}) };
					messageStates.set(item.id, { phase, allText: content.text, streamed: true, completed: true });
					continue;
				}
				if (item?.type === "function_call" && item.status === "incomplete") {
					// A truncated call has partial arguments; it must never reach a tool handler.
					continue;
				}
				const state = rememberOpenAiToolCall(toolStates, event);
				if (state?.providerName) {
					const parsed = providerToolCallFromFunction({
						mappings: toolMappings,
						providerName: state.providerName,
						argumentsText: state.argumentsText,
						providerCallId: state.providerCallId,
						providerItemId: state.providerItemId,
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
					toolCallSeen = true;
					yield {
						kind: "tool_call_completed",
						tool_call: parsed.toolCall,
						...(outputIndex !== undefined ? { output_index: outputIndex } : {}),
					};
				}
				continue;
			}
			if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
				if (terminalSeen) continue;
				const completed = isRecord(event.response) ? event.response : event;
				const outputItems = Array.isArray(completed.output) ? completed.output : [];
				for (let index = 0; index < outputItems.length; index += 1) {
					const item = outputItems[index];
					if (isRecord(item) && item.type === "reasoning" && typeof item.id === "string" && !reasoningStates.get(item.id)?.completed) {
						yield completeReasoningItem(item, item.id, reasoningStates, index);
						continue;
					}
					if (!isRecord(item) || item.type !== "message" || typeof item.id !== "string" || messageStates.get(item.id)?.completed) continue;
					const content = openAiMessageContent(item);
					if (!content.text) content.text = messageStates.get(item.id)?.allText ?? "";
					const phase = openAiMessagePhase(item.phase) ?? messageStates.get(item.id)?.phase;
					if (content.text && !messageStates.get(item.id)?.streamed) yield { kind: "text_delta", text: content.text, message_id: item.id,
						...(phase ? { message_phase: phase } : {}) };
					if (messageStates.get(item.id)?.streamed && phase && phase !== messageStates.get(item.id)?.phase)
						yield { kind: "text_delta", text: "", message_id: item.id, message_phase: phase };
					yield { kind: "message_completed", message_id: item.id,
						output_index: index,
						...(phase ? { message_phase: phase } : {}), text: content.text,
						...(content.citations.length ? { citations: content.citations } : {}),
						...(content.refusal ? { refusal: true } : {}) };
				}
				terminalSeen = true;
				yield completedOpenAiResponse(event, {
					toolCallSeen,
					commentaryMessageIds: new Set([...messageStates].filter(([, state]) => state.phase === "commentary").map(([id]) => id)),
					latencyMs: elapsedMs(startedAtMs, config.now()),
					usageCostRates: config.usageCostRates,
				});
				break;
			}
			if (type === "error" || type === "response.failed") {
				if (terminalSeen) continue;
				terminalSeen = true;
				if (process.env.NODE_ENV !== "test" && process.env.VITEST !== "true") {
					console.error("[nimblings] OpenAI Responses stream error:", JSON.stringify(event).slice(0, 2000));
				}
				yield failedProviderStreamError(
					input,
					event,
					openAiErrorMessage(event),
				);
				break;
			}
		}
	} catch (error) {
		yield* providerStreamFailure(input, "OpenAI", error, abortSignal);
		return;
	}

	yield* finishProviderStream(input, {
		response,
		eventCount: events.length,
		terminalSeen,
		abortSignal,
		missingTerminalMessage: "OpenAI Responses API stream ended before a terminal response event.",
	});
}

/**
 * Finishes one reasoning item: from its `output_item.done`, or from the
 * completed response when no done event came for it.
 */
function optionalOutputIndex(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: undefined;
}

function completeReasoningItem(
	item: Record<string, unknown>,
	itemId: string,
	reasoningStates: Map<string, { parts: string[]; completed: boolean }>,
	outputIndex?: number,
): ModelStreamEvent {
	const completedItem = openAiReasoningItem(item, reasoningStates.get(itemId));
	reasoningStates.set(itemId, { parts: completedItem.summary, completed: true });
	return {
		kind: "reasoning_item_completed",
		...completedItem,
		...(outputIndex !== undefined ? { output_index: outputIndex } : {}),
	};
}

type OpenAiToolCallState = {
	providerItemId?: string;
	providerCallId?: string;
	providerName?: string;
	argumentsText: string;
};

function rememberOpenAiToolCall(
	states: Map<string, OpenAiToolCallState>,
	event: Record<string, unknown>,
): OpenAiToolCallState | undefined {
	const item = isRecord(event.item) ? event.item : undefined;
	const eventType = stringFrom(event.type);
	const functionArgumentsEvent =
		eventType === "response.function_call_arguments.delta" ||
		eventType === "response.function_call_arguments.done";
	if (!functionArgumentsEvent && item?.type !== "function_call") {
		return undefined;
	}

	const providerItemId = stringFrom(item?.id) ?? stringFrom(event.item_id);
	const providerCallId = stringFrom(item?.call_id) ?? stringFrom(event.call_id);
	const outputIndex = stringFrom(event.output_index);
	const current = [providerItemId, providerCallId, outputIndex]
		.filter((key): key is string => key !== undefined)
		.map((key) => states.get(key))
		.find((state): state is OpenAiToolCallState => state !== undefined) ?? {
		argumentsText: "",
	};
	if (providerItemId) current.providerItemId = providerItemId;
	if (providerCallId) current.providerCallId = providerCallId;
	if (typeof item?.name === "string") current.providerName = item.name;
	if (typeof item?.arguments === "string")
		current.argumentsText = item.arguments;
	for (const key of [providerItemId, providerCallId, outputIndex]) {
		if (key) states.set(key, current);
	}
	if (!providerItemId && !providerCallId && !outputIndex) {
		states.set("function_call", current);
	}
	return current;
}

function openAiToolCallId(state: OpenAiToolCallState): string {
	return (
		splitEmbeddedThoughtSignature(state.providerCallId).id ??
		splitEmbeddedThoughtSignature(state.providerItemId).id ??
		`provider_tool_call:${state.providerName ?? "unknown"}`
	);
}

function openAiHostedToolCallStartedEvent(
	event: Record<string, unknown>,
): Extract<ModelStreamEvent, { kind: "tool_call_started" }> | undefined {
	const item = isRecord(event.item) ? event.item : undefined;
	if (item?.type !== "web_search_call") return undefined;
	const toolCallId = stringFrom(item.id) ?? stringFrom(event.item_id);
	if (!toolCallId) return undefined;
	return {
		kind: "tool_call_started",
		tool_call_id: toolCallId,
		tool_id: "tool:web.search",
	};
}
