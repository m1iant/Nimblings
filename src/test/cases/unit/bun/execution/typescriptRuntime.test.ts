import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	type SessionDbHandle,
} from "../../../../../storage";
import type { TypeScriptExecutionService } from "../../../../../typescriptExecution";
import {
	readEventRows,
	readFreshFlow,
	readFlowVariables,
	readGuardChecks,
	readGuardPolicyDecisions,
	readNodeResults,
	readNodeRunRows,
	readOutputTexts,
	readTypeScriptExecutions,
} from "../../../../support/harnesses/flowReaders";
import {
	buildBadJsonTypeScriptProducerGraph,
	buildBadVariableWriteDraftGraph,
	buildTypeScriptNodeDraftGraph,
	buildTypeScriptDecisionDraftGraph,
	buildTypeScriptGuardDraftGraph,
	buildVariableWriteDraftGraph,
	createCurrentTestFlowServices,
	persistCompiledGraph,
	withAbilityRequest,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("flow deterministic runtime slice: TypeScript runtime", () => {
	it("runs TypeScriptNode through the TypeScript execution boundary and emits handoff text", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_typescript_node",
			buildTypeScriptNodeDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("typescript-node-flow"),
			now: () => clock.tick(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_typescript_node",
			clientCommandId: "client_command_typescript_node_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_ts",
				turnId: "turn_1",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		const nodeResults = readNodeResults(db, started.flowRunId);
		const typeScriptExecutions = readTypeScriptExecutions(
			db,
			started.flowRunId,
		);

		expect(drained.terminalStatus).toBe("succeeded");
		expect(nodeResults).toMatchObject([
			{
				graph_node_id: "format",
				text_body: "Typed handoff from child runner.",
			},
		]);
		expect(nodeResults[0]?.node_run_id).toBe(
			typeScriptExecutions[0]?.node_run_id,
		);
		expect(typeScriptExecutions).toMatchObject([
			{
				graph_node_id: "format",
				operation_status: "finished",
				outcome: "success",
			},
		]);
		expect(JSON.parse(typeScriptExecutions[0]?.result_json ?? "null")).toBe(
			"Typed handoff from child runner.",
		);
		expect(readOutputTexts(db, started.flowRunId)).toEqual([
			"Typed handoff from child runner.",
		]);
	});

	it("initializes Graph Variables and commits TypeScriptNode write requests through Flow", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_variables",
			buildVariableWriteDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:15.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("variable-flow"),
			now: () => clock.tick(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_variables",
			clientCommandId: "client_command_variable_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_var",
				turnId: "turn_1",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		const variables = readFlowVariables(db, started.flowRunId);

		expect(drained.terminalStatus).toBe("succeeded");
		expect(variables).toMatchObject([
			{
				variable_name: "count",
				is_set: true,
				value_json: 2,
			},
			{
				variable_name: "mode",
				is_set: true,
				value_json: "ready",
			},
		]);
		expect(readOutputTexts(db, started.flowRunId)).toEqual([
			"count=2;mode=ready",
		]);
	});

	it("denies TypeScriptNode variable writes through Effective Ability Policy", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_variable_write_policy_denied",
			withAbilityRequest(buildVariableWriteDraftGraph(), "write_variables", {
				id: "policy_deny_variable_write",
				profile: "custom",
				variables: { write: { deny: ["count"] } },
			}),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:45.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("variable-write-policy-flow"),
			now: () => clock.tick(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_variable_write_policy_denied",
			clientCommandId: "client_command_variable_write_policy_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_var_policy",
				turnId: "turn_1",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(readFreshFlow(db, started.flowRunId)).toMatchObject({
			status: "failed",
		});
		expect(readFlowVariables(db, started.flowRunId)).toMatchObject([
			{ variable_name: "count", is_set: true, value_json: 1 },
			{ variable_name: "mode", is_set: false, value_json: undefined },
		]);
		const writeDecisions = readGuardPolicyDecisions(
			db,
			started.flowRunId,
		);
		expect(writeDecisions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					outcome: "denied",
					reason_code: "variable_access_denied",
				}),
			]),
		);
		expect(JSON.parse(writeDecisions[0]?.detail_json ?? "null")).toMatchObject({
			variable_name: "count",
			action: "write",
		});
	});

	it("denies explicit TypeScriptNode variable reads through Effective Ability Policy", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_variable_read_policy_denied",
			withAbilityRequest(buildVariableWriteDraftGraph(), "write_variables", {
				id: "policy_deny_variable_read",
				profile: "custom",
				variables: { read: { deny: ["count"] } },
			}),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:55.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("variable-read-policy-flow"),
			now: () => clock.tick(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_variable_read_policy_denied",
			clientCommandId: "client_command_variable_read_policy_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_var_policy",
				turnId: "turn_1",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(readTypeScriptExecutions(db, started.flowRunId)).toEqual([]);
		const readDecisions = readGuardPolicyDecisions(
			db,
			started.flowRunId,
		);
		expect(readDecisions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					outcome: "denied",
					reason_code: "variable_access_denied",
				}),
			]),
		);
		expect(JSON.parse(readDecisions[0]?.detail_json ?? "null")).toMatchObject({
			variable_name: "count",
			action: "read",
		});
	});

	it("rejects TypeScriptNode variable writes that violate declared Graph Variable type", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_bad_variable_write",
			buildBadVariableWriteDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:20.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("bad-variable-flow"),
			now: () => clock.tick(),
			typescript: runtimeTypeMismatchService(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_bad_variable_write",
			clientCommandId: "client_command_bad_variable_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_var",
				turnId: "turn_2",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		const nodeRuns = readNodeRunRows(db, started.flowRunId);

		expect(drained.terminalStatus).toBe("failed");
		const badWrite = nodeRuns.find(
			(row) => row.graph_node_id === "bad_write",
		);
		expect(badWrite).toMatchObject({ status: "failed" });
		expect(JSON.parse(badWrite?.error_json ?? "null")).toMatchObject({
			diagnostics: { code: "FLOW_VARIABLE_WRITE_TYPE_MISMATCH" },
		});
		expect(readFlowVariables(db, started.flowRunId)).toMatchObject([
			{ variable_name: "count", is_set: true, value_json: 1 },
		]);
		expect(readNodeResults(db, started.flowRunId)).toHaveLength(0);
	});

	it("runs DecisionNode config.code through TypeScript before selecting the branch", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_typescript_decision",
			buildTypeScriptDecisionDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:30.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("typescript-decision-flow"),
			now: () => clock.tick(),
			modelCompletion: ({ graphNodeId }) => {
				if (graphNodeId === "classifier") return "ship";
				if (graphNodeId === "ship_branch")
					return "Selected TypeScript ship branch ran.";
				return "Unexpected TypeScript fix branch ran.";
			},
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_typescript_decision",
			clientCommandId: "client_command_typescript_decision_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_ts",
				turnId: "turn_2",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		const nodeRuns = readNodeRunRows(db, started.flowRunId);
		const typeScriptExecutions = readTypeScriptExecutions(
			db,
			started.flowRunId,
		);

		expect(drained.terminalStatus).toBe("succeeded");
		expect(
			nodeRuns.find((row) => row.graph_node_id === "decide"),
		).toMatchObject({ status: "succeeded" });
		const decisionResult = readNodeResults(
			db,
			started.flowRunId,
		).find((row) => row.graph_node_id === "decide");
		expect(JSON.parse(decisionResult?.json_body ?? "null")).toEqual({
			decision_value: "ship",
			selected_edge_id: "e_decide_ship",
			handoff_result_id: expect.any(String),
		});
		expect(decisionResult?.node_run_id).toBe(
			typeScriptExecutions[0]?.node_run_id,
		);
		expect(nodeRuns.map((row) => row.graph_node_id)).toContain("ship_branch");
		expect(nodeRuns.map((row) => row.graph_node_id)).not.toContain(
			"fix_branch",
		);
		expect(typeScriptExecutions).toMatchObject([
			{
				graph_node_id: "decide",
				operation_status: "finished",
				outcome: "success",
			},
		]);
		expect(
			readNodeResults(db, started.flowRunId).map(
				(row) => row.value,
			),
		).toContainEqual({ text: "Selected TypeScript ship branch ran." });
	});

	it("fails closed for non-AI incoming_contract before TypeScriptNode execution", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_guard_bad_json",
			buildBadJsonTypeScriptProducerGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:40.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("guard-bad-json-flow"),
			now: () => clock.tick(),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_guard_bad_json",
			clientCommandId: "client_command_guard_bad_json_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_guard",
				turnId: "turn_1",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("failed");
		expect(readTypeScriptExecutions(db, started.flowRunId)).toMatchObject(
			[{ graph_node_id: "producer", outcome: "success" }],
		);
		expect(readNodeResults(db, started.flowRunId)).toMatchObject([
			{ graph_node_id: "producer", text_body: "{not json" },
		]);
		const checks = readGuardChecks(db, started.flowRunId);
		expect(checks).toMatchObject([
			{
				guard_id: "incoming_contract",
				outcome: "failed",
			},
		]);
		expect(JSON.parse(checks[0]?.result_json ?? "null")).toMatchObject({
			ok: false,
			reason: expect.any(String),
			actual: "{not json",
		});
		const failedConsume = readNodeRunRows(db, started.flowRunId).find(
			(row) => row.graph_node_id === "consume",
		);
		expect(failedConsume).toMatchObject({ status: "failed" });
		expect(JSON.parse(failedConsume?.error_json ?? "null")).toMatchObject({
			message: expect.any(String),
			guard_id: "incoming_contract",
			graph_node_id: "consume",
			node_run_id: failedConsume?.node_run_id,
			actual: "{not json",
		});
	});

	it("makes an unnamed upstream result available to TypeScript inputs", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_wait_only_dependency",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("producer", {
					context_mode: "fresh",
					label: "Produce hidden wait-only text",
					initial_prompt: "Return text used only for readiness.",
				})
				.typeScriptNode("consume", {
					code: [
						"const keys = Object.keys(ctx.inputs)",
						"return keys.length === 0 ? 'no dependency data' : ctx.inputs[keys[0]].text",
					].join("\n"),
				})
				.outputNode("output", { label: "Display consume result" })
				.end("end")
				.edge("e_start_producer", "start", "producer")
				.edge("d_producer_consume_wait_only", "producer", "consume")
				.edge("e_consume_output", "consume", "output")
				.edge("e_output_end", "output", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:45.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("wait-only-dependency-flow"),
			now: () => clock.tick(),
			modelCompletion: () => "hidden wait-only text",
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_wait_only_dependency",
			clientCommandId: "client_command_wait_only_dependency_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_wait_only",
				turnId: "turn_1",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		const nodeResults = readNodeResults(db, started.flowRunId);

		expect(drained.terminalStatus).toBe("succeeded");
		expect(nodeResults).toMatchObject([
			{ graph_node_id: "producer", value_kind: "json", value: { text: "hidden wait-only text" } },
			{ graph_node_id: "consume", text_body: "hidden wait-only text" },
		]);
		expect(readOutputTexts(db, started.flowRunId)).toEqual([
			"hidden wait-only text",
		]);
	});

	it("terminalizes cancelled TypeScript work while suppressing late Flow writes", async () => {
		const scenarios = [
			{
				name: "node",
				graphVersionId: "graph_version_late_typescript_node",
				kind: "node" as const,
				cancelCommandId: "client_command_late_typescript_node_cancel",
				draft: createGraphFixtureBuilder({
					contract: {
						variables: [{ name: "marker", type: "string", initial: "initial" }],
					},
				})
					.start("start")
					.typeScriptNode("format", {
						writes_variables: ["marker"],
						code: [
							'ctx.variables.set("marker", "late")',
							'return "late node result"',
						].join("\n"),
					})
					.outputNode("output", { label: "Display node result" })
					.end("end")
					.edge("e_start_format", "start", "format")
					.edge("e_format_output", "format", "output")
					.edge("e_output_end", "output", "end")
					.build(),
				assertAfterCancel: async (db: SessionDbHandle, flowRunId: string) => {
					expect(readNodeResults(db, flowRunId)).toEqual([]);
					expect(readOutputTexts(db, flowRunId)).toEqual([]);
					expect(readFlowVariables(db, flowRunId)).toMatchObject([
						{
							variable_name: "marker",
							is_set: true,
							value_json: "initial",
						},
					]);
				},
			},
			{
				name: "decision",
				graphVersionId: "graph_version_late_typescript_decision",
				kind: "decision" as const,
				cancelCommandId: "client_command_late_typescript_decision_cancel",
				draft: createGraphFixtureBuilder()
					.start("start")
					.decisionNode("decide", { code: "return 'ship'" })
					.aiNode("ship_branch", {
						context_mode: "fresh",
						initial_prompt: "This branch must not run.",
					})
					.end("end")
					.edge("e_start_decide", "start", "decide")
					.edge("e_decide_ship", "decide", "ship_branch", { condition: {
						kind: "decision_case",
						value: "ship",
					} })
					.edge("e_ship_end", "ship_branch", "end")
					.build(),
				assertAfterCancel: async (db: SessionDbHandle, flowRunId: string) => {
					expect(readNodeResults(db, flowRunId)).toEqual([]);
					expect(
						readNodeRunRows(db, flowRunId).find(
							(row) => row.graph_node_id === "decide",
						),
					).toMatchObject({
						status: "cancelled",
					});
				},
			},
			{
				name: "guard",
				graphVersionId: "graph_version_late_typescript_guard",
				kind: "guard" as const,
				cancelCommandId: "client_command_late_typescript_guard_cancel",
				draft: buildTypeScriptGuardDraftGraph(),
				assertAfterCancel: async (db: SessionDbHandle, flowRunId: string) => {
					expect(readNodeResults(db, flowRunId)).toMatchObject([
						{ graph_node_id: "producer", value_kind: "json", value: { text: "allowed" } },
					]);
					expect(
						readNodeRunRows(db, flowRunId).find(
							(row) => row.graph_node_id === "guarded",
						),
					).toBeUndefined();
					expect(
						readEventRows(db, flowRunId).map((event) => event.event_type),
					).not.toEqual(
						expect.arrayContaining([
							"guards.guard_check.completed",
							"guards.guard_check.failed",
						]),
					);
				},
			},
		];

		for (const scenario of scenarios) {
			const db = await openTempSessionDb();
			await persistCompiledGraph(db, scenario.graphVersionId, scenario.draft);
			const clock = createDeterministicClock({
				now: "2026-05-16T00:08:50.000Z",
				step_ms: 1,
			});
			const delayed = createDelayedTypeScriptService(scenario.kind);
		const services = createCurrentTestFlowServices({
				db,
				ids: createDeterministicIdSource(`late-typescript-${scenario.name}`),
				now: () => clock.tick(),
				typescript: delayed.service,
				modelCompletion: () => "allowed",
			});

			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId: scenario.graphVersionId,
				clientCommandId: `client_command_late_typescript_${scenario.name}_run`,
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_late_typescript",
					turnId: "turn_start",
				},
			});
			const running = services.drainSchedulerUntilIdle({
				flowRunId: started.flowRunId,
			});
			await delayed.started.promise;

			const cancelled = await services.executionControlService.cancelFlowRun({
				flowRunId: started.flowRunId,
				clientCommandId: scenario.cancelCommandId,
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_late_typescript",
					turnId: "turn_cancel",
				},
			});
			delayed.release.resolve();
			await running;

			expect(cancelled).toMatchObject({
				status: "completed",
				targetStatus: "cancelled",
			});
			expect(readFreshFlow(db, started.flowRunId)).toMatchObject({
				status: "cancelled",
			});
			const typeScriptExecutions = readTypeScriptExecutions(
				db,
				started.flowRunId,
			);
			if (scenario.kind === "guard") {
				expect(typeScriptExecutions).toEqual([]);
			} else {
				expect(typeScriptExecutions).toMatchObject([
					{
						operation_status: "finished",
						outcome: "cancelled",
					},
				]);
				const terminalEvent = db.sqlite
					.prepare(`
						SELECT event_type, payload_json FROM events
						WHERE operation_id=? AND event_type='operation.terminal'
					`)
					.get(typeScriptExecutions[0]?.typescript_execution_id) as
					| { event_type: string; payload_json: string }
					| undefined;
				expect(terminalEvent?.event_type).toBe("operation.terminal");
				expect(
					JSON.parse(terminalEvent?.payload_json ?? "null"),
				).toMatchObject({
					operation_status: "finished",
					outcome: "cancelled",
				});
			}
			await scenario.assertAfterCancel(db, started.flowRunId);
		}
	});
});

function runtimeTypeMismatchService(): TypeScriptExecutionService {
	return {
		async runTypeScriptNode(input) {
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				resultText: "this result must not become graph-visible",
				requestedVariableWrites: [{ name: "count", value: "not a number" }],
				diagnostics: [],
				logs: [],
			};
		},
		async runTypeScriptDecision() {
			throw new Error(
				"Runtime type mismatch test does not run a DecisionNode.",
			);
		},
		async runTypeScriptGuard() {
			throw new Error(
				"Runtime type mismatch test does not run a TypeScript Guard.",
			);
		},
	};
}

function createDeferred(): {
	promise: Promise<void>;
	resolve: () => void;
} {
	let resolve!: () => void;
	const promise = new Promise<void>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}

function createDelayedTypeScriptService(kind: "node" | "decision" | "guard"): {
	service: TypeScriptExecutionService;
	started: ReturnType<typeof createDeferred>;
	release: ReturnType<typeof createDeferred>;
} {
	const started = createDeferred();
	const release = createDeferred();
	const service: TypeScriptExecutionService = {
		async runTypeScriptNode(input) {
			if (kind !== "node") throw new Error("Unexpected TypeScript node call");
			started.resolve();
			await release.promise;
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				resultText: "late node result",
				requestedVariableWrites: [{ name: "marker", value: "late" }],
				diagnostics: [],
				logs: [],
			};
		},
		async runTypeScriptDecision(input) {
			if (kind !== "decision")
				throw new Error("Unexpected TypeScript decision call");
			started.resolve();
			await release.promise;
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				value: "ship",
				diagnostics: [],
				logs: [],
			};
		},
		async runTypeScriptGuard(input) {
			if (kind !== "guard") throw new Error("Unexpected TypeScript guard call");
			started.resolve();
			await release.promise;
			return {
				kind: "succeeded",
				operationRef: input.operationRef,
				result: { ok: true },
				diagnostics: [],
				logs: [],
			};
		},
	};
	return { service, started, release };
}
