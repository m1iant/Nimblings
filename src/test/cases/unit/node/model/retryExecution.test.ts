import { describe, expect, it } from "vitest";

import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelContentDelta,
	ModelError,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelResponse,
	ModelRetryExecutionEvent,
	ModelRetryExecutionOptions,
	ModelRetrySleepInput,
	ModelStreamEvent,
	StreamModelCallInput,
} from "../../../../../model";
import {
	collectModelRetryResult,
	collectModelRetryResponse,
	generateAuxiliaryModelResponse,
	executeModelRetry,
	generateDurableModel,
	generateDurableModelRetryEvents,
	generateDurableModelWithRetry,
	modelRetryExecutionContextForAttempt,
} from "../../../../../model";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";

describe("model retry execution", () => {
	it("does not retry generateModel or generateDurableModel by default", async () => {
		const gatewayAdapter = new SequenceAdapter([
			retryableFailure(),
			completed("retry would have succeeded"),
		]);
		const gatewayResponse = await generateAuxiliaryModelResponse([
			gatewayAdapter,
		], { request: modelRequest() });

		expect(gatewayResponse).toMatchObject({
			status: "failed",
			error: { code: "provider_rate_limited", retryable: true },
		});
		expect(gatewayAdapter.calls).toHaveLength(1);

		const durableAdapter = new SequenceAdapter([
			retryableFailure(),
			completed("retry would have succeeded"),
		]);
		const persistence = createInMemoryModelCallPersistence();
		const durableResponse = await generateDurableModel({
			request: modelRequest(),
			adapter: durableAdapter,
			persistence,
			execution: {
				model_call_id: "model_call_default",
				operation_id: "operation_default",
			},
		});

		expect(durableResponse).toMatchObject({
			status: "failed",
			error: { code: "provider_rate_limited", retryable: true },
		});
		expect(durableAdapter.calls).toHaveLength(1);
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress").map((event) => event.event_type)).toEqual([
			"model.model_call.started",
			"model.model_call.failed",
		]);
	});

	it("opt-in generateModelWithRetry succeeds after a retryable failed response", async () => {
		const adapter = new SequenceAdapter([
			retryableFailure({ retry_after_ms: 17 }),
			completed("retried response"),
		]);
		const sleeps: ModelRetrySleepInput[] = [];

		const response = await collectModelRetryResponse(auxiliaryRetryEvents([adapter],
			{
				request: modelRequest(),
				retry: {
					now: () => 0,
					policy: { max_attempts: 3, base_delay_ms: 5, max_delay_ms: 100 },
					sleep: (input) => {
						sleeps.push(input);
					},
				},
			},
		));

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "retried response",
		});
		expect(adapter.calls).toHaveLength(2);
		expect(sleeps.map((sleep) => sleep.delay_ms)).toEqual([17]);
		expect(sleeps[0]?.plan).toMatchObject({
			should_retry: true,
			reason: "retry_after",
			delay_source: "retry_after",
		});
	});

	it("exposes retry attempt events for audit", async () => {
		const adapter = new SequenceAdapter([
			retryableFailure(),
			completed("eventual response"),
		]);

		const events = await collectRetryEvents(
			auxiliaryRetryEvents([adapter], {
				request: modelRequest(),
				retry: {
					now: () => 0,
					policy: { max_attempts: 3, base_delay_ms: 11, max_delay_ms: 100 },
					sleep: () => undefined,
				},
			}),
		);

		expect(events.map((event) => event.kind)).toEqual([
			"attempt_started",
			"attempt_completed",
			"retry_scheduled",
			"attempt_started",
			"attempt_completed",
		]);
		expect(events[1]).toMatchObject({
			kind: "attempt_completed",
			attempt: 1,
			retry_plan: {
				should_retry: true,
				reason: "exponential_backoff",
				delay_ms: 11,
			},
		});
		expect(events[2]).toMatchObject({
			kind: "retry_scheduled",
			attempt: 1,
			next_attempt: 2,
			delay_ms: 11,
		});
		expect(events.at(-1)).toMatchObject({
			kind: "attempt_completed",
			attempt: 2,
			response: { status: "completed", assistant_text: "eventual response" },
		});
	});

	it("collects the terminal response together with its actual attempt identity", async () => {
		const result = await collectModelRetryResult(
			executeModelRetry({
				retry: {
					now: () => 0,
					policy: { max_attempts: 2, base_delay_ms: 0, max_delay_ms: 0 },
					sleep: () => undefined,
				},
				runAttempt: async (attempt) =>
					attempt === 1
						? retryableFailure()
						: completed("terminal retry response"),
			}),
		);

		expect(result).toEqual({
			attempt: 2,
			response: completed("terminal retry response"),
		});
	});

	it("does not retry non-retryable failed responses", async () => {
		const adapter = new SequenceAdapter([
			nonRetryableFailure(),
			completed("should not run"),
		]);
		const sleeps: ModelRetrySleepInput[] = [];

		const events = await collectRetryEvents(
			auxiliaryRetryEvents([adapter], {
				request: modelRequest(),
				retry: {
					now: () => 0,
					sleep: (input) => {
						sleeps.push(input);
					},
				},
			}),
		);

		expect(adapter.calls).toHaveLength(1);
		expect(sleeps).toEqual([]);
		expect(events).toHaveLength(2);
		expect(events[1]).toMatchObject({
			kind: "attempt_completed",
			attempt: 1,
			response: { status: "failed" },
			retry_plan: {
				retryable: false,
				should_retry: false,
				reason: "not_retryable",
			},
		});
	});

	it("stops after retry attempts are exhausted", async () => {
		const adapter = new SequenceAdapter([
			retryableFailure(),
			retryableFailure(),
			completed("should not run"),
		]);
		const sleeps: ModelRetrySleepInput[] = [];

		const response = await collectModelRetryResponse(auxiliaryRetryEvents([adapter],
			{
				request: modelRequest(),
				retry: {
					now: () => 0,
					policy: { max_attempts: 2, base_delay_ms: 7, max_delay_ms: 100 },
					sleep: (input) => {
						sleeps.push(input);
					},
				},
			},
		));

		expect(response).toMatchObject({
			status: "failed",
			error: { code: "provider_rate_limited", retryable: true },
		});
		expect(adapter.calls).toHaveLength(2);
		expect(sleeps.map((sleep) => sleep.delay_ms)).toEqual([7]);

		const events = await collectRetryEvents(
			auxiliaryRetryEvents([
				new SequenceAdapter([retryableFailure(), retryableFailure()]),
			], {
				request: modelRequest(),
				retry: {
					now: () => 0,
					policy: { max_attempts: 2, base_delay_ms: 7, max_delay_ms: 100 },
					sleep: () => undefined,
				},
			}),
		);
		expect(events.at(-1)).toMatchObject({
			kind: "attempt_completed",
			attempt: 2,
			retry_plan: {
				should_retry: false,
				reason: "attempts_exhausted",
			},
		});
	});

	it("opt-in durable retry records each attempt as a separate ModelCall", async () => {
		const adapter = new SequenceAdapter([
			retryableFailure(),
			completed("durable retried response"),
		]);
		const persistence = createInMemoryModelCallPersistence();
		const sleeps: ModelRetrySleepInput[] = [];

		const response = await generateDurableModelWithRetry({
			request: modelRequest(),
			adapter,
			persistence,
			execution: {
				model_call_id: "model_call_retry",
				operation_id: "operation_retry",
			},
			retry: {
					now: () => 0,
				policy: { max_attempts: 3, base_delay_ms: 3, max_delay_ms: 100 },
				sleep: (input) => {
					sleeps.push(input);
				},
			},
		});

		expect(response).toMatchObject({
			status: "completed",
			assistant_text: "durable retried response",
		});
		expect(adapter.calls).toHaveLength(2);
		expect(sleeps.map((sleep) => sleep.delay_ms)).toEqual([3]);
		expect(persistence.events.filter(event => event.event_type !== "model.model_call.progress").map((event) => event.event_type)).toEqual([
			"model.model_call.started",
			"model.model_call.failed",
			"model.model_call.retry_state",
			"model.model_call.started",
			"model.model_call.completed",
			"model.model_call.retry_state",
		]);
		expect(
			persistence.events
				.filter((event) => event.event_type === "model.model_call.started")
				.map((event) => event.model_call_id),
		).toEqual(["model_call_retry", "model_call_retry.retry_2"]);
	});

	it("preserves live content sinks through gateway and durable retry attempts", async () => {
		const gatewayDeltas: ModelContentDelta[] = [];
		const gatewayResponse = await collectModelRetryResponse(auxiliaryRetryEvents([
			new StreamingResponseAdapter("gateway streamed response"),
		], {
			request: modelRequest(),
			execution: {
				session_id: "session_retry_stream",
				model_call_id: "model_call_gateway_stream",
			},
			sink: {
				contentDelta: (delta) => {
					gatewayDeltas.push(delta);
				},
			},
			retry: { policy: { max_attempts: 2 } },
		}));

		expect(gatewayResponse).toMatchObject({
			status: "completed",
			assistant_text: "gateway streamed response",
		});
		expect(gatewayDeltas).toMatchObject([
			{
				model_call_id: "model_call_gateway_stream",
				sequence: 0,
				text_delta: "gateway streamed response",
			},
		]);

		const durableDeltas: ModelContentDelta[] = [];
		const durableResponse = await generateDurableModelWithRetry({
			request: modelRequest(),
			adapter: new StreamingResponseAdapter("durable streamed response"),
			persistence: createInMemoryModelCallPersistence(),
			execution: {
				session_id: "session_retry_stream",
				model_call_id: "model_call_durable_stream",
				operation_id: "operation_durable_stream",
			},
			sink: {
				contentDelta: (delta) => {
					durableDeltas.push(delta);
				},
			},
			retry: { policy: { max_attempts: 2 } },
		});

		expect(durableResponse).toMatchObject({
			status: "completed",
			assistant_text: "durable streamed response",
		});
		expect(durableDeltas).toMatchObject([
			{
				model_call_id: "model_call_durable_stream",
				sequence: 0,
				text_delta: "durable streamed response",
			},
		]);
	});

	it("exposes durable retry attempt events without collecting the response first", async () => {
		const adapter = new SequenceAdapter([
			retryableFailure(),
			completed("durable event response"),
		]);
		const persistence = createInMemoryModelCallPersistence();

		const events = await collectRetryEvents(
			generateDurableModelRetryEvents({
				request: modelRequest(),
				adapter,
				persistence,
				execution: {
					model_call_id: "model_call_retry_events",
					operation_id: "operation_retry_events",
				},
				retry: {

					policy: { max_attempts: 3, base_delay_ms: 1, max_delay_ms: 1 },
				},
			}),
		);

		expect(events.map((event) => event.kind)).toEqual([
			"attempt_started",
			"attempt_completed",
			"retry_scheduled",
			"attempt_started",
			"attempt_completed",
		]);
		expect(
			persistence.events
				.filter((event) => event.event_type === "model.model_call.started")
				.map((event) => event.model_call_id),
		).toEqual(["model_call_retry_events", "model_call_retry_events.retry_2"]);
	});

	it("collects a failed response when the retry controller runs no attempts", async () => {
		const response = await collectModelRetryResponse(emptyRetryEvents());

		expect(response).toMatchObject({
			status: "failed",
			error: {
				code: "fatal_adapter_error",
				message: "Model retry controller did not execute any attempts.",
			},
		});
	});

	it("preserves the backoff floor for zero and positive Retry-After", async () => {
		const zeroDelayEvents = await collectRetryEvents(
			executeModelRetry({
				retry: {

					policy: { max_attempts: 2, base_delay_ms: 1 },
				},
				runAttempt: async (attempt) =>
					attempt === 1
						? retryableFailure({ retry_after_ms: 0 })
						: completed("zero delay"),
			}),
		);
		expect(zeroDelayEvents[2]).toMatchObject({
			kind: "retry_scheduled",
			delay_ms: 1,
		});

		const positiveDelayEvents = await collectRetryEvents(
			executeModelRetry({
				retry: {

					policy: { max_attempts: 2, base_delay_ms: 1 },
				},
				runAttempt: async (attempt) =>
					attempt === 1
						? retryableFailure({ retry_after_ms: 1 })
						: completed("positive delay"),
			}),
		);
		expect(positiveDelayEvents[2]).toMatchObject({
			kind: "retry_scheduled",
			delay_ms: 1,
		});
	});

	it("does not retry completed or errorless failed responses", async () => {
		const completedEvents = await collectRetryEvents(
			executeModelRetry({
				runAttempt: async () => completed("already done"),
			}),
		);
		expect(completedEvents).toEqual([
			{ kind: "attempt_started", attempt: 1 },
			{
				kind: "attempt_completed",
				attempt: 1,
				response: completed("already done"),
			},
		]);

		const errorlessFailedEvents = await collectRetryEvents(
			executeModelRetry({
				runAttempt: async () => ({ status: "failed", stop_reason: "error" }),
			}),
		);
		expect(errorlessFailedEvents).toEqual([
			{ kind: "attempt_started", attempt: 1 },
			{
				kind: "attempt_completed",
				attempt: 1,
				response: { status: "failed", stop_reason: "error" },
			},
		]);
	});

	it("suffixes retry execution ids only after the first attempt", () => {
		expect(modelRetryExecutionContextForAttempt(undefined, 2)).toBeUndefined();

		const firstAttempt = {
			model_call_id: "model_call",
			operation_id: "operation",
		};
		expect(modelRetryExecutionContextForAttempt(firstAttempt, 1)).toEqual(
			firstAttempt,
		);

		expect(
			modelRetryExecutionContextForAttempt(
				{ model_call_id: "model_call", operation_id: "operation" },
				3,
			),
		).toEqual({
			model_call_id: "model_call.retry_3",
			operation_id: "operation.retry_3",
		});
		expect(
			modelRetryExecutionContextForAttempt({ model_call_id: "model_call" }, 2),
		).toEqual({ model_call_id: "model_call.retry_2" });
		expect(
			modelRetryExecutionContextForAttempt({ operation_id: "operation" }, 2),
		).toEqual({ operation_id: "operation.retry_2" });
	});
});

class SequenceAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly calls: number[] = [];

	constructor(private readonly responses: readonly ModelResponse[]) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const call = this.calls.length + 1;
		this.calls.push(call);
		const response =
			this.responses[Math.min(call - 1, this.responses.length - 1)] ??
			completed("default response");
		if (response.status === "completed") {
			yield { kind: "completed", response };
			return;
		}
		if (!response.error)
			throw new Error("Failed test response must have error.");
		yield { kind: "failed", error: response.error };
	}
}

class StreamingResponseAdapter implements ModelProviderAdapter {
	readonly id = "fake";

	constructor(private readonly text: string) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield { kind: "text_delta", text: this.text };
		yield { kind: "completed", response: completed(this.text) };
	}
}

async function collectRetryEvents(
	events: AsyncIterable<ModelRetryExecutionEvent>,
): Promise<ModelRetryExecutionEvent[]> {
	const collected: ModelRetryExecutionEvent[] = [];
	for await (const event of events) collected.push(event);
	return collected;
}

async function* emptyRetryEvents(): AsyncIterable<ModelRetryExecutionEvent> {}

function completed(text: string): ModelResponse {
	return {
		status: "completed",
		assistant_text: text,
		stop_reason: "stop",
	};
}

function retryableFailure(error: Partial<ModelError> = {}): ModelResponse {
	return failed({
		code: "provider_rate_limited",
		message: "rate limited",
		retryable: true,
		...error,
	});
}

function nonRetryableFailure(): ModelResponse {
	return failed({
		code: "provider_bad_request",
		message: "bad request",
		retryable: false,
	});
}

function failed(error: ModelError): ModelResponse {
	return {
		status: "failed",
		stop_reason: "error",
		error,
	};
}

function modelRequest(): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: "deterministic" },
		input: [
			{
				kind: "context",
				role_hint: "user",
				layer: "node_tasks",
				title: "Prompt",
				text: "Call the provider.",
				priority: 5,
			},
		],
		provenance: {
			session_id: "session_1",
			conversation_id: "conversation_1",
			turn_id: "turn_1",
			actor_id: "actor_1",
			graph_node_id: "agent",
		},
	};
}

/** Connects adapters to the production retry loop; every retry decision is the loop's. */
function auxiliaryRetryEvents(
	adapters: readonly ModelProviderAdapter[],
	input: StreamModelCallInput & { retry?: ModelRetryExecutionOptions },
): AsyncIterable<ModelRetryExecutionEvent> {
	const { retry, ...call } = input;
	return executeModelRetry({
		cancellation: call.cancellation,
		target: call.request.provenance,
		...(retry ? { retry } : {}),
		runAttempt: (attempt) => generateAuxiliaryModelResponse(adapters, {
			...call,
			execution: modelRetryExecutionContextForAttempt(call.execution, attempt),
		}),
	});
}
