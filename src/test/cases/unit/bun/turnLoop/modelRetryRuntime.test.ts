import { describe, expect, it } from "vitest";

import {
	createAINodeTurnRunner,
	createCaptainService,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
} from "../../../../../turnLoop";
import type { JsonValue } from "../../../../../core";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
} from "../../../../../model";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { buildLinearDraftGraph } from "../../../../support";
import { turnInput } from "../../../../support/harnesses/conversationsHarness";
import { callTurnModel } from "../../../../../turnLoop/turnModelCall";
import { buildCaptainModelRequest } from "../../../../../turnLoop/captainModelRequest";

describe("conversations: model retry runtime adoption", () => {
	it.each(["allocateIds", "appendEvent"] as const)("propagates %s persistence failure through the shared call without dispatch or retry", async boundary => {
		const adapter = new SequenceProviderAdapter([captainGraphToolEvents()]);
		const persistence = createInMemoryModelCallPersistence();
		const failure = new Error(`${boundary} persistence failed`);
		let allocations = 0, eventWrites = 0, retrySleeps = 0;
		await expect(callTurnModel({
			request: buildCaptainModelRequest({ model: { provider_id: "fake", model_id: "retry-runtime" } }, captainInput()),
			adapter,
			persistence: {
				allocateIds(input) {
					allocations++;
					if (boundary === "allocateIds") throw failure;
					return persistence.allocateIds(input);
				},
				appendEvent() { eventWrites++; throw failure; },
				writeArtifact: input => persistence.writeArtifact(input),
			},
			retry: { policy: { max_attempts: 3 }, sleep: () => { retrySleeps++; } },
			noAttemptsMessage: "The shared call must propagate the persistence error.",
		})).rejects.toBe(failure);
		expect(allocations).toBe(1);
		expect(eventWrites).toBe(boundary === "allocateIds" ? 0 : 1);
		expect(adapter.calls).toHaveLength(0);
		expect(retrySleeps).toBe(0);
		expect(persistence.events).toEqual([]);
	});

	it("preserves explicitly disabled AINode and Captain retry policies", async () => {
		const aiAdapter = new SequenceProviderAdapter([
			[retryableFailure("transient AINode failure")],
			completeAINodeEvents("should not be used"),
		]);
		const aiRunner = createAINodeTurnRunner({
			modelRetry: { policy: { max_attempts: 1 } },
			model: { provider_id: "fake", model_id: "retry-runtime" },
			adapter: aiAdapter,
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: testToolService(),
		});

		await expect(aiRunner.runAINodeTurn(turnInput())).resolves.toMatchObject({
			kind: "failed",
			modelResponse: {
				status: "failed",
				error: { message: "transient AINode failure", retryable: true },
			},
		});
		expect(aiAdapter.calls).toHaveLength(1);

		const captainAdapter = new SequenceProviderAdapter([
			[retryableFailure("transient Captain Agent failure")],
			captainGraphToolEvents(),
		]);
		const captainService = createCaptainService({
			modelRetry: { policy: { max_attempts: 1 } },
			model: { provider_id: "fake", model_id: "retry-runtime-captain" },
			adapter: captainAdapter,
			persistence: createInMemoryModelCallPersistence(),
		});

		await expect(captainService.runTurn(captainInput())).rejects.toThrow(
			"transient Captain Agent failure",
		);
		expect(captainAdapter.calls).toHaveLength(1);
	});

	it("retries AINode durable model calls only for retryable failures", async () => {
		const retryableAdapter = new SequenceProviderAdapter([
			[retryableFailure("retryable AINode failure")],
			completeAINodeEvents("Recovered AINode result."),
		]);
		const retrySleeps: number[] = [];
		const retryableRunner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "retry-runtime" },
			adapter: retryableAdapter,
			persistence: createInMemoryModelCallPersistence(),
			modelRetry: {
				now: () => 0,
				policy: { max_attempts: 2 },
				sleep: ({ delay_ms: delayMs }) => {
					retrySleeps.push(delayMs);
				},
			},
			toolInvocationService: testToolService(),
		});

		await expect(
			retryableRunner.runAINodeTurn(turnInput()),
		).resolves.toMatchObject({
			kind: "completed",
			resultText: "Recovered AINode result.",
		});
		expect(retryableAdapter.calls).toHaveLength(2);
		expect(retrySleeps).toEqual([5000]);

		const nonRetryableAdapter = new SequenceProviderAdapter([
			[nonRetryableFailure("non-retryable AINode failure")],
			completeAINodeEvents("should not be used"),
		]);
		const nonRetryableRunner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "retry-runtime" },
			adapter: nonRetryableAdapter,
			persistence: createInMemoryModelCallPersistence(),
			modelRetry: {
				policy: { max_attempts: 2 },
				sleep: () => {
					throw new Error("non-retryable failure should not sleep");
				},
			},
			toolInvocationService: testToolService(),
		});

		await expect(
			nonRetryableRunner.runAINodeTurn(turnInput()),
		).resolves.toMatchObject({
			kind: "failed",
			modelResponse: {
				status: "failed",
				error: { message: "non-retryable AINode failure", retryable: false },
			},
		});
		expect(nonRetryableAdapter.calls).toHaveLength(1);
	});

	it("counts retry attempts against the AINode per-Turn model budget", async () => {
		const adapter = new SequenceProviderAdapter([
			[retryableFailure("retryable AINode failure")],
			completeAINodeEvents("should not run beyond the turn limit"),
		]);
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "retry-runtime" },
			adapter,
			persistence: createInMemoryModelCallPersistence(),
			modelRetry: {
				policy: { max_attempts: 2 },
				sleep: () => {
					throw new Error("retry must not sleep beyond remaining model budget");
				},
			},
			toolInvocationService: testToolService(),
		});

		await expect(
			runner.runAINodeTurn(
				turnInput({}, { runtimeLimits: { maxModelCallsPerTurn: 1 } }),
			),
		).resolves.toMatchObject({
			kind: "failed",
			modelResponse: {
				status: "failed",
				error: { message: "retryable AINode failure", retryable: true },
			},
		});
		expect(adapter.calls).toHaveLength(1);
	});

	it.each([
		{ name: "zero", maxAttempts: 0, remainingAttempts: 1 },
		{ name: "negative", maxAttempts: -1, remainingAttempts: 1 },
		{ name: "NaN", maxAttempts: Number.NaN, remainingAttempts: 1 },
		{ name: "fractional", maxAttempts: 1.5, remainingAttempts: 3 },
	])("caps a directly configured $name retry limit at the remaining AINode model budget", async ({ maxAttempts, remainingAttempts }) => {
		const adapter = new SequenceProviderAdapter([
			...Array.from({ length: remainingAttempts }, (_, index) => [retryableFailure(`budgeted failure ${index + 1}`)]),
			completeAINodeEvents("must not call the model beyond the remaining budget"),
		]);
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "retry-runtime" },
			adapter,
			persistence: createInMemoryModelCallPersistence(),
			modelRetry: { policy: { max_attempts: maxAttempts }, sleep: () => undefined },
			toolInvocationService: testToolService(),
		});

		const result = await runner.runAINodeTurn(turnInput({}, { runtimeLimits: { maxModelCallsPerTurn: remainingAttempts } }));
		expect(adapter.calls, "invalid max_attempts must not bypass the remaining AINode model budget").toHaveLength(remainingAttempts);
		expect(result).toMatchObject({
			kind: "failed",
			modelResponse: {
				status: "failed",
				error: { message: `budgeted failure ${remainingAttempts}`, retryable: true },
			},
		});
	});

	it("retries Captain Agent calls into one explicit complete Graph action", async () => {
		const adapter = new SequenceProviderAdapter([
			[retryableFailure("retryable Captain Agent failure")],
			captainGraphToolEvents(),
		]);
		const persistence = createInMemoryModelCallPersistence();
		const service = createCaptainService({
			model: { provider_id: "fake", model_id: "retry-runtime-captain" },
			adapter,
			persistence,
			modelRetry: {
				policy: { max_attempts: 2 },
				sleep: () => undefined,
			},
		});

		await expect(service.runTurn(captainInput())).resolves.toMatchObject({
			graphAction: "create",
			graphToolCall: {
				tool_call_id: "call_captain_retry_create",
				tool_id: "tool:graph.create",
				arguments_json: {
					revision: {
						name: "Retry workflow",
						execution_profile: {
							rerun: "safe",
							recovery: "restart",
						},
						draft_graph: buildLinearDraftGraph(),
					},
				},
			},
			modelResponse: { status: "completed" },
		});
		expect(adapter.calls).toHaveLength(2);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"model.model_call.started",
			"model.model_call.progress",
			"model.model_call.failed",
			"model.model_call.retry_state",
			"model.model_call.started",
			"model.model_call.progress",
			"model.model_call.progress",
			"model.model_call.completed",
			"model.model_call.retry_state",
		]);
	});
});

function testToolService() {
	return createToolInvocationService({
		registry: createToolRegistry(createFrameworkToolHandlers()),
		persistence: createInMemoryToolInvocationPersistence(),
	});
}

function retryableFailure(message: string): ModelStreamEvent {
	return {
		kind: "failed",
		error: {
			code: "provider_unavailable",
			message,
			retryable: true,
			retry_after_ms: 0,
		},
	};
}

function nonRetryableFailure(message: string): ModelStreamEvent {
	return {
		kind: "failed",
		error: { code: "provider_bad_request", message, retryable: false },
	};
}

function completeAINodeEvents(resultText: string): ModelStreamEvent[] {
	return [
		{
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: "call_complete",
				tool_id: "tool:ai_node.complete",
				arguments_json: { text: resultText },
			},
		},
		{
			kind: "completed",
			response: { status: "completed", stop_reason: "tool_calls" },
		},
	];
}

function captainGraphToolEvents(): ModelStreamEvent[] {
	return [
		{
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: "call_captain_retry_create",
				tool_id: "tool:graph.create",
				arguments_json: jsonValue({
					revision: {
						name: "Retry workflow",
						execution_profile: {
							rerun: "safe",
							recovery: "restart",
							reason: "The synthetic workflow is deterministic.",
						},
						draft_graph: buildLinearDraftGraph(),
					},
				}),
			},
		},
		{
			kind: "completed",
			response: { status: "completed", stop_reason: "tool_calls" },
		},
	];
}

function captainInput() {
	return {
		sessionId: "session_retry_runtime",
		projectRoot: "/tmp/nimblings-retry-runtime",
		messageText: "Create a tiny workflow.",
		tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
		requestedBy: {
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_captain",
		},
		modelCallId: "model_call_captain_retry",
	};
}

function jsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}

class SequenceProviderAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly calls: AdapterStreamInput[] = [];

	constructor(private readonly eventBatches: readonly ModelStreamEvent[][]) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.calls.push(input);
		for (const event of this.eventBatches[this.calls.length - 1] ?? []) {
			yield event;
		}
	}
}
