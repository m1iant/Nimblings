import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateModelRequestInputTokens, modelRequestInputBudget, type ModelRequest } from "../../../../../modelContext";

import type { TeammateRegistry } from "../../../../../config";
import type {
	AINodeTurnInput,
	AINodeTurnResult,
} from "../../../../../turnLoop";
import {
	createAINodeExecutionServices,
	createExecutionServices,
	type ExecutionServicesDeps,
} from "../../../../../execution";
import type { DraftGraph } from "../../../../../graph";
import { createGuardRunner } from "../../../../../guards";
import {
	FakeProviderAdapter,
	type FakeProviderScript,
} from "../../../../support/fakes/modelProviderFake";
import {
	closeConversation,
	completeModelCall,
	completeToolInvocation,
	createActorConversation,
	readNodeWorkCountSync,
	type SessionDbHandle,
	type SqliteParams,
	startInputRequest,
	startModelCall,
	startToolInvocation,
} from "../../../../../storage";
import { readToolFailureStreakSync } from "../../../../../storage/operations/toolWorkCountPolicy";
import type { ToolWorkCountFact } from "../../../../../storage/operations/toolWorkCountPolicy";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import {
	persistCompiledGraph,
	testGraphIdForVersion,
	noHostProcesses,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Fresh normalized AINode failure recovery", () => {
	it("compacts on a provider context refusal, keeps the latest tool batch verbatim, and terminally fails after the bounded retry", async () => {
		let calls = 0;
		let path = "";
		const toolId = "tool:context.read";
		const capability: NonNullable<Parameters<typeof createAINodeExecutionServices>[0]["extraCapabilities"]>[number] = {
			capability_id: "runtime.context.read", phase: "phase2", handlers: [{ spec: {
				tool_id: toolId, display_name: "Context read", description: "Read the test-owned legacy document.", input_schema: { type: "object", additionalProperties: false },
				kind: "builtin", mutating: false, spec_hash: "context_read_v1", source: { component: "tools", ref: "context.read" }, annotations: { read_only: true, mutating: false },
			}, execute() { calls++; return { ok: true, summary: "Document read.", modelText: readFileSync(path, "utf8") }; } }],
		};
		const toolScript = (id: string): FakeProviderScript => ({ script_id: id, events: [{ kind: "tool_call_completed", tool_call: {
			tool_call_id: id, tool_id: toolId, arguments_json: {}, provider_metadata: { provider_call_id: id, provider_tool_name: "context_read" },
		} }] });
		const contextFailure = (id: string): FakeProviderScript => ({ script_id: id, events: [{ kind: "failed", error: {
			code: "provider_context_length", message: "Input exceeds the context window.", retryable: false, provider_id: "fake", model_id: "deterministic",
		} }] });
		const checkpointScript = (id: string, text: string): FakeProviderScript => ({ script_id: id, events: [{ kind: "text_delta", text }] });
		const adapter = new SequentialFakeProviderAdapter([
			toolScript("read_a"), toolScript("read_b"), contextFailure("too_large"),
			checkpointScript("compaction_one", "CHECKPOINT_ONE: both legacy documents were read; nothing else is pending."),
			contextFailure("still_too_large"),
		]);
		const fixture = await createAdapterFixture("context_large_reopen", [], { adapter, extraCapabilities: [capability] });
		path = join(fixture.db.session.project_root, "legacy-large.txt");
		writeFileSync(path, "legacy document\n".repeat(400_000));
		const first = await driveToFailure(fixture);
		expect(boundarySnapshot(fixture.db, first.node_run_id).node_error).toContain("AI_NODE_CONTEXT_LIMIT_EXCEEDED");
		expect(calls).toBe(2);
		// Refused call → one compaction call → one retry that is refused again; no tool reruns.
		expect(adapter.requests).toHaveLength(5);
		const failedRequest = adapter.requests[2];
		if (!failedRequest) throw new Error("Missing refused request.");
		expect(estimateModelRequestInputTokens(failedRequest)).toBeLessThanOrEqual(modelRequestInputBudget(failedRequest));
		const compactionRequest = adapter.requests[3];
		if (!compactionRequest) throw new Error("Missing compaction request.");
		// The compaction request is the refused request (narrowed after the refusal) plus a final checkpoint request,
		// with the same tools offered but not callable.
		expect(compactionRequest.tools?.map((tool) => tool.id)).toEqual(failedRequest.tools?.map((tool) => tool.id));
		expect(compactionRequest.tool_choice).toBe("none");
		expect(compactionRequest.input.at(-1)?.title).toBe("Context checkpoint request");
		expect(estimateModelRequestInputTokens(compactionRequest)).toBeLessThan(estimateModelRequestInputTokens(failedRequest));
		const retried = adapter.requests[4];
		if (!retried) throw new Error("Missing retried request.");
		const retriedHistory = retried.input.filter((item) => item.layer === "owning_actor_history");
		expect(retriedHistory[0]?.text).toContain("Earlier context checkpoint");
		expect(retriedHistory[0]?.text).toContain("CHECKPOINT_ONE");
		// read_b was unread and stays verbatim; read_a was trimmed out of the narrowed compaction request, so the
		// summariser never saw it and it stays verbatim too instead of being lost.
		const sentToSummariser = new Set(compactionRequest.input.flatMap((item) => (item.tool_result?.toolCallId ? [item.tool_result.toolCallId] : [])));
		expect(retriedHistory.filter((item) => item.tool_result).map((item) => item.tool_result?.toolCallId))
			.toEqual(sentToSummariser.has("read_a") ? ["read_b"] : ["read_a", "read_b"]);
		expect(fixture.db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='system' AND json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get()).toEqual({ count: 1 });
		assertNoRecovery(fixture);
		assertIntegrity(fixture.db);
	});

	it("fails the Flow after ten actual Tool failures without granting recovery", async () => {
		let calls = 0;
		let repaired = false;
		const toolId = "tool:recovery.read";
		const scripts: FakeProviderScript[] = Array.from(
			{ length: 14 },
			(_, index) => ({
				script_id: `protected_tool_${index}`,
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: `protected_call_${index}`,
							tool_id: toolId,
							arguments_json: {},
						},
					},
				],
			}),
		);
		scripts.push(completionScript("protected_complete", "Recovered."));
		const fixture = await createAdapterFixture("protected_tool", scripts, {
			extraCapabilities: [
				{
					capability_id: "runtime.recovery.read",
					phase: "phase2",
					handlers: [
						{
							spec: {
								tool_id: toolId,
								display_name: "Recovery read",
								description: "Read the recovery target.",
								input_schema: { type: "object", additionalProperties: false },
								kind: "builtin",
								mutating: false,
								spec_hash: "recovery_read_v1",
								source: { component: "tools", ref: "recovery.read" },
								annotations: { read_only: true, mutating: false },
							},
							execute() {
								calls++;
								return repaired
									? { ok: true, summary: "Read succeeded." }
									: {
											ok: false,
											summary: "Read failed.",
											error: {
												code: "read_failed",
												message: "Target unavailable.",
											},
										};
							},
						},
					],
				},
			],
		});
		const invocationCount = () =>
			countWhere(fixture.db, "tool_invocations", "tool_id=?", toolId);
		const failureStreak = () => {
			const { payload_json: payloadJson } = one<{ payload_json: string }>(
				fixture.db,
				`SELECT event.payload_json FROM events event JOIN tool_invocations tool ON tool.tool_invocation_id=event.operation_id
				 WHERE event.event_type='operation.starting' AND tool.tool_id=? ORDER BY event.event_seq LIMIT 1`,
				toolId,
			);
			const fact = (
				JSON.parse(payloadJson) as { work_count: ToolWorkCountFact }
			).work_count;
			const target = fact.targets[0];
			if (!target) throw new Error("Missing persisted target.");
			return readToolFailureStreakSync(fixture.db, fact.scope_key, target.key)
				.count;
		};
		const first = await driveToFailure(fixture);
		const firstSnapshot = boundarySnapshot(fixture.db, first.node_run_id);
		expect(firstSnapshot.node_error).toContain(
			"TOOL_CONSECUTIVE_FAILURE_LIMIT",
		);
		expect(calls).toBe(10);
		expect(invocationCount()).toBe(10);
		expect(failureStreak()).toBe(10);
		assertNoRecovery(fixture);
		expect(boundarySnapshot(fixture.db, first.node_run_id)).toEqual(firstSnapshot);
		assertIntegrity(fixture.db);
	});

	it("keeps a failed attempt immutable and Restart creates a fresh Run and anonymous owner", async () => {
		const fixture = await createRunnerFixture("immutable_restart", [failedResult("provider_temporary", "First attempt failed."), completedResult("Restarted output.")]);
		const failed = await driveToFailure(fixture);
		const sourceFlow = fixture.flowRunId;
		const before = boundarySnapshot(fixture.db, failed.node_run_id);
		await restartFresh(fixture, "restart");
		expect(fixture.flowRunId).not.toBe(sourceFlow);
		await expectTerminal(fixture, "succeeded");
		const fresh = latestAiBoundary(fixture);
		expect(fresh).toMatchObject({ attempt: 1, node_status: "succeeded", turn_status: "completed" });
		expect(fresh.node_run_id).not.toBe(failed.node_run_id);
		expect(fresh.turn_id).not.toBe(failed.turn_id);
		expect(fresh.conversation_id).not.toBe(failed.conversation_id);
		expect(boundarySnapshot(fixture.db, failed.node_run_id)).toEqual(before);
		expect(one<{status:string}>(fixture.db, "SELECT status FROM flow_runs WHERE flow_run_id=?", sourceFlow)).toEqual({status:"failed"});
		assertIntegrity(fixture.db);
	});

	it("restarts a settled provider failure in a distinct Flow and Model operation", async () => {
		const fixture = await createAdapterFixture("provider_model", [
			providerFailureScript("provider_failure"),
			completionScript("provider_recovery", "Provider recovered."),
		]);
		const failed = await driveToFailure(fixture);
		expect(
			rows<OperationRow>(fixture.db, modelOperationsSql, fixture.flowRunId),
		).toEqual([
			expect.objectContaining({
				operation_status: "crashed",
				outcome: "failure",
			}),
		]);

		const sourceFlow = fixture.flowRunId;
		await restartFresh(fixture, "provider");
		await expectTerminal(fixture, "succeeded");
		const operations = [...rows<OperationRow>(fixture.db, modelOperationsSql, sourceFlow), ...rows<OperationRow>(fixture.db, modelOperationsSql, fixture.flowRunId)];
		expect(operations).toHaveLength(2);
		expect(operations.map((operation) => operation.outcome)).toEqual([
			"failure",
			"success",
		]);
		expect(
			new Set(operations.map((operation) => operation.operation_id)).size,
		).toBe(2);
		expect(
			rows<Pick<OperationRow, "operation_id" | "outcome">>(
				fixture.db,
				modelOperationsOrderingCounterexampleSql,
			),
		).toEqual([
			{ operation_id: "model_earlier_second_call", outcome: "failure" },
			{ operation_id: "model_later_first_call", outcome: "success" },
		]);
		assertIntegrity(fixture.db);
	});

	it("terminally fails a rejected AINode runner Promise with zero recovery authority", async () => {
		const fixture = await createRunnerFixture("runner_rejection", [
			async () => {
				throw new Error("Unexpected runner rejection.");
			},
		]);
		await expectTerminal(fixture, "failed");
		expect(latestAiBoundary(fixture)).toMatchObject({
			node_status: "failed",
			turn_status: "failed",
		});
		assertNoRecovery(fixture);
		expect(eventCount(fixture.db, "flow_run.terminal", fixture.flowRunId)).toBe(
			1,
		);
		assertIntegrity(fixture.db);
	});

	it("fails closed when a returned failure still owns a live ModelCall", async () => {
		let modelCallId = "";
		const fixture = await createRunnerFixture("live_model_failure", [
			(input, db) => {
				modelCallId = startModelCall(db, {
					model_call_id: "model_live_returned_failure",
					turn_id: requiredTurnId(input),
					provider_id: "fixture",
					model_id: "live",
					created_at: input.context.now(),
				}).model_call_id;
				return failedResult(
					"incoherent_failure",
					"The ModelCall is still live.",
				);
			},
		]);
		await expectTerminal(fixture, "failed");
		assertNoRecovery(fixture);
		expect(
			one<OperationRow>(
				fixture.db,
				"SELECT operation_id, operation_status, outcome FROM operations WHERE operation_id=?",
				modelCallId,
			),
		).toEqual({
			operation_id: modelCallId,
			operation_status: "finished",
			outcome: "failure",
		});
		expect(() =>
			completeModelCall(fixture.db, {
				model_call_id: modelCallId,
				outcome: "success",
				responses: [{ item_kind: "assistant_output", text_body: "late" }],
			}),
		).toThrow(/fenced/);
		assertIntegrity(fixture.db);
	});

	it("reconciles active Tool and Input-wait facts without granting recovery", async () => {
		for (const kind of ["tool", "input"] as const) {
			let operationId = "";
			const fixture = await createRunnerFixture(`live_${kind}`, [
				(input, db) => {
					if (kind === "input") {
						operationId = startInputRequest(db, {
							tool_invocation_id: `input_live_${kind}`,
							direct: {
								turn_id: requiredTurnId(input),
								input: { prompt: "wait" },
							},
							created_at: input.context.now(),
						}).input_request_id;
					} else {
						operationId = startToolInvocation(db, {
							tool_invocation_id: `tool_live_${kind}`,
							tool_id: "tool:fixture.live",
							direct: { turn_id: requiredTurnId(input), input: {} },
							created_at: input.context.now(),
						}).tool_invocation_id;
					}
					return failedResult("unsettled_dependency", `${kind} remains live.`);
				},
			]);
			await expectTerminal(fixture, "failed");
			assertNoRecovery(fixture);
			expect(
				one<OperationRow>(
					fixture.db,
					"SELECT operation_id, operation_status, outcome FROM operations WHERE operation_id=?",
					operationId,
				),
			).toEqual({
				operation_id: operationId,
				operation_status: "finished",
				outcome: kind === "input" ? "interrupted" : "failure",
			});
			if (kind === "input") {
				expect(
					one<{ status: string }>(
						fixture.db,
						"SELECT status FROM input_requests WHERE input_request_id=?",
						operationId,
					),
				).toEqual({ status: "cancelled" });
			}
			expect(() =>
				completeToolInvocation(fixture.db, {
					tool_invocation_id: operationId,
					outcome: "success",
					result: { late: true },
				}),
			).toThrow(/fenced/);
			assertIntegrity(fixture.db);
		}
	});

	it("preserves the Teammate owner across a failed Flow and its Restart", async () => {
		const registry = teammateRegistry();
		const fixture = await createAdapterFixture(
			"teammate_owner",
			[
				providerFailureScript("teammate_failure"),
				completionScript("teammate_recovery", "Teammate recovered."),
			],
			{ draft: teammateGraph(), teammateRegistry: registry },
		);
		const failed = await driveToFailure(fixture, "teammate_ai");
		const failedOwner = one<TeammateTurnOwner>(
			fixture.db,
			teammateOwnerSql,
			failed.turn_id,
		);
		expect(failedOwner).toMatchObject({
			actor_kind: "teammate",
			teammate_id: "reviewer",
			execution_teammate_id: "reviewer",
		});
		await restartFresh(fixture, "captain_teammate_restart");
		await expectTerminal(fixture, "succeeded");
		const fresh = latestAiBoundary(fixture, "teammate_ai");
		const freshOwner = one<TeammateTurnOwner>(
			fixture.db,
			teammateOwnerSql,
			fresh.turn_id,
		);
		expect(freshOwner).toEqual(failedOwner);
		expect(
			one<{ actor_kind: string }>(
				fixture.db,
				"SELECT actor_kind FROM actors WHERE actor_id='actor_captain'",
			),
		).toEqual({ actor_kind: "captain" });
		await expectTerminal(fixture, "succeeded");
		assertIntegrity(fixture.db);
	});

	it("terminalizes a non-AI input-Guard dependency exception without recovery authority", async () => {
		const throwingGuard = createGuardRunner();
		throwingGuard.evaluateExpressionAsync = async () => {
			throw new Error("Unexpected non-AI input Guard dependency exception.");
		};
		const fixture = await createRunnerFixture(
			"non_ai_exception",
			[completedResult("unused")],
			{
				draft: guardDependencyGraph(),
				guard: throwingGuard,
			},
		);
		await expectTerminal(fixture, "failed");
		const target = latestNodeBoundary(fixture, "guarded_target");
		expect(target.node_status).toBe("failed");
		assertNoRecovery(fixture);
		expect(
			one<{ error_json: string }>(
				fixture.db,
				"SELECT error_json FROM node_runs WHERE node_run_id=?",
				target.node_run_id,
			),
		).toEqual({
			error_json: expect.stringContaining("input Guard dependency exception"),
		});
		expect(count(fixture.db, "operations")).toBe(0);
		expect(
			countWhere(
				fixture.db,
				"node_runs",
				"flow_run_id=? AND graph_node_id='end'",
				fixture.flowRunId,
			),
		).toBe(0);
		expect(
			countWhere(
				fixture.db,
				"node_runs",
				"flow_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')",
				fixture.flowRunId,
			),
		).toBe(0);
		assertIntegrity(fixture.db);
	});

	it("terminalizes the ordinary dependency-throw matrix without recovery authority", async () => {
		for (const source of [
			"decision_typescript",
			"typescript_node",
			"shell_tool_service",
			"tool_node_service",
			"ai_context_provider",
			"teammate_registry",
		] as const) {
			const fixture = await createDependencyThrowFixture(source);
			await expectTerminal(fixture, "failed");
			assertNoRecovery(fixture);
			expect(latestNodeBoundary(fixture, "target").node_status, source).toBe(
				"failed",
			);
			expect(
				countWhere(
					fixture.db,
					"node_runs",
					"flow_run_id=? AND graph_node_id='end'",
					fixture.flowRunId,
				),
				source,
			).toBe(0);
			assertIntegrity(fixture.db);
		}
	});
});

type RuntimeServices = ReturnType<typeof createExecutionServices>;

type RecoveryFixture = {
	db: SessionDbHandle;
	services: RuntimeServices;
	flowRunId: string;
	clock: () => string;
	runInputs: AINodeTurnInput[];
};

type RunnerStep =
	| AINodeTurnResult
	| ((
			input: AINodeTurnInput,
			db: SessionDbHandle,
	  ) => AINodeTurnResult | Promise<AINodeTurnResult>);

type FixtureOptions = {
	draft?: DraftGraph;
	runtimeLimits?: ExecutionServicesDeps["runtimeLimits"];
	typescript?: ExecutionServicesDeps["typescript"];
	guard?: ExecutionServicesDeps["guard"];
	loadedSkillFragmentProvider?: ExecutionServicesDeps["loadedSkillFragmentProvider"];
};

async function createRunnerFixture(
	name: string,
	steps: RunnerStep[],
	options: FixtureOptions = {},
): Promise<RecoveryFixture> {
	const db = await openTempSessionDb();
	createRoot(db, name);
	const graphVersionId = `snapshot_recovery_${name}`;
	await persistCompiledGraph(
		db,
		graphVersionId,
		options.draft ?? recoveryGraph(),
	);
	const deterministicClock = createDeterministicClock({
		now: "2026-09-01T08:00:00.000Z",
		step_ms: 1,
	});
	const clock = () => deterministicClock.tick();
	const ids = createDeterministicIdSource(`recovery-${name}`);
	const composition = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
		db,
		ids,
		now: clock,
		model: { provider_id: "fake", model_id: "unused" },
		adapter: new FakeProviderAdapter(),
	});
	const runInputs: AINodeTurnInput[] = [];
	const services = createExecutionServices({
		db,
		ids,
		now: clock,
		runtimeLimits: options.runtimeLimits,
		typescript: options.typescript,
		guard: options.guard,
		loadedSkillFragmentProvider: options.loadedSkillFragmentProvider,
		aiNodeTurnRunner: {
			async runAINodeTurn(input) {
				runInputs.push(input);
				const step = steps.shift();
				if (!step) throw new Error(`Missing runner step for ${name}.`);
				return typeof step === "function" ? step(input, db) : step;
			},
		},
		toolInvocationService: composition.toolInvocationService,
		agentRuntime: composition.agentRuntime,
		modelCancellationRegistry: composition.modelCancellationRegistry,
	});
	const started = await startFixtureFlow(
		services,
		graphVersionId,
		name,
		options.runtimeLimits,
	);
	return { db, services, flowRunId: started.flowRunId, clock, runInputs };
}

async function createAdapterFixture(
	name: string,
	scripts: readonly FakeProviderScript[],
	options: {
		adapter?: FakeProviderAdapter;
		draft?: DraftGraph;
		teammateRegistry?: TeammateRegistry;
		extraCapabilities?: Parameters<
			typeof createAINodeExecutionServices
		>[0]["extraCapabilities"];
	} = {},
): Promise<RecoveryFixture> {
	const db = await openTempSessionDb();
	createRoot(db, name);
	const graphVersionId = `snapshot_recovery_${name}`;
	await persistCompiledGraph(
		db,
		graphVersionId,
		options.draft ?? recoveryGraph(),
		options.teammateRegistry
			? {
					teammateResolver: {
						async resolveTeammateRef(ref) {
							return { ok: true as const, ref };
						},
					},
				}
			: {},
	);
	const deterministicClock = createDeterministicClock({
		now: "2026-09-01T09:00:00.000Z",
		step_ms: 1,
	});
	const clock = () => deterministicClock.tick();
	const services = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
		db,
		ids: createDeterministicIdSource(`adapter-recovery-${name}`),
		now: clock,
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: options.adapter ?? new SequentialFakeProviderAdapter(scripts),
		teammateRegistry: options.teammateRegistry,
		extraCapabilities: options.extraCapabilities,
	});
	const started = await startFixtureFlow(services, graphVersionId, name);
	return {
		db,
		services,
		flowRunId: started.flowRunId,
		clock,
		runInputs: [],
	};
}

function createRoot(db: SessionDbHandle, name: string): void {
	createActorConversation(db, {
		actor_id: "actor_captain",
		actor_kind: "captain",
		conversation_id: `conversation_captain_${name}`,
	});
}

function startFixtureFlow(
	services: RuntimeServices,
	graphVersionId: string,
	name: string,
	runtimeLimits?: ExecutionServicesDeps["runtimeLimits"],
) {
	return services.flowRunService.startGraphVersionRun({
		graphId: testGraphIdForVersion(graphVersionId),
		graphVersionId,
		clientCommandId: `client_start_${name}`,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: `conversation_captain_${name}`,
		},
		runtimeLimits,
	});
}

type DependencyThrowSource =
	| "decision_typescript"
	| "typescript_node"
	| "shell_tool_service"
	| "tool_node_service"
	| "ai_context_provider"
	| "teammate_registry";

async function createDependencyThrowFixture(
	source: DependencyThrowSource,
): Promise<RecoveryFixture> {
	if (source === "teammate_registry") {
		const baseRegistry = createInMemoryTeammateRegistry([
			fakeTeammateDefinition("/fixture", {
				id: "reviewer",
				name: "Reviewer",
				description: "Throwing registry fixture.",
				prompt: "Unreachable.",
			}),
		]).registry;
		return createAdapterFixture(
			`dependency_${source}`,
			[completionScript("unreachable_teammate", "unreachable")],
			{
				draft: teammateTargetGraph(),
				teammateRegistry: {
					...baseRegistry,
					async get() {
						throw new Error("Unexpected Teammate registry dependency throw.");
					},
				},
			},
		);
	}
	const draft = dependencyThrowGraph(source);
	if (source === "decision_typescript" || source === "typescript_node") {
		return createRunnerFixture(
			`dependency_${source}`,
			[completedResult("unreachable")],
			{ draft, typescript: throwingTypeScript(`Unexpected ${source}`) },
		);
	}
	if (source === "ai_context_provider") {
		return createRunnerFixture(
			`dependency_${source}`,
			[completedResult("unreachable")],
			{
				draft,
				loadedSkillFragmentProvider: async () => {
					throw new Error("Unexpected AI context provider dependency throw.");
				},
			},
		);
	}
	return createToolThrowFixture(source, draft);
}

async function createToolThrowFixture(
	source: "shell_tool_service" | "tool_node_service",
	draft: DraftGraph,
): Promise<RecoveryFixture> {
	const name = `dependency_${source}`;
	const db = await openTempSessionDb();
	createRoot(db, name);
	const graphVersionId = `snapshot_recovery_${name}`;
	await persistCompiledGraph(db, graphVersionId, draft);
	const deterministicClock = createDeterministicClock({
		now: "2026-09-01T10:00:00.000Z",
		step_ms: 1,
	});
	const clock = () => deterministicClock.tick();
	const ids = createDeterministicIdSource(`dependency-${source}`);
	const composition = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
		db,
		ids,
		now: clock,
		model: { provider_id: "fake", model_id: "unused" },
		adapter: new FakeProviderAdapter(),
	});
	const toolInvocationService = {
		...composition.toolInvocationService,
		retryPendingTerminalPersistenceCleanups: () =>
			composition.toolInvocationService.retryPendingTerminalPersistenceCleanups(),
		async execute() {
			throw new Error(`Unexpected ${source} dependency throw.`);
		},
	};
	const services = createExecutionServices({
		db,
		ids,
		now: clock,
		aiNodeTurnRunner: composition.aiNodeTurnRunner,
		toolInvocationService,
		agentRuntime: composition.agentRuntime,
		modelCancellationRegistry: composition.modelCancellationRegistry,
	});
	const started = await startFixtureFlow(services, graphVersionId, name);
	return { db, services, flowRunId: started.flowRunId, clock, runInputs: [] };
}

async function driveToFailure(
	fixture: RecoveryFixture,
	graphNodeId = "ai_recover",
): Promise<AiBoundary> {
	const kicked = await fixture.services.flowRuntimeService.kick({
		flowRunId: fixture.flowRunId,
	});
	expect(kicked.result).toMatchObject({
		kind: "terminal",
		status: "failed",
	});
	const failed = latestAiBoundary(fixture, graphNodeId);
	expect(failed).toMatchObject({
		node_status: "failed",
		turn_status: "failed",
	});
	expect(flowState(fixture)).toEqual({
		status: "failed",
		terminal: true,
	});
	expect(
		eventCount(fixture.db, "node_run.recovery_eligible", failed.node_run_id),
	).toBe(0);
	return failed;
}

async function expectTerminal(
	fixture: RecoveryFixture,
	status: "succeeded" | "failed",
): Promise<void> {
	const kicked = await fixture.services.flowRuntimeService.kick({
		flowRunId: fixture.flowRunId,
	});
	expect(kicked.result).toMatchObject({ kind: "terminal", status });
	expect(flowState(fixture).status).toBe(status);
}

type AiBoundary = {
	node_run_id: string;
	attempt: number;
	node_status: string;
	turn_id: string;
	turn_status: string;
	conversation_id: string;
};

function latestAiBoundary(
	fixture: RecoveryFixture,
	graphNodeId = "ai_recover",
): AiBoundary {
	return latestNodeBoundary(fixture, graphNodeId);
}

function latestNodeBoundary(
	fixture: RecoveryFixture,
	graphNodeId: string,
): AiBoundary {
	return one<AiBoundary>(
		fixture.db,
		`SELECT node.node_run_id, node.attempt, node.status AS node_status,
		        COALESCE(turn_row.turn_id, '') AS turn_id,
		        COALESCE(turn_row.status, '') AS turn_status,
		        COALESCE(turn_row.conversation_id, '') AS conversation_id
		 FROM node_runs node LEFT JOIN turns turn_row
		   ON turn_row.node_run_id=node.node_run_id
		 WHERE node.flow_run_id=? AND node.graph_node_id=?
		 ORDER BY node.attempt DESC, turn_row.turn_ordinal DESC LIMIT 1`,
		fixture.flowRunId,
		graphNodeId,
	);
}

function boundarySnapshot(db: SessionDbHandle, nodeRunId: string) {
	return one<{
		node_run_id: string;
		node_status: string;
		node_error: string | null;
		turn_id: string;
		turn_status: string;
		terminal_at: string;
	}>(
		db,
		`SELECT node.node_run_id, node.status AS node_status,
		        node.error_json AS node_error, turn_row.turn_id,
		        turn_row.status AS turn_status, turn_row.terminal_at
		 FROM node_runs node JOIN turns turn_row
		   ON turn_row.node_run_id=node.node_run_id
		 WHERE node.node_run_id=?
		 ORDER BY turn_row.turn_ordinal DESC LIMIT 1`,
		nodeRunId,
	);
}

function flowState(fixture: RecoveryFixture) {
	const state = one<{
		status: string;
		terminal_at: string | null;
	}>(
		fixture.db,
		"SELECT status, terminal_at FROM flow_runs WHERE flow_run_id=?",
		fixture.flowRunId,
	);
	return {
		status: state.status,
		terminal: Boolean(state.terminal_at),
	};
}

function assertNoRecovery(fixture: RecoveryFixture): void {
	expect(flowState(fixture)).toEqual({
		status: "failed",
		terminal: true,
	});
	expect(eventCount(fixture.db, "node_run.recovery_eligible")).toBe(0);
}

function eventCount(
	db: SessionDbHandle,
	eventType: string,
	subjectId?: string,
): number {
	return one<{ total: number }>(
		db,
		`SELECT COUNT(*) AS total FROM events WHERE event_type=?${subjectId ? " AND subject_id=?" : ""}`,
		eventType,
		...(subjectId ? [subjectId] : []),
	).total;
}

function count(db: SessionDbHandle, table: string): number {
	return one<{ total: number }>(db, `SELECT COUNT(*) AS total FROM ${table}`)
		.total;
}

function countWhere(
	db: SessionDbHandle,
	table: string,
	where: string,
	...params: SqliteParams[]
): number {
	return one<{ total: number }>(
		db,
		`SELECT COUNT(*) AS total FROM ${table} WHERE ${where}`,
		...params,
	).total;
}

function one<T>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T {
	const row = db.sqlite.prepare(sql).get(...params) as T | undefined;
	if (!row) throw new Error(`Expected one row for ${sql}`);
	return row;
}

function rows<T>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T[] {
	return db.sqlite.prepare(sql).all(...params) as T[];
}

function assertIntegrity(db: SessionDbHandle): void {
	expect(
		one<{ integrity_check: string }>(db, "PRAGMA integrity_check"),
	).toEqual({
		integrity_check: "ok",
	});
	expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

function failedResult(code: string, message: string): AINodeTurnResult {
	return {
		kind: "failed",
		diagnostics: [{ code, message }],
		sourceRef: { kind: "ai_node_turn" },
	};
}

function completedResult(resultText: string): AINodeTurnResult {
	return {
		kind: "completed",
		resultText,
		result: { text: resultText },
		sourceRef: { kind: "ai_node_turn" },
		modelResponse: { status: "completed", stop_reason: "stop" },
	};
}

function providerFailureScript(scriptId: string): FakeProviderScript {
	return {
		script_id: scriptId,
		events: [
			{
				kind: "failed",
				error: {
					code: "fatal_adapter_error",
					message: "The provider failed this settled call.",
					retryable: false,
					provider_id: "fake",
					model_id: "deterministic",
				},
			},
		],
	};
}

class SequentialFakeProviderAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	private callCount = 0;

	constructor(
		private readonly sequentialScripts: readonly FakeProviderScript[],
	) {
		super();
	}

	override stream(input: Parameters<FakeProviderAdapter["stream"]>[0]) {
		this.requests.push(input.request);
		const script = this.sequentialScripts[this.callCount];
		this.callCount += 1;
		return new FakeProviderAdapter({ scripts: script ? [script] : [] }).stream(
			input,
		);
	}
}

function completionScript(
	scriptId: string,
	handoffText: string,
): FakeProviderScript {
	return {
		script_id: scriptId,
		events: [
			{
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: `${scriptId}_call`,
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: handoffText },
				},
			},
		],
	};
}

function recoveryGraph(): DraftGraph {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_recover", {
			context_mode: "fresh",
			initial_prompt: "Complete the recovery fixture.",
		})
		.end("end")
		.edge("edge_start_ai", "start", "ai_recover")
		.edge("edge_ai_end", "ai_recover", "end")
		.build();
}

function teammateGraph(): DraftGraph {
	return createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: "reviewer" }] },
	})
		.start("start")
		.aiNode("teammate_ai", {
			context_mode: "fresh",
			initial_prompt: "Run as the Reviewer Teammate.",
			teammate_ref: { teammateId: "reviewer" },
		})
		.end("end")
		.edge("edge_start_teammate", "start", "teammate_ai")
		.edge("edge_teammate_end", "teammate_ai", "end")
		.build();
}

function teammateTargetGraph(): DraftGraph {
	return createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: "reviewer" }] },
	})
		.start("start")
		.aiNode("target", {
			context_mode: "fresh",
			initial_prompt: "This Teammate lookup must throw.",
			teammate_ref: { teammateId: "reviewer" },
		})
		.end("end")
		.edge("edge_start_target", "start", "target")
		.edge("edge_target_end", "target", "end")
		.build();
}

function teammateRegistry(): TeammateRegistry {
	return createInMemoryTeammateRegistry([
		fakeTeammateDefinition("/fixture", {
			id: "reviewer",
			name: "Reviewer",
			description: "Fresh recovery Teammate fixture.",
			prompt: "Preserve this Teammate owner across recovery.",
			model: "inherit",
		}),
	]).registry;
}

function requiredTurnId(input: AINodeTurnInput): string {
	const turnId = input.context.turnId;
	if (!turnId) throw new Error("Expected a normalized AINode Turn id.");
	return turnId;
}

function guardDependencyGraph(): DraftGraph {
	return createGraphFixtureBuilder()
		.start("start")
		.typeScriptNode("guarded_target", {
			code: "return 'unreachable'",
			input_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "not_null",
						input: { kind: "control_handoff" },
					},
				},
			},
		})
		.end("end")
		.edge("edge_start_target", "start", "guarded_target")
		.edge("edge_target_end", "guarded_target", "end")
		.build();
}

function dependencyThrowGraph(
	source: Exclude<DependencyThrowSource, "teammate_registry">,
): DraftGraph {
	const graph = createGraphFixtureBuilder().start("start");
	if (source === "decision_typescript") {
		graph.decisionNode("target", { code: "return 'done'" });
	} else if (source === "typescript_node") {
		graph.typeScriptNode("target", { code: "return 'done'" });
	} else if (source === "shell_tool_service") {
		graph.shellNode("target", { command: "echo unreachable" });
	} else if (source === "tool_node_service") {
		graph.toolNode("target", {
			tool_name: "tool:fixture.throw",
			input: {},
		});
	} else {
		graph.aiNode("target", {
			context_mode: "fresh",
			initial_prompt: "The context provider must throw.",
		});
	}
	graph.end("end").edge("edge_start_target", "start", "target");
	if (source === "decision_typescript") {
		graph.edge("edge_target_end", "target", "end", { condition: {
			kind: "decision_case",
			value: "done",
		} });
	} else {
		graph.edge("edge_target_end", "target", "end");
	}
	return graph.build();
}

function throwingTypeScript(
	message: string,
): NonNullable<ExecutionServicesDeps["typescript"]> {
	const fail = async () => {
		throw new Error(message);
	};
	return {
		runTypeScriptNode: fail,
		runTypeScriptDecision: fail,
		runTypeScriptGuard: fail,
	};
}

type OperationRow = {
	operation_id: string;
	operation_status: string;
	outcome: string | null;
};

const modelOwnerStateSql = `SELECT operation.operation_id,
	operation.operation_status, operation.outcome, call.turn_id
	FROM operations operation JOIN model_calls call
	  ON call.model_call_id=operation.operation_id
	WHERE call.model_call_id=?`;

const modelOperationsOrderBySql = `turn_row.turn_ordinal, call.call_ordinal,
	operation.operation_id`;

const modelOperationsSql = `SELECT operation.operation_id,
	operation.operation_status, operation.outcome
	FROM operations operation JOIN model_calls call
	  ON call.model_call_id=operation.operation_id
	JOIN turns turn_row ON turn_row.turn_id=call.turn_id
	JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
	WHERE node.flow_run_id=? ORDER BY ${modelOperationsOrderBySql}`;

const modelOperationsOrderingCounterexampleSql = `WITH
	operation(operation_id, outcome) AS (
	  VALUES ('model_later_first_call', 'success'),
	         ('model_earlier_second_call', 'failure')
	),
	call(model_call_id, turn_id, call_ordinal) AS (
	  VALUES ('model_later_first_call', 'turn_later', 1),
	         ('model_earlier_second_call', 'turn_earlier', 2)
	),
	turn_row(turn_id, turn_ordinal) AS (
	  VALUES ('turn_later', 2), ('turn_earlier', 1)
	)
	SELECT operation.operation_id, operation.outcome
	FROM operation JOIN call ON call.model_call_id=operation.operation_id
	JOIN turn_row ON turn_row.turn_id=call.turn_id
	ORDER BY ${modelOperationsOrderBySql}`;

type TeammateTurnOwner = {
	actor_id: string;
	actor_kind: string;
	teammate_id: string;
	execution_teammate_id: string;
};

const teammateOwnerSql = `SELECT turn_row.actor_id, actor.actor_kind,
	actor.teammate_id, turn_row.execution_teammate_id
	FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id
	WHERE turn_row.turn_id=?`;

async function restartFresh(fixture: RecoveryFixture, suffix: string): Promise<void> {
	const source = fixture.flowRunId;
	const result = await fixture.services.executionControlService.restartFlowRun({
		flowRunId: source,
		clientCommandId: `restart_${suffix}`,
		requestedBy: { actorId: "actor_captain" },
	});
	expect(result.status, JSON.stringify(result)).toBe("completed");
	const applied = one<{ applied_flow_run_id: string }>(fixture.db,
		"SELECT applied_flow_run_id FROM commands WHERE command_id=?", result.commandId);
	expect(applied.applied_flow_run_id).not.toBe(source);
	fixture.flowRunId = applied.applied_flow_run_id;
}
