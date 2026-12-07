import { describe, expect, it } from "vitest";
import type { GuardExpression } from "../../../../../core";
import { createGuardRunner, type GuardRunner } from "../../../../../guards";
import type { DraftGraph } from "../../../../../graph";
import type { SessionDbHandle } from "../../../../../storage";
import { createTypeScriptExecutionService } from "../../../../../typescriptExecution";
import {
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("fatal node execution and ordinary Guard rejection", () => {
	it("normalizes a real TypeScript false result to an ordinary reason without an error code", async () => {
		const outcome = await createTypeScriptExecutionService().runTypeScriptGuard(
			{
				code: "return false;",
				operationRef: {
					typescriptExecutionId: "false_guard",
					operationId: "false_guard_operation",
				},
				inputs: {},
				variableSnapshot: {},
			},
		);
		expect(outcome.kind).toBe("succeeded");
		if (outcome.kind !== "succeeded")
			throw new Error("Guard did not execute successfully.");
		expect(outcome.result).toEqual({
			ok: false,
			reason: "TypeScript guard returned false.",
		});
	});

	it("retries a rejected AINode candidate and publishes only the accepted result", async () => {
		const fixture = await prepare(
			aiGraph({
				kind: "check",
				checker: {
					kind: "enum",
					input: { kind: "control_handoff" },
					values: ["ship"],
				},
			}),
			undefined,
			["draft", "ship"],
		);
		await fixture.drain();
		expect(flowRun(fixture).status).toBe("succeeded");
		expect(fixture.calls()).toBe(2);
		expect(
			rows(
				fixture.db,
				"SELECT status FROM node_runs WHERE graph_node_id='target' ORDER BY attempt",
			),
		).toEqual([{ status: "failed" }, { status: "succeeded" }]);
		expect(
			rows(fixture.db, "SELECT outcome FROM guard_checks ORDER BY created_at"),
		).toEqual([{ outcome: "failed" }, { outcome: "passed" }]);
		expect(
			rows(
				fixture.db,
				"SELECT json_body FROM node_results WHERE node_run_id IN (SELECT node_run_id FROM node_runs WHERE graph_node_id='target')",
			),
		).toEqual([{ json_body: JSON.stringify({ text: "ship" }) }]);
	});

	it("fails the exact AINode on a real TypeScript OutputGuard exception without repair", async () => {
		const fixture = await prepare(
			aiGraph({
				kind: "check",
				checker: {
					kind: "typescript_guard",
					code: 'throw new Error("guard execution exploded");',
				},
			}),
		);
		await fixture.drain();
		const error = assertFatal(fixture, "target", "guard execution exploded");
		expect(error.guard_id).toBe("output_guard");
		expect(error.diagnostics).toBeDefined();
		expect(fixture.calls()).toBe(1);
		expect(rows(fixture.db, "SELECT * FROM guard_checks")).toHaveLength(0);
		expect(
			rows(
				fixture.db,
				"SELECT * FROM node_results WHERE node_run_id IN (SELECT node_run_id FROM node_runs WHERE graph_node_id='target')",
			),
		).toHaveLength(0);
	});

	it("treats a missing input_guard input as a configuration exception", async () => {
		const expression: GuardExpression = {
			kind: "check",
			checker: { kind: "not_null", input: { kind: "control_handoff" } },
		};
		const graph = aiGraph();
		graph.nodes.find((node) => node.graph_node_id === "target")!.input_guard = {
			expression,
		};
		const fixture = await prepare(graph);
		await fixture.drain();
		const error = assertFatal(fixture, "target", "no Handoff Text");
		expect(error.guard_id).toBe("input_guard");
		expect(error.stack).toEqual(expect.stringContaining("no Handoff Text"));
		expect(fixture.calls()).toBe(0);
	});

	it("retains the actual TypeScriptNode failure and exact terminal cause", async () => {
		const graph = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("target", {
				code: 'throw new Error("node execution exploded");',
			})
			.end("end")
			.edge("start_target", "start", "target")
			.edge("target_end", "target", "end")
			.build();
		const fixture = await prepare(graph);
		await fixture.drain();
		assertFatal(fixture, "target", "node execution exploded");
		expect(fixture.calls()).toBe(0);
		expect(
			rows(
				fixture.db,
				"SELECT outcome FROM operations WHERE operation_kind='typescript'",
			),
		).toEqual([{ outcome: "failure" }]);
	});

	it("preserves user cancellation when an in-flight OutputGuard rejects its promise later", async () => {
		const entered = deferred();
		const release = deferred();
		const runner = createGuardRunner();
		runner.evaluateExpressionAsync = async () => {
			entered.resolve();
			await release.promise;
			throw new Error("late exception after user Stop");
		};
		const fixture = await prepare(
			aiGraph({
				kind: "check",
				checker: {
					kind: "not_null",
					input: { kind: "control_handoff" },
				},
			}),
			runner,
		);
		const draining = fixture.drain();
		await entered.promise;
		try {
			expect(
				await fixture.services.executionControlService.cancelFlowRun({
					flowRunId: fixture.flowRunId,
					clientCommandId: "user_stop",
					requestedBy: { actorId: "actor_captain" },
				}),
			).toMatchObject({ status: "completed", targetStatus: "cancelled" });
		} finally {
			release.resolve();
		}
		await draining;
		expect(flowRun(fixture).status).toBe("cancelled");
		expect(
			rows(
				fixture.db,
				"SELECT status FROM node_runs WHERE graph_node_id='target'",
			),
		).toEqual([{ status: "cancelled" }]);
		expect(
			rows(
				fixture.db,
				"SELECT * FROM events WHERE event_type='flow_run.terminal' AND json_extract(payload_json,'$.status')='failed'",
			),
		).toHaveLength(0);
	});

	it("fails a paused in-flight Guard with its original exception rather than entering recovery", async () => {
		const entered = deferred();
		const release = deferred();
		const runner = createGuardRunner();
		runner.evaluateExpressionAsync = async () => {
			entered.resolve();
			await release.promise;
			throw new Error("Guard failed during pause");
		};
		const fixture = await prepare(
			aiGraph({
				kind: "check",
				checker: {
					kind: "not_null",
					input: { kind: "control_handoff" },
				},
			}),
			runner,
		);
		const draining = fixture.drain();
		await entered.promise;
		try {
			await fixture.services.executionControlService.pauseFlowRun({
				flowRunId: fixture.flowRunId,
				clientCommandId: "pause_guard",
				requestedBy: { actorId: "actor_captain" },
			});
		} finally {
			release.resolve();
		}
		await draining;
		assertFatal(fixture, "target", "Guard failed during pause");
	});
});

function aiGraph(expression?: GuardExpression): DraftGraph {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("target", {
			context_mode: "fresh",
			initial_prompt: "Return the requested verdict.",
			...(expression ? { output_guard: { expression } } : {}),
		})
		.end("end")
		.edge("start_target", "start", "target")
		.edge("target_end", "target", "end")
		.build();
}

async function prepare(
	graph: DraftGraph,
	guard?: GuardRunner,
	completions = ["draft"],
) {
	const db = await openTempSessionDb();
	await persistCompiledGraph(db, "fatal_snapshot", graph);
	let calls = 0;
	const services = createCurrentTestFlowServices({
		db,
		guard,
		ids: createDeterministicIdSource("fatal"),
		modelCompletion: () => completions[calls++] ?? "ship",
	});
	const started = await services.flowRunService.startGraphVersionRun({
		graphVersionId: "fatal_snapshot",
		clientCommandId: "start_fatal",
		requestedBy: {
			actorId: "actor_captain",
			conversationId: "conversation_fatal",
		},
	});
	return {
		db,
		services,
		flowRunId: started.flowRunId,
		calls: () => calls,
		drain: async () => {
			try {
				return await services.drainSchedulerUntilIdle({
					flowRunId: started.flowRunId,
				});
			} finally {
				await services.agentRuntime.stop();
			}
		},
	};
}

function assertFatal(
	fixture: Awaited<ReturnType<typeof prepare>>,
	nodeId: string,
	message: string,
) {
	expect(flowRun(fixture)).toMatchObject({
		status: "failed",

	});
	const [node] = rows(
		fixture.db,
		"SELECT node_run_id, graph_node_id, status, error_json FROM node_runs WHERE graph_node_id=?",
		nodeId,
	);
	expect(node?.status).toBe("failed");
	const error = JSON.parse(node?.error_json as string);
	expect(error.message).toEqual(expect.stringContaining(message));
	const [terminal] = rows(
		fixture.db,
		`SELECT flow_event.caused_by_event_seq, cause.subject_id, cause.event_type
	 FROM events flow_event JOIN events cause ON cause.event_seq=flow_event.caused_by_event_seq
	 WHERE flow_event.event_type='flow_run.terminal' AND flow_event.subject_id=?`,
		fixture.flowRunId,
	);
	expect(terminal).toMatchObject({
		subject_id: node?.node_run_id,
		event_type: "node_run.terminal",
	});
	expect(
		rows(
			fixture.db,
			"SELECT * FROM events WHERE event_type='node_run.recovery_eligible'",
		),
	).toHaveLength(0);
	expect(
		rows(
			fixture.db,
			"SELECT * FROM node_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')",
		),
	).toHaveLength(0);
	expect(
		rows(
			fixture.db,
			"SELECT * FROM operations WHERE operation_status NOT IN ('finished','crashed')",
		),
	).toHaveLength(0);
	expect(rows(fixture.db, "PRAGMA foreign_key_check")).toHaveLength(0);
	return error;
}

function flowRun(fixture: { db: SessionDbHandle; flowRunId: string }) {
	return rows(
		fixture.db,
		"SELECT status FROM flow_runs WHERE flow_run_id=?",
		fixture.flowRunId,
	)[0]!;
}
function rows(db: SessionDbHandle, sql: string, ...args: string[]) {
	return db.sqlite.prepare(sql).all(...args) as Record<string, unknown>[];
}
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
