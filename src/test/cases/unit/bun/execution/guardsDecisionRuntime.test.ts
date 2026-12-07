import { describe, expect, it } from "vitest";

import type { JsonValue } from "../../../../../core";
import type { TypeScriptExecutionService } from "../../../../../typescriptExecution";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	readFreshFlow,
	readGuardChecks,
	readNodeResults,
	readNodeRunRows,
	readOutputTexts,
	readTypeScriptExecutions,
} from "../../../../support/harnesses/flowReaders";
import {
	buildDecisionDraftGraph,
	buildDecisionLiteralDraftGraph,
	buildGuardedJsonTypeScriptDraftGraph,
	buildOutputGuardDraftGraph,
	buildTypeScriptGuardDraftGraph,
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("flow deterministic runtime slice: Guards and DecisionNode runtime", () => {
	it("passes incoming_contract typed JSON views into TypeScriptNode inputs", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "guard_json", buildGuardedJsonTypeScriptDraftGraph());
		const run = await execute(db, "guard_json", "guard-json", {
			modelCompletion: () => '{"verdict":"ship"}',
		});
		expect(run.status).toBe("succeeded");
		expect(readOutputTexts(db, run.flowRunId)).toEqual(["ship"]);
		const check = readGuardChecks(db, run.flowRunId)[0];
		expect(check).toMatchObject({
			graph_node_id: "consume",
			guard_id: "incoming_contract",
			outcome: "passed",
		});
		expect(json(check?.result_json)).toMatchObject({
			ok: true,
			typed_views: [
				{
					name: "producer",
					value_kind: "json",
					value: { verdict: "ship" },
				},
			],
		});
		expect(readTypeScriptExecutions(db, run.flowRunId)).toMatchObject([
			{ graph_node_id: "consume", outcome: "success" },
		]);
	});

	it("hands the result a DecisionNode received to the chosen branch and records its own choice separately", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "decision_passthrough", createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("producer", { code: "return JSON.stringify({ report: 'PAYLOAD_77', items: [1, 2] });" })
			.decisionNode("decide", { label: "Route", code: "return JSON.parse(String(ctx.handoff)).report === 'PAYLOAD_77' ? 'go' : 'stop';" })
			.typeScriptNode("consumer", { code: "return JSON.stringify({ handoff: ctx.handoff, text: ctx.handoffText });" })
			.outputNode("published")
			.end("end")
			.edge("e_start", "start", "producer")
			.edge("e_decide", "producer", "decide")
			.edge("e_go", "decide", "consumer", { condition: { kind: "decision_case", value: "go" } })
			.edge("e_stop", "decide", "published", { condition: { kind: "decision_case", value: "stop" } })
			.edge("e_consumer_end", "consumer", "end")
			.edge("e_published_end", "published", "end")
			.build());
		const run = await execute(db, "decision_passthrough", "decision-passthrough");
		expect(run.status).toBe("succeeded");
		const results = readNodeResults(db, run.flowRunId);
		const producer = results.find((row) => row.graph_node_id === "producer");
		expect(json(results.find((row) => row.graph_node_id === "decide")?.json_body)).toEqual({
			decision_value: "go", selected_edge_id: "e_go", handoff_result_id: producer?.node_result_id,
		});
		const consumer = JSON.parse(String(results.find((row) => row.graph_node_id === "consumer")?.text_body)) as { handoff: unknown; text: string };
		expect(JSON.parse(String(consumer.handoff))).toEqual({ report: "PAYLOAD_77", items: [1, 2] });
		expect(consumer.text).toContain("PAYLOAD_77");
	});

	it("publishes the result a DecisionNode passed on through an OutputNode", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "decision_output", createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("producer", { code: "return 'PUBLISHED_TEXT_31';" })
			.decisionNode("decide", { label: "Route", code: "return 'publish';" })
			.outputNode("published")
			.end("end")
			.edge("e_start", "start", "producer")
			.edge("e_decide", "producer", "decide")
			.edge("e_publish", "decide", "published", { condition: { kind: "decision_case", value: "publish" } })
			.edge("e_end", "published", "end")
			.build());
		const run = await execute(db, "decision_output", "decision-output");
		expect(run.status).toBe("succeeded");
		expect(readOutputTexts(db, run.flowRunId)).toEqual(["PUBLISHED_TEXT_31"]);
	});

	it("passes incoming_contract typed enum views into DecisionNode inputs", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "decision_enum", enumDecisionGraph());
		const run = await execute(db, "decision_enum", "decision-enum", {
			modelCompletion: ({ graphNodeId }) =>
				graphNodeId === "classifier" ? " SHIP " : "done",
		});
		expect(run.status).toBe("succeeded");
		expect(json(readGuardChecks(db, run.flowRunId)[0]?.result_json)).toMatchObject({
			typed_views: [
				{ name: "classifier", value_kind: "enum", value: "ship" },
			],
		});
		expect(decision(db, run.flowRunId, "decide")).toEqual({
			decision_value: "ship",
			selected_edge_id: "e_decide_ship",
			handoff_result_id: expect.any(String),
		});
		expect(nodeIds(db, run.flowRunId)).toContain("ship_branch");
		expect(nodeIds(db, run.flowRunId)).not.toContain("fix_branch");
	});

	it("runs OutputGuard before recording candidate NodeResult text", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "output_guard", buildOutputGuardDraftGraph());
		const run = await execute(db, "output_guard", "output-guard");
		expect(run.status).toBe("failed");
		expect(readNodeResults(db, run.flowRunId)).toHaveLength(0);
		const check = readGuardChecks(db, run.flowRunId)[0];
		expect(check).toMatchObject({
			graph_node_id: "candidate",
			guard_id: "output_guard",
			outcome: "failed",
		});
		expect(json(check?.result_json)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("Expected one of"),
			repair: { selected: false, kind: "fail_node" },
		});
	});

	it("runs TypeScript Guard through the child execution boundary before target execution", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "typescript_guard", buildTypeScriptGuardDraftGraph());
		let guardCalls = 0;
		const typescript: TypeScriptExecutionService = {
			async runTypeScriptGuard(input) {
				guardCalls += 1;
				return {
					kind: "succeeded" as const,
					operationRef: input.operationRef,
					result: {
						ok: false,
						reason: "blocked by test Guard",
					},
					diagnostics: [],
					logs: [],
				};
			},
			async runTypeScriptNode() {
				throw new Error("guarded block must not execute");
			},
			async runTypeScriptDecision() {
				throw new Error("unexpected decision execution");
			},
		};
		const run = await execute(db, "typescript_guard", "typescript-guard", {
			modelCompletion: () => "blocked",
			typescript,
		});
		expect(run.status).toBe("failed");
		expect(guardCalls).toBe(1);
		expect(readTypeScriptExecutions(db, run.flowRunId)).toHaveLength(0);
		const check = readGuardChecks(db, run.flowRunId)[0];
		expect(check).toMatchObject({ guard_id: "input_guard", outcome: "failed" });
		expect(json(check?.result_json)).toMatchObject({
			ok: false,
			reason: "blocked by test Guard",
		});
		expect(result(db, run.flowRunId, "guarded")).toBeUndefined();
	});

	it("selects exactly one DecisionNode branch and does not create NodeRuns for unchosen branches", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "decision", buildDecisionDraftGraph());
		const run = await execute(db, "decision", "decision", {
			modelCompletion: ({ graphNodeId }) => {
				if (graphNodeId === "classifier") return "ship";
				if (graphNodeId === "ship_branch") return "Selected ship branch ran.";
				return "Unexpected unchosen branch ran.";
			},
		});
		const ids = nodeIds(db, run.flowRunId);
		const texts = readNodeResults(db, run.flowRunId).map((row) => typeof row.value === "object" && row.value !== null && "text" in row.value ? row.value.text : row.value);
		expect(run.status).toBe("succeeded");
		expect(decision(db, run.flowRunId, "decide")).toEqual({
			decision_value: "ship",
			selected_edge_id: "e_decide_ship",
			handoff_result_id: expect.any(String),
		});
		expect(ids).toContain("ship_branch");
		expect(ids).not.toContain("fix_branch");
		expect(ids).not.toContain("default_branch");
		expect(texts).toContain("Selected ship branch ran.");
		expect(texts).not.toContain("Unexpected unchosen branch ran.");
		expect(readFreshFlow(db, run.flowRunId)).toMatchObject({ status: "succeeded" });
	});

	it("re-enters a bounded DecisionNode repair loop with incremented attempts", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "decision_loop", decisionLoopGraph());
		let implementationCalls = 0;
		let testCalls = 0;
		const run = await execute(db, "decision_loop", "decision-loop", {
			modelCompletion: ({ graphNodeId }) => {
				if (graphNodeId === "implementation") {
					implementationCalls += 1;
					return `implementation ${implementationCalls}`;
				}
				if (graphNodeId === "test") {
					testCalls += 1;
					return testCalls === 1 ? "fail" : "pass";
				}
				return "unexpected";
			},
		});
		expect(run.status).toBe("succeeded");
		expect({ implementationCalls, testCalls }).toEqual({
			implementationCalls: 2,
			testCalls: 2,
		});
		const runs = readNodeRunRows(db, run.flowRunId);
		for (const graphNodeId of ["implementation", "test", "decision"]) {
			expect(
				runs.filter((row) => row.graph_node_id === graphNodeId).map((row) => row.attempt),
			).toEqual([1, 2]);
		}
		expect(decision(db, run.flowRunId, "decision", 2)).toEqual({
			decision_value: "pass",
			selected_edge_id: "e_decision_end",
			handoff_result_id: expect.any(String),
		});
	});

	it("handles DecisionNode boolean default fallback and missing-default failure", async () => {
		const defaultDb = await openTempSessionDb();
		await persistCompiledGraph(
			defaultDb,
			"decision_default",
			buildDecisionLiteralDraftGraph("false", true),
		);
		const defaultRun = await execute(defaultDb, "decision_default", "decision-default", {
			modelCompletion: ({ graphNodeId }) =>
				graphNodeId === "default_branch" ? "Default branch ran." : "unexpected",
		});
		expect(defaultRun.status).toBe("succeeded");
		expect(decision(defaultDb, defaultRun.flowRunId, "decide")).toEqual({
			decision_value: false,
			selected_edge_id: "e_decide_default",
		});
		expect(nodeIds(defaultDb, defaultRun.flowRunId)).toContain("default_branch");
		expect(nodeIds(defaultDb, defaultRun.flowRunId)).not.toContain("true_branch");

		const missingDb = await openTempSessionDb();
		await persistCompiledGraph(
			missingDb,
			"decision_missing",
			buildDecisionLiteralDraftGraph("'missing'", false),
		);
		const missingRun = await execute(missingDb, "decision_missing", "decision-missing", {
			modelCompletion: () => "must not run",
		});
		expect(missingRun.status).toBe("failed");
		expect(
			readNodeRunRows(missingDb, missingRun.flowRunId).find(
				(row) => row.graph_node_id === "decide",
			),
		).toMatchObject({ status: "failed" });
		expect(nodeIds(missingDb, missingRun.flowRunId)).not.toContain("true_branch");
		expect(readFreshFlow(missingDb, missingRun.flowRunId)).toMatchObject({
			status: "failed",
		});
	});
});

type ServicesInput = Parameters<typeof createCurrentTestFlowServices>[0];

async function execute(
	db: ServicesInput["db"],
	graphVersionId: string,
	idPrefix: string,
	extra: Partial<ServicesInput> = {},
): Promise<{ flowRunId: string; status?: string }> {
	const clock = createDeterministicClock({
		now: "2026-05-16T00:08:50.000Z",
		step_ms: 1,
	});
	const services = createCurrentTestFlowServices({
		db,
		ids: createDeterministicIdSource(idPrefix),
		now: () => clock.tick(),
		...extra,
	});
	const started = await services.flowRunService.startGraphVersionRun({
		graphVersionId,
		clientCommandId: `command_${idPrefix}`,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: "conversation_guard",
			turnId: "turn_guard",
		},
	});
	const drained = await services.drainSchedulerUntilIdle({
		flowRunId: started.flowRunId,
	});
	return { flowRunId: started.flowRunId, status: drained.terminalStatus };
}

function result(db: ServicesInput["db"], flowRunId: string, graphNodeId: string, attempt?: number) {
	return readNodeResults(db, flowRunId).find(
		(row) => row.graph_node_id === graphNodeId && (attempt === undefined || row.attempt === attempt),
	);
}

function decision(
	db: ServicesInput["db"],
	flowRunId: string,
	graphNodeId: string,
	attempt?: number,
): JsonValue | undefined {
	return json(result(db, flowRunId, graphNodeId, attempt)?.json_body);
}

function nodeIds(db: ServicesInput["db"], flowRunId: string): string[] {
	return readNodeRunRows(db, flowRunId).map((row) => row.graph_node_id);
}

function json(value: string | null | undefined): JsonValue | undefined {
	return value ? (JSON.parse(value) as JsonValue) : undefined;
}

function enumDecisionGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("classifier", {
			context_mode: "fresh",
			initial_prompt: "Return the release verdict.",
		})
		.decisionNode("decide", {
			incoming_contract: { kind: "enum", values: ["ship", "fix"] },
			code: "return ctx.inputs.classifier.enum",
		})
		.aiNode("ship_branch", { context_mode: "fresh", initial_prompt: "Ship." })
		.aiNode("fix_branch", { context_mode: "fresh", initial_prompt: "Fix." })
		.end("end")
		.edge("e_start_classifier", "start", "classifier")
		.edge("e_classifier_decide", "classifier", "decide")
		.edge("e_decide_ship", "decide", "ship_branch", { condition: {
			kind: "decision_case",
			value: "ship",
		} })
		.edge("e_decide_fix", "decide", "fix_branch", { condition: {
			kind: "decision_case",
			value: "fix",
		} })
		.edge("e_ship_end", "ship_branch", "end")
		.edge("e_fix_end", "fix_branch", "end")
		.build();
}

function decisionLoopGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("implementation", {
			context_mode: "fresh",
			initial_prompt: "Implement the change.",
		})
		.aiNode("test", { context_mode: "fresh", initial_prompt: "Test it." })
		.decisionNode("decision", { code: "return (ctx.handoffText ?? '').trim()" })
		.end("end")
		.edge("e_start_implementation", "start", "implementation")
		.edge("e_implementation_test", "implementation", "test")
		.edge("e_test_decision", "test", "decision")
		.edge("e_decision_end", "decision", "end", { condition: {
			kind: "decision_case",
			value: "pass",
		} })
		.edge("e_decision_repair", "decision", "implementation", { condition: {
			kind: "decision_case",
			value: "fail",
		} })
		.build();
}
