import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { describe, expect, it } from "vitest";
import { readSessionExecutionStateSync, submitCommand } from "../../../../../storage";
import { ensureCaptainActorConversation } from "../../../../../storage";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { recoverSessionStartup } from "../../../../../storage";
import { shutdownProductSessionExecutionWaiters } from "../../../../../server/bootstrap/start";
import { createBackgroundFlowRunRuntimeDrainer } from "../../../../../execution";
import { reopenTempSessionDb, openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

import type { SessionDbHandle } from "../../../../../storage";
import type { ToolHandler } from "../../../../../tools";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";

describe("Flow durable execution-start fence", () => {
	it("Continue promotes a preaccepted Graph with no Flow yet and preserves its branch join exactly once", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain" });
		await persistCompiledGraph(db, "queued_pause_snapshot", createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: 'return JSON.stringify({left: "", right: ""});' })
			.typeScriptNode("collect", { code: 'return "joined";' })
			.toolNode("left", { tool_name: "tool:test.flow_start_fence", input: { value: "left" } })
			.toolNode("right", { tool_name: "tool:test.flow_start_fence", input: { value: "right" } })
			.toolNode("join", { tool_name: "tool:test.flow_start_fence", input: { value: "joined" } })
			.end("end").edge("start_fork", "start", "fork").edge("left_in", "fork", "left").edge("right_in", "fork", "right")
			.edge("left_out", "left", "collect", { input_name: "left" })
			.edge("right_out", "right", "collect", { input_name: "right" })
			.edge("collect_join", "collect", "join").edge("joined", "join", "end").build(), {});
		const handler = countingToolHandler();
		const services = createCurrentTestFlowServices({ db, extraHandlers: [handler.handler] });
		const graph = db.sqlite.prepare("SELECT graph_id FROM graphs LIMIT 1").get() as { graph_id: string };
		const admission = services.graphFlowRuntime.admitFlowRun({ graphId: graph.graph_id, graphSnapshotId: "queued_pause_snapshot", clientCommandId: "queued_before_pause" });
		if (admission.kind !== "accepted") throw new Error("Graph admission failed");
		submitCommand(db, { command_type: "session.pause", client_command_id: "pause_queue", expected_control_sequence: 0 });
		expect(services.graphFlowRuntime.applyFlowRunCommand(admission.command.command_id).status).toBe("queued");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
		const context = { db, sessionId: db.session.session_id, flowRunService: services.flowRunService, flowRuntimeService: services.flowRuntimeService };
		const body = { client_command_id: "continue_queue", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } } };
		expect(await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "continue" }, body)).toMatchObject({ http_status: 200, body: { status: "completed", result_ref: { kind: "session" } } });
		await waitUntil(async () => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='succeeded'").get()));
		expect(await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "continue" }, body)).toMatchObject({ body: { status: "already_applied", current_ref: { kind: "session" } } });
		expect(handler.calls).toBe(3);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 1 });
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_runs WHERE attempt=1").get()).toEqual({ count: 7 });
	});
	it("host close releases a parked Flow and a reopened paused drainer starts no work", async () => {
		let db = await openTempSessionDb();
		prepareSessionRuntimeStartup(db);
		await persistCompiledGraph(db, "close_pause_snapshot", createGraphFixtureBuilder().start("start").end("end").edge("edge", "start", "end").build());
		let paused = false;
		const services = createCurrentTestFlowServices({ db, beforeFlowExecutionStart(boundary) {
			if (paused || boundary.kind !== "node_run_running") return;
			paused = true;
			submitCommand(db, { command_type: "session.pause", client_command_id: "pause_close", expected_control_sequence: 0 });
		} });
		const started = await services.flowRunService.startGraphVersionRun({ graphVersionId: "close_pause_snapshot", clientCommandId: "close_run", requestedBy: { actorId: "actor_captain" } });
		const drainer = createBackgroundFlowRunRuntimeDrainer({ db, flowRuntimeService: services.flowRuntimeService });
		drainer.start();
		await waitUntil(async () => readSessionExecutionStateSync(db).status === "paused");
		const before = readNodeRunRows(db, started.flowRunId);
		shutdownProductSessionExecutionWaiters({ db, sessionId: db.session.session_id, flowRunService: services.flowRunService });
		expect(await drainer.stop({ timeoutMs: 1000 })).toBe("stopped");
		expect(readNodeRunRows(db, started.flowRunId)).toEqual(before);
		expect(readFreshFlow(db, started.flowRunId)?.status).toBe("running");
		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db);
		recoverSessionStartup({ db });
		let kicks = 0;
		const reopenedDrainer = createBackgroundFlowRunRuntimeDrainer({ db, flowRuntimeService: { async kick() { kicks++; throw new Error("paused reopen must not dispatch"); } } });
		reopenedDrainer.start();
		expect(await reopenedDrainer.stop({ timeoutMs: 1000 })).toBe("stopped");
		expect(kicks).toBe(0);
		expect(readSessionExecutionStateSync(db)).toMatchObject({ status: "paused", control_sequence: 1 });
	});
	it.each([["node_run_ready", "flow"], ["node_run_running", "flow"], ["node_run_ready", "session"], ["node_run_running", "session"]] as const)(
		"parks %s at its exact %s start fence and Continue creates one attempt",
		async (boundary, scope) => {
			const db = await openTempSessionDb();
			const graphVersionId = `graph_version_start_fence_${boundary}`;
			await persistCompiledGraph(
				db,
				graphVersionId,
				createGraphFixtureBuilder()
					.start("start")
					.end("end")
					.edge("start_end", "start", "end")
					.build(),
			);
			let paused = false;
			let services!: ReturnType<typeof createCurrentTestFlowServices>;
			services = createCurrentTestFlowServices({
				db,
				ids: createDeterministicIdSource(`start-fence-${boundary}`),
				async beforeFlowExecutionStart(input) {
					if (input.kind !== boundary || paused) return;
					paused = true;
					await controlExecution(scope, db, services, "pause", {
						flowRunId: input.flowRunId,
						clientCommandId: `command_start_fence_${boundary}_pause`,
						requestedBy: { actorId: "actor_captain" },
					});
				},
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId,
				clientCommandId: `command_start_fence_${boundary}_start`,
				requestedBy: { actorId: "actor_captain" },
			});
			const drain = services.drainSchedulerUntilIdle({
				flowRunId: started.flowRunId,
				maxSteps: 20,
			});

			await waitUntil(
				async () => scope === "session" ? readSessionExecutionStateSync(db).status === "paused" : readFreshFlow(db, started.flowRunId)?.status === "paused",
			);
			expect(paused).toBe(true);
			const parkedRuns = readNodeRunRows(db, started.flowRunId);
			if (boundary === "node_run_ready") {
				expect(parkedRuns).toEqual([]);
			} else {
				expect(parkedRuns).toEqual([
					expect.objectContaining({
						graph_node_id: "start",
						status: "ready",
						attempt: 1,
					}),
				]);
			}

			await controlExecution(scope, db, services, "continue", {
				flowRunId: started.flowRunId,
				clientCommandId: `command_start_fence_${boundary}_continue`,
				requestedBy: { actorId: "actor_captain" },
			});
			await expect(drain).resolves.toMatchObject({
				terminalStatus: "succeeded",
			});
			const completedRuns = readNodeRunRows(db, started.flowRunId);
			expect(completedRuns).toHaveLength(2);
			expect(completedRuns.every((run) => run.attempt === 1)).toBe(true);
			expect(new Set(completedRuns.map((run) => run.node_run_id)).size).toBe(2);
		},
	);

	it.each(["flow", "session"] as const)("parks a ToolNode at the %s fence and starts its handler once after Continue", async (scope) => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_start_fence_tool_node";
		await persistCompiledGraph(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool", {
					label: "Fenced ToolNode",
					tool_name: "tool:test.flow_start_fence",
					input: { value: "resume once" },
				})
				.end("end")
				.edge("start_tool", "start", "tool")
				.edge("tool_end", "tool", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-08-26T03:00:00.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("start-fence-tool-node");
		const handler = countingToolHandler();
		let paused = false;
		let services!: ReturnType<typeof createCurrentTestFlowServices>;
		services = createCurrentTestFlowServices({
			db,
			ids,
			now: () => clock.tick(),
			extraHandlers: [handler.handler],
			async beforeFlowExecutionStart(input) {
				if (input.kind !== "tool_invocation" || paused) return;
				paused = true;
				await controlExecution(scope, db, services, "pause", {
					flowRunId: input.flowRunId,
					clientCommandId: "command_start_fence_tool_node_pause",
					requestedBy: { actorId: "actor_captain" },
				});
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "command_start_fence_tool_node_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const drain = services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
			maxSteps: 20,
		});

		await waitUntil(
			async () => scope === "session" ? readSessionExecutionStateSync(db).status === "paused" : readFreshFlow(db, started.flowRunId)?.status === "paused",
		);
		expect(handler.calls).toBe(0);
		expect(readToolOperations(db, started.flowRunId)).toEqual([]);
		expect(
			readNodeRunRows(db, started.flowRunId).find(
				(row) => row.graph_node_id === "tool",
			),
		).toMatchObject({ status: "running", attempt: 1 });

		await controlExecution(scope, db, services, "continue", {
			flowRunId: started.flowRunId,
			clientCommandId: "command_start_fence_tool_node_continue",
			requestedBy: { actorId: "actor_captain" },
		});
		await expect(drain).resolves.toMatchObject({ terminalStatus: "succeeded" });
		expect(handler.calls).toBe(1);
		expect(readToolOperations(db, started.flowRunId)).toEqual([
			expect.objectContaining({
				outcome: "success",
				operation_status: "finished",
			}),
		]);
	});

	it("does not commit paused before an already-ready incoming guard failure settles", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_start_fence_guard_quiescence";
		await persistCompiledGraph(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("guarded", {
					label: "Guarded runtime",
					incoming_contract: {
						kind: "enum",
						values: ["never_matches_start_result"],
					},
					code: "return 'must not execute'",
				})
				.end("end")
				.edge("start_guarded", "start", "guarded")
				.edge("guarded_end", "guarded", "end")
				.build(),
		);
		let pauseRequested = false;
		const observedReadyNodes: string[] = [];
		let services!: ReturnType<typeof createCurrentTestFlowServices>;
		services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("start-fence-guard-quiescence"),
			async afterFlowExecutionStart(input) {
				if (pauseRequested || input.kind !== "node_run_ready") return;
				const node = db.sqlite
					.prepare("SELECT graph_node_id FROM node_runs WHERE node_run_id=?")
					.get(input.nodeRunId) as { graph_node_id: string } | undefined;
				observedReadyNodes.push(node?.graph_node_id ?? "missing");
				if (node?.graph_node_id !== "guarded") return;
				pauseRequested = true;
				await services.executionControlService.pauseFlowRun({
					flowRunId: input.flowRunId,
					clientCommandId: "command_guard_quiescence_pause",
					requestedBy: { actorId: "actor_captain" },
				});
			},
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "command_guard_quiescence_start",
			requestedBy: { actorId: "actor_captain" },
		});
		const terminal = await services.flowRuntimeService.kick({
			flowRunId: started.flowRunId,
		});
		expect(terminal).toMatchObject({
			result: { kind: "terminal", status: "failed" },
		});
		const failedFlow = readFreshFlow(db, started.flowRunId);
		const failedNode = readNodeRunRows(db, started.flowRunId).find(
			(row) => row.graph_node_id === "guarded",
		);
		expect({ pauseRequested, observedReadyNodes }).toEqual({
			pauseRequested: true,
			observedReadyNodes: ["start", "guarded"],
		});
		expect(failedFlow).toMatchObject({ status: "failed", active: false });
		expect(failedNode).toMatchObject({ status: "failed", attempt: 1 });
		expect(failedNode?.last_event_seq).toBeLessThan(
			failedFlow?.last_event_seq ?? 0,
		);
		const pausedEventCount = (
			db.sqlite
				.prepare(`
					SELECT COUNT(*) AS count FROM events
					WHERE subject_kind='flow_run' AND subject_id=?
					  AND event_type='flow_run.paused'
				`)
				.get(started.flowRunId) as { count: number }
		).count;
		expect(pausedEventCount).toBe(0);
	});
});

type FreshNodeRun = {
	node_run_id: string;
	graph_node_id: string;
	attempt: number;
	status: string;
	last_event_seq: number | null;
};

function readFreshFlow(db: SessionDbHandle, flowRunId: string) {
	const row = db.sqlite
		.prepare(`
			SELECT flow.status,
			       (SELECT MAX(event.event_seq) FROM events event
			         WHERE event.subject_kind='flow_run'
			           AND event.subject_id=flow.flow_run_id
			           AND event.event_type='flow_run.terminal') AS last_event_seq
			FROM flow_runs flow WHERE flow.flow_run_id=?
		`)
		.get(flowRunId) as
		| { status: string; last_event_seq: number | null }
		| undefined;
	return row
		? {
				...row,
				active: !["succeeded", "failed", "cancelled", "interrupted"].includes(
					row.status,
				),
			}
		: undefined;
}

function readNodeRunRows(
	db: SessionDbHandle,
	flowRunId: string,
): FreshNodeRun[] {
	return db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, node.attempt, node.status,
			       (SELECT MAX(event.event_seq) FROM events event
			         WHERE event.subject_kind='node_run'
			           AND event.subject_id=node.node_run_id
			           AND event.event_type='node_run.terminal') AS last_event_seq
			FROM node_runs node WHERE node.flow_run_id=?
			ORDER BY node.ready_event_seq, node.node_run_id
		`)
		.all(flowRunId) as FreshNodeRun[];
}

function readToolOperations(db: SessionDbHandle, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT operation.operation_status, operation.outcome
			FROM tool_invocations tool JOIN operations operation
			  ON operation.operation_id=tool.tool_invocation_id
			JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id
			WHERE node.flow_run_id=? ORDER BY tool.tool_invocation_id
		`)
		.all(flowRunId) as Array<{
		operation_status: string;
		outcome: string | null;
	}>;
}

function countingToolHandler(): { handler: ToolHandler; calls: number } {
	const subject = {
		calls: 0,
		handler: {
			spec: {
				tool_id: "tool:test.flow_start_fence",
				display_name: "Flow start fence tool",
				description: "Counts exact ToolNode execution starts.",
				input_schema: { type: "object", additionalProperties: true },
				kind: "builtin" as const,
			},
			execute() {
				subject.calls += 1;
				return { ok: true, summary: "resumed exactly once" };
			},
		} satisfies ToolHandler,
	};
	return subject;
}

async function waitUntil(predicate: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!(await predicate())) {
		if (Date.now() >= deadline) {
			throw new Error("Timed out waiting for Flow execution-start boundary.");
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

async function controlExecution(scope: "flow" | "session", db: SessionDbHandle, services: ReturnType<typeof createCurrentTestFlowServices>, action: "pause" | "continue", input: { flowRunId: string; clientCommandId: string; requestedBy: { actorId: string } }) {
  if (scope === "flow") return action === "pause" ? services.executionControlService.pauseFlowRun(input) : services.executionControlService.resumeFlowRun(input);
  const result = submitCommand(db, { client_command_id: input.clientCommandId, command_type: `session.${action}`, expected_control_sequence: readSessionExecutionStateSync(db).control_sequence });
  expect(result.kind).toBe("accepted");
}
