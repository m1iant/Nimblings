import { describe, expect, it } from "vitest";
import {
	ensureCaptainSessionFacts,
	readFlowRunPage,
	type AppServerContext,
} from "../../../../../server";
import { currentNodeLifecycle } from "../../../../../server/flowRuns/flowRunNodeLifecycle";
import type { FlowRunNodeLifecycleStepDTO } from "../../../../../server/flowRuns/flowRunPresentationContracts";
import {
	completeDecisionNode,
	createFlowRun,
	createGraphSnapshot,
	createGraphWithSnapshot,
	createNodeRun,
	recordGuardFacts,
	markFlowRunRunning,
	startNodeRun,
	startTypeScriptExecution,
	type NodeRunRow,
} from "../../../../../storage";
import {
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	buildTypeScriptDecisionDraftGraph,
	createCurrentTestFlowServices,
} from "../../../../support/harnesses/flowHarness";

function sequence(steps: FlowRunNodeLifecycleStepDTO[] | undefined) {
	return steps?.map((step) => `${step.kind}:${step.status}`);
}

async function startInputFlow(rejectInput = false) {
	const db = await openTempSessionDb("flow-node-lifecycle");
	await ensureCaptainSessionFacts(db, undefined, undefined);
	const builder = createGraphFixtureBuilder()
		.start("start")
		.inputNode("ask", { prompt: "Which option?" })
		.edge("start-ask", "start", "ask");
	if (rejectInput) {
		builder
			.typeScriptNode("guarded", {
				code: 'throw new Error("The body must not execute")',
				input_guard: {
					expression: {
						kind: "check",
						checker: {
							kind: "enum",
							input: { kind: "control_handoff" },
							values: ["allowed"],
						},
					},
				},
			})
			.edge("ask-guarded", "ask", "guarded")
			.end("end")
			.edge("guarded-end", "guarded", "end");
	} else {
		builder
			.outputNode("output")
			.end("end")
			.edge("ask-output", "ask", "output")
			.edge("output-end", "output", "end");
	}
	createGraphWithSnapshot(db, {
		graph_id: "input-graph",
		graph_snapshot_id: "input-snapshot",
		graph_json: graphSnapshotDocument(builder.build()),
	});
	const runtime = createCurrentTestFlowServices({
		db,
		ids: createDeterministicIdSource("lifecycle"),
	});
	const context: AppServerContext = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		flowRunService: runtime.flowRunService,
		flowRuntimeService: runtime.flowRuntimeService,
	};
	const started = await runtime.flowRunService.startGraphVersionRun({
		graphId: "input-graph",
		graphVersionId: "input-snapshot",
		clientCommandId: "start",
		requestedBy: { actorId: "actor_captain" },
	});
	await runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
	const page = await readFlowRunPage(context, started.flowRunId);
	return { db, runtime, context, flowRunId: started.flowRunId, page };
}

describe("FlowRun node lifecycle facts", () => {
	it("preserves actual input wait and answer history, event order and reload identity", async () => {
		const { db, runtime, context, flowRunId: flowRunId, page } = await startInputFlow();
		const pending = page!.presentation!.visits[0]!.attempts[0]!.lifecycle!;
		expect(sequence(pending)).toEqual([
			"status:ready",
			"status:running",
			"input:pending",
			"status:waiting_input",
		]);
		await runtime.executionControlService.answerInputRequest({
			inputRequestId: page!.presentation!.input_requests[0]!.input_request_id,
			clientCommandId: "answer",
			answer: "blue",
			requestedBy: { actorId: "actor_captain" },
		});
		await runtime.flowRuntimeService.kick({ flowRunId: flowRunId });
		const complete = await readFlowRunPage(context, flowRunId);
		const steps = complete!.presentation!.visits[0]!.attempts[0]!.lifecycle!;
		expect(sequence(steps)).toEqual([
			"status:ready",
			"status:running",
			"input:pending",
			"status:waiting_input",
			"input:answered",
			// After the answer the started NodeRun's `ready` and `running` are one Running stretch.
			"status:running",
			"status:succeeded",
		]);
		expect(steps.slice(0, pending.length)).toEqual(pending);
		const eventSeqs = steps.map((step) => step.event_seq!);
		expect(eventSeqs).toEqual([...eventSeqs].sort((a, b) => a - b));
		expect(new Set(steps.map((step) => step.id)).size).toBe(steps.length);
		expect(steps.every((step) => Boolean(step.occurred_at))).toBe(true);
		const reopened = await reopenTempSessionDb(db);
		const reload = await readFlowRunPage(
			{ ...context, db: reopened },
			flowRunId,
		);
		expect(reload?.presentation?.visits).toEqual(
			complete?.presentation?.visits,
		);
	});

	it("shows a rejected input check without implying the node code ran", async () => {
		const { db, runtime, context, flowRunId: flowRunId, page } =
			await startInputFlow(true);
		await runtime.executionControlService.answerInputRequest({
			inputRequestId: page!.presentation!.input_requests[0]!.input_request_id,
			clientCommandId: "reject",
			answer: "blocked",
			requestedBy: { actorId: "actor_captain" },
		});
		await runtime.flowRuntimeService.kick({ flowRunId: flowRunId });
		const rejected = await readFlowRunPage(context, flowRunId);
		const attempt = rejected!.presentation!.visits.find(
			(visit) => visit.graph_node_id === "guarded",
		)!.attempts[0]!;
		expect(attempt.status).toBe("failed");
		expect(sequence(attempt.lifecycle)).toEqual([
			"status:ready",
			"status:running",
			"guard:failed",
			"status:failed",
		]);
		expect(attempt.lifecycle?.[1]).toMatchObject({
			status: "running",
			label: "Running · input check",
		});
		expect(attempt.lifecycle?.[2]).toMatchObject({
			guard_id: "input_guard",
			label: "Input guard failed",
		});
		expect(
			db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM typescript_executions")
				.get(),
		).toEqual({ count: 0 });
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM node_results WHERE node_run_id=?",
				)
				.get(attempt.node_run_id),
		).toEqual({ count: 0 });
	});

	it("keeps input cancellation distinct from an answer or successful completion", async () => {
		const { runtime, context, flowRunId: flowRunId, page } = await startInputFlow();
		await runtime.executionControlService.cancelFlowRun({
			flowRunId: flowRunId,
			clientCommandId: "stop",
			requestedBy: { actorId: "actor_captain" },
		});
		const stopped = await readFlowRunPage(context, flowRunId);
		const attempt = stopped!.presentation!.visits[0]!.attempts[0]!;
		expect(attempt.status).toBe("cancelled");
		expect(sequence(attempt.lifecycle)).toEqual([
			...sequence(page!.presentation!.visits[0]!.attempts[0]!.lifecycle)!,
			"status:cancelled",
			"input:cancelled",
		]);
		expect(attempt.lifecycle?.at(-2)?.label).toBe("Cancelled");
	});

	it("isolates branch and guard facts by exact attempt and uses the run's Snapshot labels", async () => {
		const db = await openTempSessionDb("flow-branch-lifecycle");
		const graph = buildTypeScriptDecisionDraftGraph();
		graph.nodes.find((node) => node.graph_node_id === "decide")!.input_guard = {
			expression: {
				kind: "check",
				checker: { kind: "enum", input: { kind: "control_handoff" }, values: ["ship", "fix"] },
			},
		};
		createGraphWithSnapshot(db, {
			graph_id: testGraphIdForVersion("decision-snapshot"),
			graph_snapshot_id: "decision-snapshot",
			graph_json: graphSnapshotDocument(graph),
		});
		createFlowRun(db, { flow_run_id: "decision-flow", graph_snapshot_id: "decision-snapshot" });
		markFlowRunRunning(db, "decision-flow");
		const completeDecision = (id: string, branch: string) => {
			createNodeRun(db, { node_run_id: id, flow_run_id: "decision-flow", graph_node_id: "decide", status: "ready" });
			recordGuardFacts(db, {
				node_run_id: id,
				guard_id: "input_guard",
				outcome: "passed",
				result: { private: "body-secret" },
			});
			startNodeRun(db, id);
			const operation = startTypeScriptExecution(db, {
				node_run_id: id,
				execution_kind: "decision",
				input: { handoffText: branch },
			});
			completeDecisionNode(db, {
				typescript_execution_id: operation.typescript_execution_id,
				node_run_id: id,
				decision_value: branch,
				selected_edge_id: `e_decide_${branch}`,
			});
		};
		completeDecision("decision-first", "ship");
		completeDecision("decision-second", "fix");
		createGraphSnapshot(db, {
			graph_id: testGraphIdForVersion("decision-snapshot"),
			graph_snapshot_id: "new-snapshot",
			select: true,
			graph_json: graphSnapshotDocument({
				...graph,
				nodes: graph.nodes.map((node) =>
					node.graph_node_id === "ship_branch"
						? { ...node, label: "New result" }
						: node,
				),
			}),
		});
		const context: AppServerContext = {
			db,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			flowRunService: createCurrentTestFlowServices({ db }).flowRunService,
		};
		const page = await readFlowRunPage(context, "decision-flow");
		const visits = page!.presentation!.visits;
		expect(visits).toHaveLength(2);
		expect(
			visits.map((visit) =>
				visit.attempts.map((attempt) => attempt.node_run_id),
			),
		).toEqual([["decision-first"], ["decision-second"]]);
		const first = visits[0]!.attempts[0]!.lifecycle!;
		const second = visits[1]!.attempts[0]!.lifecycle!;
		expect(first.find((step) => step.kind === "branch")?.label).toBe(
			"Selected Ship",
		);
		expect(second.find((step) => step.kind === "branch")?.label).toBe(
			"Selected Fix",
		);
		expect(first.filter((step) => step.kind === "guard")).toHaveLength(1);
		expect(second.filter((step) => step.kind === "guard")).toHaveLength(1);
		expect(
			first.some((step) => second.some((other) => other.id === step.id)),
		).toBe(false);
		expect(JSON.stringify([first, second])).not.toContain("body-secret");
	});

	it.each([
		"pending",
		"waiting_agent",
		"waiting_tool",
		"failed",
		"interrupted",
		"cancelled",
	])("exposes only known %s state when event history is absent", (status) => {
		const steps = currentNodeLifecycle({
			node_run_id: "unknown-history",
			status,
		} as NodeRunRow);
		expect(steps).toHaveLength(1);
		// A tool call or a spawned Agent is shown as the running it is part of.
		expect(steps[0]).toMatchObject({ kind: "status", status: status.startsWith("waiting_") ? "running" : status });
		expect(steps[0]).not.toHaveProperty("event_seq");
		expect(steps[0]).not.toHaveProperty("occurred_at");
	});
});
