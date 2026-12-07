import { describe, expect, it } from "vitest";

import { createAINodeTurnRunner } from "../../../../../turnLoop";
import type { AINodeTurnResult } from "../../../../../turnLoop";
import {
	createExecutionServices,
	createInMemoryFlowRunModelCancellationRegistry,
} from "../../../../../execution";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
} from "../../../../../model";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import { readFlowRun } from "../../../../../storage";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	type ToolHandler,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { turnInput } from "../../../../support/harnesses/conversationsHarness";
import {
	buildLinearDraftGraph,
	createDeterministicIdSource,
} from "../../../../support";
import {
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { environmentRequestObserver } from "../../../../tooling/turnRuntime/requestCaptureEnvironment";

describe("AINode cooperative Flow Pause boundaries", () => {
	it("discards a late cancelled response before the stopped checkpoint, then admits a new Turn", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_late_response_checkpoint";
		await persistCompiledGraph(db, graphVersionId, buildLinearDraftGraph());
		const modelGate = deferred<void>();
		const adapter = new BarrierProviderAdapter([
			{ beforeEvents: modelGate.promise, events: completeEvents("discard this late result") },
			{ events: completeEvents("new Turn completed") },
		]);
		const toolInvocationService = createToolInvocationService({
			registry: createToolRegistry(createFrameworkToolHandlers()),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const runner = createAINodeTurnRunner({
			model: modelRef(), adapter, persistence: createInMemoryModelCallPersistence(),
			toolInvocationService,
		});
		let turnPromise: Promise<AINodeTurnResult> | undefined;
		const services = createExecutionServices({
			db, ids: createDeterministicIdSource("late-response-checkpoint"), toolInvocationService,
			aiNodeTurnRunner: {
				supportsTurnSteer: runner.supportsTurnSteer,
				runAINodeTurn(input) {
					turnPromise = runner.runAINodeTurn(input);
					// Observe the real runner result even when the Flow's durable-stop race
					// has already settled. Keep rejection handled until this test awaits it.
					void turnPromise.catch(() => undefined);
					return turnPromise;
				},
			},
		});
		const start = (clientCommandId: string) => services.flowRunService.startGraphVersionRun({
			graphVersionId, clientCommandId, requestedBy: { actorId: "actor_captain" },
		});
		const first = await start("client_late_checkpoint_first");
		const drain = services.drainSchedulerUntilIdle({ flowRunId: first.flowRunId, maxSteps: 20 });
		try {
			await waitUntil(() => adapter.calls.length === 1);
			if (!turnPromise) throw new Error("Expected the real node runner to start.");
			const interruptedTurn = turnPromise;
			await services.executionControlService.cancelFlowRun({
				flowRunId: first.flowRunId, clientCommandId: "client_late_checkpoint_cancel",
				requestedBy: { actorId: "actor_captain" },
			});
			modelGate.resolve();
			// A stopped registry checkpoint rejects. A late response must be discarded
			// before that boundary, preserving the runner's returned interruption result.
			const interrupted = await interruptedTurn;
			await drain;
			const second = await start("client_late_checkpoint_second");
			const next = await services.drainSchedulerUntilIdle({ flowRunId: second.flowRunId, maxSteps: 20 });
			expect(interrupted).toMatchObject({ kind: "failed", diagnostics: [{ code: "AI_NODE_TURN_INTERRUPTED" }] });
			expect(next).toMatchObject({ terminalStatus: "succeeded" });
			expect((await readFlowRun(db, second.flowRunId))?.status).toBe("succeeded");
			expect(adapter.calls).toHaveLength(2);
		} finally {
			modelGate.resolve();
			await turnPromise?.catch(() => undefined);
			await drain;
		}
	});

	it("projects paused from a real running Flow and continues the same AI coroutine", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_real_pause_boundary",
			buildLinearDraftGraph(),
		);
		const modelGate = deferred<void>();
		const adapter = new BarrierProviderAdapter([
			{
				beforeEvents: modelGate.promise,
				events: completeEvents("same coroutine completed"),
			},
		]);
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const toolInvocationService = createToolInvocationService({
			registry: createToolRegistry(createFrameworkToolHandlers()),
			persistence: toolPersistence,
		});
		const aiNodeTurnRunner = createAINodeTurnRunner({
			model: modelRef(),
			adapter,
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService,
		});
		const services = createExecutionServices({
			db,
			ids: createDeterministicIdSource("real-pause-boundary"),
			aiNodeTurnRunner: aiNodeTurnRunner,
			toolInvocationService,
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_real_pause_boundary",
			clientCommandId: "client_real_pause_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const drain = services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
			maxSteps: 20,
		});

		await waitUntil(() => adapter.calls.length === 1);
		await expect(
			services.executionControlService.pauseFlowRun({
				flowRunId: started.flowRunId,
				clientCommandId: "client_real_pause",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ targetStatus: "paused" });
		modelGate.resolve();
		await waitUntil(
			() =>
				db.sqlite
					.prepare("SELECT status FROM flow_runs WHERE flow_run_id = ?")
					.get(started.flowRunId) !== undefined &&
				(db.sqlite
					.prepare("SELECT status FROM flow_runs WHERE flow_run_id = ?")
					.get(started.flowRunId) as { status: string }).status === "paused",
		);

		expect(toolPersistence.events).toEqual([]);
		expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
			status: "paused",
		});
		await expect(
			services.executionControlService.resumeFlowRun({
				flowRunId: started.flowRunId,
				clientCommandId: "client_real_pause_continue",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ targetStatus: "running" });
		await expect(drain).resolves.toMatchObject({ terminalStatus: "succeeded" });
		expect(adapter.calls).toHaveLength(1);
	});

	it("finishes the admitted ModelCall, then parks before its tool", async () => {
		const modelGate = deferred<void>();
		const adapter = new BarrierProviderAdapter([
			{
				beforeEvents: modelGate.promise,
				events: completeEvents("paused after model"),
			},
		]);
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const registry = createInMemoryFlowRunModelCancellationRegistry();
		const scope = pauseScope();
		const run = createAINodeTurnRunner({
			model: modelRef(),
			adapter,
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: toolPersistence,
			}),
		}).runAINodeTurn(
			turnInput({}, pauseContext(registry, scope)),
		);

		await waitUntil(() => adapter.calls.length === 1);
		registry.requestPause({ flowRunId: scope.flowRunId });
		modelGate.resolve();
		await waitUntil(() => registry.pauseQuiescent({ flowRunId: scope.flowRunId }));

		expect(toolPersistence.events).toEqual([]);
		expect(adapter.calls).toHaveLength(1);
		expect(registry.continueFlowRun({ flowRunId: scope.flowRunId })).toBe(true);
		await expect(run).resolves.toMatchObject({
			kind: "completed",
			resultText: "paused after model",
		});
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		registry.releaseAINodeTurn(scope);
	});

	it("finishes the admitted tool, then parks before the follow-up ModelCall", async () => {
		const toolStarted = deferred<void>();
		const toolGate = deferred<void>();
		const adapter = new BarrierProviderAdapter([
			{ events: ordinaryToolEvents() },
			{ events: completeEvents("continued after tool") },
		]);
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const registry = createInMemoryFlowRunModelCancellationRegistry();
		const scope = pauseScope();
		const run = createAINodeTurnRunner({
			model: modelRef(),
			adapter,
			persistence: createInMemoryModelCallPersistence(),
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry([
					...createFrameworkToolHandlers(),
					slowToolHandler(toolStarted, toolGate),
				]),
				persistence: toolPersistence,
			}),
		}).runAINodeTurn(
			turnInput({}, pauseContext(registry, scope)),
		);

		await toolStarted.promise;
		registry.requestPause({ flowRunId: scope.flowRunId });
		toolGate.resolve();
		await waitUntil(() => registry.pauseQuiescent({ flowRunId: scope.flowRunId }));

		expect(adapter.calls).toHaveLength(1);
		expect(toolPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		registry.continueFlowRun({ flowRunId: scope.flowRunId });
		await expect(run).resolves.toMatchObject({
			kind: "completed",
			resultText: "continued after tool",
		});
		expect(adapter.calls).toHaveLength(2);
		registry.releaseAINodeTurn(scope);
	});
});

function pauseScope() {
	return {
		flowRunId: "flow_run_pause_boundary",
		nodeRunId: "node_run_pause_boundary",
		turnId: "turn_pause_boundary",
	};
}

function pauseContext(
	registry: ReturnType<typeof createInMemoryFlowRunModelCancellationRegistry>,
	scope: ReturnType<typeof pauseScope>,
) {
	return {
		flowRunId: scope.flowRunId,
		nodeRunId: scope.nodeRunId,
		turnId: scope.turnId,
		modelCancellation: registry.tokenForAINodeTurn(scope),
		toolCancellation: registry.toolTokenForAINodeTurn(scope),
		executionCheckpoint: () => registry.checkpointAINodeTurn(scope),
	};
}

function modelRef(): ModelProviderRef {
	return { provider_id: "fake", model_id: "pause-boundary" };
}

function completeEvents(handoffText: string): ModelStreamEvent[] {
	return [
		{
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: `call_complete_${handoffText.replaceAll(" ", "_")}`,
				tool_id: "tool:ai_node.complete",
				arguments_json: { text: handoffText },
			},
		},
		{
			kind: "completed",
			response: { status: "completed", stop_reason: "tool_calls" },
		},
	];
}

function ordinaryToolEvents(): ModelStreamEvent[] {
	return [
		{
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: "call_slow_tool",
				tool_id: "tool:test.slow",
				arguments_json: {},
			},
		},
		{
			kind: "completed",
			response: { status: "completed", stop_reason: "tool_calls" },
		},
	];
}

function slowToolHandler(
	started: Deferred<void>,
	gate: Deferred<void>,
): ToolHandler {
	return {
		spec: {
			tool_id: "tool:test.slow",
			display_name: "Slow test tool",
			description: "Deterministic Pause boundary test tool.",
			manual: "Used only by the Pause boundary regression.",
			spec_version: 1,
			namespace: "test",
			phase: "phase2",
			input_schema: { type: "object", additionalProperties: false },
			kind: "builtin",
			mutating: false,
			source: { component: "tools", ref: "pause-boundary-test" },
			annotations: { read_only: true, parallel_safe: false },
		},
		async execute() {
			started.resolve();
			await gate.promise;
			return { ok: true, summary: "slow tool completed" };
		},
	};
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for boundary.");
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

class BarrierProviderAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly calls: AdapterStreamInput[] = [];
	private readonly captureRequest = environmentRequestObserver("BarrierProviderAdapter");

	constructor(
		private readonly batches: readonly {
			beforeEvents?: Promise<void>;
			events: readonly ModelStreamEvent[];
		}[],
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.captureRequest?.(input);
		this.calls.push(input);
		const batch = this.batches[this.calls.length - 1];
		await batch?.beforeEvents;
		for (const event of batch?.events ?? []) yield event;
	}
}
