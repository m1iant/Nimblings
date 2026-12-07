import type {
	AdapterStreamInput,
	ModelCancellationReason,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelResponse,
	ModelStreamEvent,
	ModelUsage,
	ModelHostedToolCall,
} from "../../../model";
import {
	consumeModelStreamEvent,
	createFinalizerState,
	finalizeModelStreamState,
} from "../../../model/streamFinalizer";
import { AsyncLocalStorage } from "node:async_hooks";

export type HostedSseObservation = {
	complete: boolean;
	calls: ModelHostedToolCall[];
	usage?: WireTokenUsage;
	error?: string;
};

export type WireTokenUsage = {
	input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
	cache_read_tokens?: number;
	cache_write_tokens?: number;
	reasoning_tokens?: number;
};

/** Retain only reported numeric token fields, never infer a missing cache value. */
export function selectWireTokenUsage(
	value: unknown,
): WireTokenUsage | undefined {
	if (!value || typeof value !== "object") return undefined;
	const usage = value as Record<string, unknown>;
	const input = usage.input_tokens_details as
		| Record<string, unknown>
		| undefined;
	const output = usage.output_tokens_details as
		| Record<string, unknown>
		| undefined;
	const selected = Object.fromEntries(
		Object.entries({
			input_tokens: usage.input_tokens,
			output_tokens: usage.output_tokens,
			total_tokens: usage.total_tokens,
			cache_read_tokens: usage.cache_read_input_tokens ?? input?.cached_tokens,
			cache_write_tokens:
				usage.cache_creation_input_tokens ?? input?.cache_write_tokens,
			reasoning_tokens: output?.reasoning_tokens,
		}).filter(
			([, number]) =>
				typeof number === "number" && Number.isFinite(number) && number >= 0,
		),
	);
	return Object.keys(selected).length
		? (selected as WireTokenUsage)
		: undefined;
}

export function selectHostedWebSearchObservation(request?: {
	model?: unknown;
	stream?: unknown;
	tools?: unknown;
}) {
	const identified = typeof request?.model === "string";
	const stream = request?.stream === true;
	const nativeWebSearch =
		Array.isArray(request?.tools) &&
		request.tools.some(
			(tool: unknown) =>
				tool !== null &&
				typeof tool === "object" &&
				(tool as { type?: unknown }).type === "web_search",
		);
	return {
		stream,
		native_web_search: nativeWebSearch,
		hosted_observation_selected: identified && stream && nativeWebSearch,
		hosted_observation_reason: !identified
			? "not_identified_model_request"
			: !stream
				? "request_not_streaming"
				: !nativeWebSearch
					? "native_web_search_not_declared"
					: "native_web_search_stream",
	};
}

/** Reads a response clone; retains only hosted web-search coordinates and action. */
export async function observeHostedWebSearchSse(
	body: ReadableStream<Uint8Array> | null,
): Promise<HostedSseObservation> {
	if (!body)
		return { complete: false, calls: [], error: "Missing SSE response body" };
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const calls = new Map<string, ModelHostedToolCall>();
	let buffer = "";
	let data: string[] = [];
	let terminal = false;
	let usage: WireTokenUsage | undefined;
	const accept = (payload: string) => {
		if (payload === "[DONE]") {
			terminal = true;
			return;
		}
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(payload) as Record<string, unknown>;
		} catch {
			return;
		}
		const type = typeof event.type === "string" ? event.type : "";
		const response = event.response as
			| { output?: unknown[]; usage?: unknown }
			| undefined;
		const reported = selectWireTokenUsage(response?.usage ?? event.usage);
		if (reported) usage = { ...usage, ...reported };
		const items = [
			event.item,
			...(Array.isArray(response?.output) ? response.output : []),
		];
		for (const value of items) {
			if (!value || typeof value !== "object") continue;
			const item = value as Record<string, unknown>;
			if (item.type !== "web_search_call" || typeof item.id !== "string")
				continue;
			const prior = calls.get(item.id);
			const action =
				item.action && typeof item.action === "object"
					? (item.action as Record<string, unknown>)
					: undefined;
			const safeAction = action
				? Object.fromEntries(
						Object.entries(action).filter(([key]) =>
							[
								"type",
								"query",
								"queries",
								"url",
								"pattern",
								"sources",
							].includes(key),
						),
					)
				: undefined;
			calls.set(item.id, {
				...prior,
				provider_tool_call_id: item.id,
				tool_id: "tool:web.search",
				...(typeof item.status === "string"
					? { status: item.status }
					: type === "response.output_item.done"
						? { status: "completed" }
						: {}),
				...(safeAction
					? { action: JSON.parse(JSON.stringify(safeAction)) }
					: {}),
			});
		}
		if (
			type.startsWith("response.web_search_call.") &&
			typeof event.item_id === "string"
		) {
			const status = type.slice("response.web_search_call.".length);
			calls.set(event.item_id, {
				...calls.get(event.item_id),
				provider_tool_call_id: event.item_id,
				tool_id: "tool:web.search",
				status,
			});
		}
		if (
			[
				"response.completed",
				"response.done",
				"response.failed",
				"response.incomplete",
			].includes(type)
		)
			terminal = true;
	};
	try {
		while (!terminal) {
			const chunk = await reader.read();
			if (chunk.done) {
				buffer += decoder.decode();
				if (buffer.startsWith("data:")) data.push(buffer.slice(5).trimStart());
				if (data.length) accept(data.join("\n"));
				break;
			}
			buffer += decoder.decode(chunk.value, { stream: true });
			let end = buffer.indexOf("\n");
			while (end >= 0) {
				const line = buffer.slice(0, end).replace(/\r$/u, "");
				buffer = buffer.slice(end + 1);
				if (!line) {
					if (data.length) accept(data.join("\n"));
					data = [];
				} else if (line.startsWith("data:"))
					data.push(line.slice(5).trimStart());
				end = buffer.indexOf("\n");
			}
		}
		return {
			complete: terminal,
			calls: [...calls.values()],
			...(usage ? { usage } : {}),
		};
	} catch (error) {
		return {
			complete: false,
			calls: [...calls.values()],
			...(usage ? { usage } : {}),
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		void reader.cancel().catch(() => undefined);
	}
}

export type ObservedCall = {
	ordinal: number;
	model_call_id?: string;
	model: ModelProviderRef;
	provenance: AdapterStreamInput["request"]["provenance"];
	started_at: string;
	elapsed_ms?: number;
	status?: string;
	usage?: ModelUsage;
	wire_usage?: WireTokenUsage;
	error?: unknown;
	response?: ModelResponse;
	tool_ids_available: string[];
	request_bytes: number;
	tool_spec_bytes: number;
};

const activeObservedCall = new AsyncLocalStorage<ObservedCall>();
export function currentObservedCall() {
	return activeObservedCall.getStore();
}

export function matchesExperimentWireSettings(
	body: { model?: unknown; reasoning?: unknown },
	model: string,
	effort: "high" | "xhigh",
) {
	return (
		body.model === (model === "gpt-5.6" ? "gpt-5.6-sol" : model) &&
		(body.reasoning as { effort?: string } | undefined)?.effort === effort
	);
}
async function* observedDelegateStream(
	call: ObservedCall,
	source: AsyncIterable<ModelStreamEvent>,
) {
	const iterator = source[Symbol.asyncIterator]();
	try {
		while (true) {
			const next = await activeObservedCall.run(call, () => iterator.next());
			if (next.done) return;
			yield next.value;
		}
	} finally {
		await activeObservedCall.run(call, () => iterator.return?.());
	}
}

/** Measures the actual delegate; never supplies a response or executes a tool. */
export class ObservedProviderAdapter implements ModelProviderAdapter {
	readonly id: string;
	readonly calls: ObservedCall[] = [];
	readonly budgetRejections: { model_call_id?: string; reason: string }[] = [];
	private stopped = false;
	private readonly abortListeners = new Set<
		(reason: ModelCancellationReason) => void
	>();
	constructor(
		private readonly delegate: ModelProviderAdapter,
		private readonly options: {
			maxCalls: number;
			deadline: number;
			onRequest?: (call: ObservedCall, input: AdapterStreamInput) => void;
			onSettled?: (call: ObservedCall) => void;
		},
	) {
		this.id = delegate.id;
	}
	capabilities(selection: ModelProviderRef) {
		return this.delegate.capabilities(selection);
	}
	abort() {
		this.stopped = true;
		for (const listener of this.abortListeners) listener("cancelled");
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (
			this.stopped ||
			Date.now() >= this.options.deadline ||
			this.calls.length >= this.options.maxCalls
		) {
			const reason =
				this.calls.length >= this.options.maxCalls ? "max_calls" : "deadline";
			this.budgetRejections.push({
				model_call_id: input.call_context?.model_call_id,
				reason,
			});
			yield {
				kind: "failed",
				error: {
					code: "cancelled",
					message: `Evaluation budget reached: ${reason}`,
					retryable: false,
				},
			};
			return;
		}
		const began = Date.now();
		const call: ObservedCall = {
			ordinal: this.calls.length + 1,
			model_call_id: input.call_context?.model_call_id,
			model: input.request.model,
			provenance: input.request.provenance,
			started_at: new Date(began).toISOString(),
			tool_ids_available: input.request.tools?.map((tool) => tool.id) ?? [],
			request_bytes: Buffer.byteLength(JSON.stringify(input.request)),
			tool_spec_bytes: Buffer.byteLength(
				JSON.stringify(input.request.tools ?? []),
			),
		};
		this.calls.push(call);
		this.options.onRequest?.(call, input);
		const own = this;
		const listeners = new Set<(reason: ModelCancellationReason) => void>();
		const streamState = createFinalizerState();
		try {
			for await (const event of observedDelegateStream(
				call,
				this.delegate.stream({
					...input,
					cancellation: {
						get aborted() {
							return own.stopped || input.cancellation?.aborted === true;
						},
						get reason() {
							return own.stopped ? "cancelled" : input.cancellation?.reason;
						},
						onAbort(listener) {
							listeners.add(listener);
							own.abortListeners.add(listener);
							input.cancellation?.onAbort(listener);
						},
					},
				}),
			)) {
				consumeModelStreamEvent(streamState, event);
				// Streams often repeat cumulative usage in the terminal response.
				// Merge fields within a call; never sum repeated usage events.
				if (event.kind === "usage")
					call.usage = { ...call.usage, ...event.usage };
				if (event.kind === "completed") {
					call.status = event.response.status;
					call.response = event.response;
					call.error = event.response.error;
					if (event.response.usage)
						call.usage = { ...call.usage, ...event.response.usage };
				}
				if (event.kind === "failed") {
					call.status = "failed";
					call.error = event.error;
				}
				yield event;
			}
		} catch (error) {
			call.status = "threw";
			call.error = error instanceof Error ? error.message : String(error);
			throw error;
		} finally {
			for (const listener of listeners) this.abortListeners.delete(listener);
			if (streamState.terminal)
				call.response = finalizeModelStreamState(streamState);
			call.elapsed_ms = Date.now() - began;
			call.status ??= "stream_without_terminal";
			this.options.onSettled?.(call);
		}
	}
}

export function summarizeUsage(
	calls: readonly Pick<ObservedCall, "usage" | "wire_usage">[],
) {
	const fields = [
		"input_tokens",
		"output_tokens",
		"total_tokens",
		"cached_input_tokens",
		"cache_read_tokens",
		"cache_write_tokens",
		"reasoning_tokens",
	] as const;
	const reported = calls.map(({ usage, wire_usage: wire }) => ({
		input_tokens: wire?.input_tokens ?? usage?.input_tokens,
		output_tokens: wire?.output_tokens ?? usage?.output_tokens,
		total_tokens:
			wire?.total_tokens ??
			usage?.total_tokens ??
			(usage?.input_tokens !== undefined && usage.output_tokens !== undefined
				? usage.input_tokens + usage.output_tokens
				: undefined),
		cached_input_tokens: usage?.cached_input_tokens,
		cache_read_tokens: wire?.cache_read_tokens,
		cache_write_tokens: wire?.cache_write_tokens,
		reasoning_tokens: wire?.reasoning_tokens ?? usage?.reasoning_tokens,
	}));
	const fieldCoverage = Object.fromEntries(
		fields.map((field) => {
			const values = reported.flatMap((usage) =>
				usage[field] === undefined ? [] : [usage[field]!],
			);
			return [
				field,
				{
					observed_total: values.length
						? values.reduce((sum, value) => sum + value, 0)
						: null,
					calls_reported: values.length,
					calls_missing: calls.length - values.length,
					complete: values.length === calls.length,
				},
			];
		}),
	);
	const totals = Object.fromEntries(
		fields.map((field) => [
			field,
			fieldCoverage[field]!.complete
				? (fieldCoverage[field]!.observed_total ?? 0)
				: null,
		]),
	) as Record<(typeof fields)[number], number | null>;
	return {
		...totals,
		field_coverage: fieldCoverage,
		calls: calls.length,
		calls_missing_usage: fieldCoverage.total_tokens!.calls_missing,
		complete: fieldCoverage.total_tokens!.complete,
		total_tokens_is_partial: !fieldCoverage.total_tokens!.complete,
	};
}
