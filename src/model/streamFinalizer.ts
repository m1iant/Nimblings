import { failedResponse, fatalAdapterError } from "./errors";
import {
	type HostedSearchActivity,
	mergeHostedSearchActivity,
	normalizeHostedSearchActivity,
} from "../core";
import type {
	AssistantOutputPart,
	ModelResponse,
	ModelStreamEvent,
	ModelToolCall,
	ModelUsage,
} from "./response";

export type ModelStreamFinalizerState = {
	text: string;
	reasoning: AssistantOutputPart[];
	/** Streamed summary text per reasoning item and summary section, until the item completes. */
	summaryDeltas: Map<string, Map<number, string>>;
	completedReasoningIds: Set<string>;
	toolCalls: ModelToolCall[];
	toolCallOrder: { outputIndex?: number; arrivalSeq: number }[];
	orderedParts: AssistantOutputPart[];
	partOrder: { outputIndex?: number; arrivalSeq: number }[];
	nextArrivalSeq: number;
	hostedSearches: Map<string, HostedSearchActivity>;
	usage?: ModelUsage;
	terminal?: ModelResponse;
	terminalCount: number;
	protocolError?: string;
};

export function createFinalizerState(): ModelStreamFinalizerState {
	return {
		text: "",
		reasoning: [],
		summaryDeltas: new Map(),
		completedReasoningIds: new Set(),
		toolCalls: [],
		toolCallOrder: [],
		orderedParts: [],
		partOrder: [],
		nextArrivalSeq: 0,
		hostedSearches: new Map(),
		terminalCount: 0,
	};
}

export function consumeModelStreamEvent(
	state: ModelStreamFinalizerState,
	event: ModelStreamEvent,
): void {
	if (event.kind === "request_progress") return;
	if (event.kind === "hosted_tool_call") {
		const activity = normalizeHostedSearchActivity(event.tool_call);
		if (activity)
			state.hostedSearches.set(
				activity.provider_tool_call_id,
				mergeHostedSearchActivity(
					state.hostedSearches.get(activity.provider_tool_call_id),
					activity,
				),
			);
		return;
	}
	if (event.kind === "text_delta") {
		state.text += event.text;
		return;
	}
	if (event.kind === "message_completed") {
		state.orderedParts.push({ kind: "assistant_text", text: event.text,
			...(event.message_phase ? { message_phase: event.message_phase } : {}),
			...(event.citations?.length ? { citations: event.citations } : {}),
			...(event.refusal ? { refusal: true } : {}) });
		state.partOrder.push({ outputIndex: event.output_index, arrivalSeq: state.nextArrivalSeq++ });
		return;
	}
	if (event.kind === "reasoning_item_completed") {
		// Keep the item in response order so persistence can replay it before the message or call it produced.
		state.completedReasoningIds.add(event.item_id);
		state.orderedParts.push({ kind: "reasoning", item_id: event.item_id, summary: event.summary,
			...(event.encrypted_content ? { encrypted_content: event.encrypted_content } : {}) });
		state.partOrder.push({ outputIndex: event.output_index, arrivalSeq: state.nextArrivalSeq++ });
		return;
	}
	if (event.kind === "reasoning_delta") {
		state.reasoning.push({
			kind: "reasoning",
			text: event.text,
			encrypted_ref: event.encrypted_ref,
		});
		return;
	}
	if (event.kind === "reasoning_summary_delta") {
		// The completed reasoning item carries the final summary. Deltas are kept only so a
		// stream that never completes the item still reports its public summary once.
		const itemId = event.item_id ?? "reasoning";
		const sections = state.summaryDeltas.get(itemId) ?? new Map<number, string>();
		const index = event.summary_index ?? 0;
		sections.set(index, `${sections.get(index) ?? ""}${event.text}`);
		state.summaryDeltas.set(itemId, sections);
		return;
	}
	if (event.kind === "tool_call_completed") {
		const toolCall = event.tool_call;
		const seq = state.nextArrivalSeq++;
		state.toolCalls.push(toolCall);
		state.toolCallOrder.push({ outputIndex: event.output_index, arrivalSeq: seq });
		state.orderedParts.push({ kind: "tool_call", tool_call: toolCall });
		state.partOrder.push({ outputIndex: event.output_index, arrivalSeq: seq });
		return;
	}
	if (event.kind === "usage") {
		state.usage = mergeUsage(state.usage, event.usage);
		return;
	}
	if (event.kind === "tool_call_delta" || event.kind === "tool_call_started") {
		return;
	}

	state.terminalCount += 1;
	if (state.terminalCount > 1) {
		state.protocolError =
			"Adapter emitted more than one terminal model stream event.";
		return;
	}
	if (event.kind === "completed") {
		state.terminal = event.response;
		return;
	}
	state.terminal = failedResponse(event.error);
}

export function finalizeModelStreamState(
	state: ModelStreamFinalizerState,
): ModelResponse {
	const base = state.protocolError
		? failedResponse(fatalAdapterError(state.protocolError))
		: (state.terminal ??
			failedResponse(
				fatalAdapterError(
					"Adapter stream ended without a terminal model event.",
				),
			));
	const hostedSearches = new Map(state.hostedSearches);
	for (const call of base.hosted_tool_calls ?? []) {
		const activity = normalizeHostedSearchActivity(call);
		if (activity)
			hostedSearches.set(
				activity.provider_tool_call_id,
				mergeHostedSearchActivity(
					hostedSearches.get(activity.provider_tool_call_id),
					activity,
				),
			);
	}
	const otherHostedCalls = (base.hosted_tool_calls ?? []).filter(
		(call) => call.tool_id !== "tool:web.search",
	);
	const terminal = {
		...base,
		...(hostedSearches.size
			? { hosted_tool_calls: [...hostedSearches.values(), ...otherHostedCalls] }
			: {}),
	};
	if (terminal.status !== "completed") return terminal;

	const sortedParts = sortByOutputIndex(state.orderedParts, state.partOrder);
	const sortedToolCalls = sortByOutputIndex(state.toolCalls, state.toolCallOrder);
	const completedMessages = sortedParts.filter(
		(part): part is Extract<AssistantOutputPart, { kind: "assistant_text" }> => part.kind === "assistant_text",
	);
	const assistantText = terminal.assistant_text || (completedMessages.length > 0
		? completedMessages.filter((part) => part.message_phase !== "commentary").map((part) => part.text).join("")
		: state.text || undefined);
	const orphanSummaries: AssistantOutputPart[] = [...state.summaryDeltas]
		.filter(([itemId]) => !state.completedReasoningIds.has(itemId))
		.flatMap(([, sections]) => [...sections.entries()].sort(([left], [right]) => left - right)
			.map(([, text]) => ({ kind: "reasoning_summary" as const, text })));
	const hiddenReasoning = [...state.reasoning, ...orphanSummaries];
	const outputParts = [
		...(assistantText
			? [
					{
						kind: "assistant_text" as const,
						text: assistantText,
						...(terminal.citations ? { citations: terminal.citations } : {}),
					},
				]
			: []),
		...hiddenReasoning,
		...sortedToolCalls.map((toolCall) => ({
			kind: "tool_call" as const,
			tool_call: toolCall,
		})),
	];
	// Without completed messages the ordered parts (reasoning items and tool calls
	// in response order) still decide the sequence; streamed text comes first.
	const phaseAwareParts = completedMessages.length > 0
		? [...sortedParts, ...hiddenReasoning]
		: sortedParts.length > 0
			? [...outputParts.filter((part) => part.kind === "assistant_text"), ...sortedParts, ...hiddenReasoning]
			: outputParts;
	return {
		...terminal,
		assistant_text: assistantText,
		output_parts: terminal.output_parts ?? (phaseAwareParts.length > 0 ? phaseAwareParts : undefined),
		tool_calls: terminal.tool_calls ?? (sortedToolCalls.length > 0 ? sortedToolCalls : undefined),
		usage: mergeUsage(state.usage, terminal.usage),
		stop_reason:
			terminal.stop_reason ??
			(sortedToolCalls.length > 0 ? "tool_calls" : "stop"),
	};
}

function sortByOutputIndex<T>(
	items: readonly T[],
	order: readonly { outputIndex?: number; arrivalSeq: number }[],
): T[] {
	if (items.length <= 1 || order.length !== items.length) return [...items];
	if (!order.some((entry) => entry.outputIndex !== undefined)) return [...items];
	return items
		.map((item, idx) => ({ item, meta: order[idx]! }))
		.sort((a, b) => {
			if (a.meta.outputIndex !== undefined && b.meta.outputIndex !== undefined) {
				if (a.meta.outputIndex !== b.meta.outputIndex) {
					return a.meta.outputIndex - b.meta.outputIndex;
				}
			}
			return a.meta.arrivalSeq - b.meta.arrivalSeq;
		})
		.map((entry) => entry.item);
}

function mergeUsage(
	left: ModelUsage | undefined,
	right: ModelUsage | undefined,
): ModelUsage | undefined {
	if (!left) return right;
	if (!right) return left;
	return {
		...left,
		...right,
		provider_usage: {
			...(left.provider_usage ?? {}),
			...(right.provider_usage ?? {}),
		},
		estimated_cost: right.estimated_cost ?? left.estimated_cost,
	};
}
