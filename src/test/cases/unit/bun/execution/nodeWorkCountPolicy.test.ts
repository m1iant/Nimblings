import { describe, expect, it } from "vitest";
import { getFlowRunPageRoute } from "../../../../../server/flowRuns/graphAndRunPages";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	createCurrentTestFlowServices,
	createEchoToolHandler,
	persistCompiledGraph,
	buildInputDraftGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	readFreshFlow,
	readNodeRunRows,
	readModelCalls,
} from "../../../../support/harnesses/flowReaders";
import {
	readNodeWorkCountSync,
	readFlowRunWorkProtectionSync,
	readNodeManualRetryEventSync,
} from "../../../../../storage/flowRuns/nodeWorkCountPolicy";
import {
	submitCommand,
} from "../../../../../storage";
import { testTime } from "../../../../support/common/testTime";

describe("durable Node work counts", () => {
	it("admits 500 actual Decision executions, parks before 501, and retains the cap on reopen", async () => {
		let db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"node_500",
			createGraphFixtureBuilder()
				.start("start")
				.decisionNode("again", {
					label: "Repeat decision",
					code: "return 'again';",
				})
				.toolNode("bounce", {
					tool_name: "tool:test.echo",
					input: { text: "again" },
				})
				.end("end")
				.edge("enter", "start", "again")
				.edge("repeat", "again", "bounce", { condition: {
					kind: "decision_case",
					value: "again",
				} })
				.edge("back", "bounce", "again")
				.edge("finish", "again", "end", { condition: { kind: "default" } })
				.build(),
		);
		const services = createCurrentTestFlowServices({
			db,
			extraHandlers: [createEchoToolHandler()],
		});
		const run = await start(services, "node_500");
		expect(
			(await services.flowRuntimeService.kick({ flowRunId: run.flowRunId }))
				.result,
		).toMatchObject({ kind: "blocked", reason: "paused" });
		expect(readNodeWorkCountSync(db, run.flowRunId, "again")).toMatchObject({
			execution_count: 500,
			consecutive_failures: 0,
		});
		expect(readNodeWorkCountSync(db, run.flowRunId).execution_count).toBe(1001);
		const runs = readNodeRunRows(db, run.flowRunId).filter(
			(node) => node.graph_node_id === "again",
		);
		expect(runs.filter((node) => node.status === "succeeded")).toHaveLength(
			500,
		);
		expect(runs.at(-1)).toMatchObject({
			attempt: 501,
			status: "ready",
			started_at: null,
			error_json: null,
		});
		expect(
			db.sqlite
				.prepare("SELECT COUNT(*) AS n FROM typescript_executions")
				.get(),
		).toEqual({ n: 500 });
		expect(
			(
				await services.executionControlService.resumeFlowRun({
					flowRunId: run.flowRunId,
					clientCommandId: "cannot_reset",
					requestedBy: { actorId: "actor_captain" },
				})
			).status,
		).toBe("failed");
		const page = await getFlowRunPageRoute(
			{
				db,
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
			} as AppServerContext,
			{ sessionId: db.session.session_id, flowRunId: run.flowRunId },
		);
		expect(page.body).toMatchObject({
			flow_status: "paused",
			work_protection: {
				reason: "node_execution_limit",
				count: 500,
				node_label: "Repeat decision",
				can_resume: false,
			},
			actions: [{ action_id: "flow_run.cancel" }],
		});
		await services.agentRuntime.stop();
		db = await reopenTempSessionDb(db);
		const reopened = createCurrentTestFlowServices({ db });
		expect(
			(await reopened.flowRuntimeService.kick({ flowRunId: run.flowRunId }))
				.result,
		).toMatchObject({ kind: "blocked", reason: "paused" });
		expect(
			readNodeWorkCountSync(db, run.flowRunId, "again").execution_count,
		).toBe(500);
		expect(
			(
				await reopened.executionControlService.cancelFlowRun({
					flowRunId: run.flowRunId,
					clientCommandId: "stop500",
					requestedBy: { actorId: "actor_captain" },
				})
			).status,
		).toBe("completed");
		const next = await start(reopened, "node_500", "next_run");
		expect(next.flowRunId).not.toBe(run.flowRunId);
		expect(
			readNodeWorkCountSync(db, next.flowRunId, "again").execution_count,
		).toBe(0);
		await reopened.agentRuntime.stop();
	}, testTime(360000));

	it.each(["output", "input"] as const)(
		"fails %s Guard repair after ten failures and preserves counts across Restart",
		async (kind) => {
			let db = await openTempSessionDb();
			const builder = createGraphFixtureBuilder()
				.start("start")
				.aiNode("writer", {
					context_mode: "fresh",
					initial_prompt: "Return the verdict",
					...(kind === "output" ? { output_guard: enumGuard("control") } : {}),
				})
				.end("end")
				.edge("start_writer", "start", "writer");
			if (kind === "input")
				builder
					.toolNode("consumer", {
						tool_name: "tool:test.echo",
						input: { text: "accepted" },
						input_guard: enumGuard("writer"),
					})
					.edge("writer_consumer", "writer", "consumer")
					.edge("consumer_end", "consumer", "end");
			else builder.edge("writer_end", "writer", "end");
			await persistCompiledGraph(db, "guard10", builder.build());
			let answer = "draft";
			let services = createCurrentTestFlowServices({
				db,
				extraHandlers: [createEchoToolHandler()],
				runtimeLimits: { maxRepairAttemptsPerNode: 100 },
				modelCompletion: () => answer,
			});
			const run = await start(services, "guard10");
			expect(
				(await services.flowRuntimeService.kick({ flowRunId: run.flowRunId }))
					.result,
			).toMatchObject({ kind: "terminal", status: "failed" });
			const target = kind === "input" ? "consumer" : "writer";
			expect(readNodeWorkCountSync(db, run.flowRunId, target)).toMatchObject({
				consecutive_failures: 10,
				execution_count: kind === "input" ? 0 : 10,
				});
			expect(readModelCalls(db, run.flowRunId)).toHaveLength(10);
			if (kind === "input")
				expect(
					readNodeWorkCountSync(db, run.flowRunId, "writer"),
				).toMatchObject({ consecutive_failures: 0, execution_count: 10 });
			await services.agentRuntime.stop();
			db = await reopenTempSessionDb(db);
			services = createCurrentTestFlowServices({
				db,
				extraHandlers: [createEchoToolHandler()],
				runtimeLimits: { maxRepairAttemptsPerNode: 100 },
				modelCompletion: () => answer,
			});
			answer = "ship";
			expect(await services.executionControlService.restartFlowRun({ flowRunId: run.flowRunId, clientCommandId: "restart_guard_count", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			const command = db.sqlite.prepare("SELECT applied_flow_run_id FROM commands WHERE client_command_id='restart_guard_count'").get() as { applied_flow_run_id: string };
			expect(command.applied_flow_run_id).not.toBe(run.flowRunId);
			expect((await services.flowRuntimeService.kick({ flowRunId: command.applied_flow_run_id })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
			expect(readModelCalls(db, run.flowRunId)).toHaveLength(10);
			expect(readNodeWorkCountSync(db, run.flowRunId, target).consecutive_failures).toBe(10);
			expect(readNodeWorkCountSync(db, command.applied_flow_run_id, target)).toMatchObject({ consecutive_failures: 0, execution_count: 1 });

			await services.agentRuntime.stop();
		},
	);

	it("honors an explicit Flow cap and continues the exact parked Node only after the cap increases", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"small_cap",
			createGraphFixtureBuilder()
				.start("start")
				.end("end")
				.edge("finish", "start", "end")
				.build(),
		);
		const limits = { maxNodeRunsPerFlowRun: 1 };
		const services = createCurrentTestFlowServices({
			db,
			runtimeLimits: limits,
		});
		const run = await start(services, "small_cap");
		await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
		const parked = readNodeRunRows(db, run.flowRunId).at(-1);
		if (!parked) throw new Error("Missing parked Node");
		expect(readFlowRunWorkProtectionSync(db, run.flowRunId, 1)).toMatchObject({
			reason: "flow_execution_limit",
			can_resume: false,
			count: 1,
		});
		expect(
			submitCommand(
				db,
				{
					command_type: "flow.continue",
					flow_run_id: run.flowRunId,
					client_command_id: "blocked",
				},
				{ maxNodeRunsPerFlowRun: 1 },
			).kind,
		).toBe("rejected");
		limits.maxNodeRunsPerFlowRun = 2;
		expect(
			(
				await services.executionControlService.resumeFlowRun({
					flowRunId: run.flowRunId,
					clientCommandId: "raised",
					requestedBy: { actorId: "actor_captain" },
				})
			).status,
		).toBe("completed");
		await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
		expect(readFreshFlow(db, run.flowRunId)?.status).toBe("succeeded");
		expect(readNodeRunRows(db, run.flowRunId).at(-1)?.node_run_id).toBe(
			parked.node_run_id,
		);
		expect(readNodeWorkCountSync(db, run.flowRunId).execution_count).toBe(2);
		await services.agentRuntime.stop();
	});

	it("counts an Input wait and same-Node resume once", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(db, "wait_once", buildInputDraftGraph());
		const services = createCurrentTestFlowServices({ db });
		const run = await start(services, "wait_once");
		await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
		expect(
			readNodeWorkCountSync(db, run.flowRunId, "input_requirements")
				.execution_count,
		).toBe(1);
		await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
		const request = db.sqlite
			.prepare("SELECT input_request_id FROM input_requests")
			.get() as { input_request_id: string };
		await services.executionControlService.answerInputRequest({
			inputRequestId: request.input_request_id,
			answer: "done",
			clientCommandId: "answer",
			requestedBy: { actorId: "actor_captain" },
		});
		await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
		expect(readFreshFlow(db, run.flowRunId)?.status).toBe("succeeded");
		expect(
			readNodeWorkCountSync(db, run.flowRunId, "input_requirements"),
		).toMatchObject({ execution_count: 1, consecutive_failures: 0 });
		await services.agentRuntime.stop();
	});
	it("parks a partially admitted AI frontier and resumes every lane exactly once after a cap increase", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"frontier_cap",
			createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("fork", { code: 'return JSON.stringify({left: "left", right: "right"});' })
				.aiNode("left", { context_mode: "fresh", initial_prompt: "left" })
				.aiNode("right", { context_mode: "fresh", initial_prompt: "right" })
				.typeScriptNode("join", { code: 'return "joined";' })
				.end("end")
				.edge("start_fork", "start", "fork")
				.edge("left_in", "fork", "left")
				.edge("right_in", "fork", "right")
				.edge("left_join", "left", "join", { input_name: "left" })
				.edge("right_join", "right", "join", { input_name: "right" })
				.edge("end", "join", "end")
				.build(),
			{},
		);
		const limits = { maxNodeRunsPerFlowRun: 3 };
		const services = createCurrentTestFlowServices({
			db,
			runtimeLimits: limits,
			modelCompletion: ({ graphNodeId }) => graphNodeId ?? "done",
			extraHandlers: [createEchoToolHandler()],
		});
		const run = await start(services, "frontier_cap");
		await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
		expect(readFreshFlow(db, run.flowRunId)?.status).toBe("paused");
		expect(readNodeWorkCountSync(db, run.flowRunId).execution_count).toBe(3);
		expect(readModelCalls(db, run.flowRunId)).toHaveLength(0);
		limits.maxNodeRunsPerFlowRun = 6;
		await services.executionControlService.resumeFlowRun({
			flowRunId: run.flowRunId,
			clientCommandId: "resume_frontier",
			requestedBy: { actorId: "actor_captain" },
		});
		await services.flowRuntimeService.kick({ flowRunId: run.flowRunId });
		expect(readFreshFlow(db, run.flowRunId)?.status).toBe("succeeded");
		expect(readModelCalls(db, run.flowRunId)).toHaveLength(2);
		expect(readNodeRunRows(db, run.flowRunId)).toHaveLength(6);
		for (const node of ["left", "right"])
			expect(
				readNodeWorkCountSync(db, run.flowRunId, node).execution_count,
			).toBe(1);
		await services.agentRuntime.stop();
	});
});

function start(
	services: ReturnType<typeof createCurrentTestFlowServices>,
	snapshot: string,
	command = "run",
) {
	return services.flowRunService.startGraphVersionRun({
		graphVersionId: snapshot,
		clientCommandId: command,
		requestedBy: { actorId: "actor_captain" },
	});
}
function enumGuard(source: "control" | "writer") {
	return {
		expression: {
			kind: "check" as const,
			checker: {
				kind: "enum" as const,
				input:
					source === "control"
						? { kind: "control_handoff" as const }
						: { kind: "data_input" as const, source_node_id: source },
				values: ["ship"],
			},
		},
	};
}
