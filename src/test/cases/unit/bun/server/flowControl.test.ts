import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	cancelFlowRunCommand,
	createInMemoryServerPushBus,
	pauseFlowRunCommand,
	postFlowRunCancelRoute,
	postFlowRunPauseRoute,
	postFlowRunResumeRoute,
	postInputRequestAnswerRoute,
	postRecoveryCancelRoute,
	postRecoveryRestartRoute,
	resumeFlowRunCommand,
	runGraphVersionCommand,
} from "../../../../../server";
import type { SessionDbHandle } from "../../../../../storage";
import {
	buildInputDraftGraph,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server command boundary: Flow controls", () => {
	it("returns the committed resume result when the post-commit runtime kick throws", async () => {
		const db = await openTempSessionDb();
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			flowRuntimeService: {
				async kick() {
					throw new Error("scheduler failed after durable resume");
				},
			},
			executionControlService: {
			restartFlowRun: async () => { throw new Error("unexpected Restart"); },
			interruptConversation: async () => { throw new Error("unexpected conversation interrupt"); },
				async resumeFlowRun() {
					return {
						commandId: "command_resume_kick_error",
						commandType: "flow_run.resume" as const,
						flowRunId: "flow_run_resume_kick_error",
						status: "completed" as const,
						targetStatus: "running" as const,
						latestEventSeq: 20,
					};
				},
			},
		} as unknown as AppServerContext;

		await expect(
			resumeFlowRunCommand(context, {
				flowRunId: "flow_run_resume_kick_error",
				clientCommandId: "client_resume_kick_error",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "flow_run.resume",
			result_ref: {
				kind: "flow_run",
				flow_run_id: "flow_run_resume_kick_error",
			},
		});
	});

	it("publishes target_updated for completed Flow control commands", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_flow_control_push";
		await persistGraphVersion(db, graphVersionId);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:03:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-flow-control-push"),
			now: () => clock.tick(),
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "client_flow_control_push_start",
			requestedBy: { actorId: "actor_captain" },
		});
		if (started.status !== "accepted") {
			throw new Error(
				"Expected the Flow control publication fixture to start.",
			);
		}
		const serverPushBus = createInMemoryServerPushBus();
		const subscription = serverPushBus.subscribe({
			sessionId: "session_app_server",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			serverPushBus,
			flowRunService: services.flowRunService,
			executionControlService: services.executionControlService,
		};

		const result = await pauseFlowRunCommand(context, {
			flowRunId: started.flowRunId,
			clientCommandId: "client_flow_pause",
			requestedBy: { actorId: "actor_captain" },
		});
		expect(result).toMatchObject({ status: "completed" });
		if (result.status !== "completed") {
			throw new Error("Expected the FlowRun pause to complete.");
		}
		const latestCommitted = db.sqlite
			.prepare(
				"SELECT MAX(event_seq) AS latest_event_seq FROM events WHERE subject_kind='flow_run' AND subject_id=?",
			)
			.get(started.flowRunId) as { latest_event_seq: number };

		await expect(subscription.next()).resolves.toMatchObject({
			done: false,
			value: {
				kind: "target_updated",
				session_id: "session_app_server",
				server_message_id: `server_push_${result.command_id}`,
				latest_event_seq: Number(latestCommitted.latest_event_seq),
				affected_targets: expect.arrayContaining([
					{
						kind: "flow_run",
						session_id: "session_app_server",
						flow_run_id: started.flowRunId,
					},
				]),
				read_model_hints: expect.arrayContaining([
					{
						kind: "flow_run_page",
						session_id: "session_app_server",
						flow_run_id: started.flowRunId,
					},
					{
						kind: "flow_run_timeline",
						session_id: "session_app_server",
						flow_run_id: started.flowRunId,
					},
				]),
			},
		});
		subscription.close();
	});

	it("maps FlowRun control route envelopes to CommandResultDTO responses", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(db, "graph_version_app_server_control_routes");
		const clock = createDeterministicClock({
			now: "2026-05-16T00:03:30.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-control-route-flow"),
			now: () => clock.tick(),
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};
		const runResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_control_routes"),
			graphVersionId: "graph_version_app_server_control_routes",
			clientCommandId: "client_command_control_route_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_control_route",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			runResult.status === "accepted" &&
			runResult.target_ref?.kind === "flow_run"
				? runResult.target_ref.flow_run_id
				: "";

		const requestedBy = {
			actor_id: "actor_captain",
			conversation_id: "conversation_control_route",
		};
		await expect(
			postFlowRunPauseRoute(
				context,
				{ sessionId: "session_app_server", flowRunId: flowRunId },
				{
					client_command_id: "client_command_control_route_pause",
					payload: { requested_by: { ...requestedBy, turn_id: "turn_2" } },
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "flow_run.pause",
				result_ref: { kind: "flow_run", flow_run_id: flowRunId },
			},
		});
		await expect(
			postFlowRunResumeRoute(
				context,
				{ sessionId: "session_app_server", flowRunId: flowRunId },
				{
					client_command_id: "client_command_control_route_resume",
					payload: { requested_by: { ...requestedBy, turn_id: "turn_3" } },
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "flow_run.resume",
			},
		});
		await expect(
			postFlowRunCancelRoute(
				context,
				{ sessionId: "session_app_server", flowRunId: flowRunId },
				{
					client_command_id: "client_command_control_route_cancel",
					payload: { requested_by: { ...requestedBy, turn_id: "turn_4" } },
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "flow_run.cancel",
			},
		});
		expect(readCurrentFlow(db, flowRunId)).toMatchObject({
			status: "cancelled",
			terminal_at: expect.any(String),
		});
	});

	it("guards control/input/recovery route sessions and validates envelopes before service calls", async () => {
		const db = await openTempSessionDb();
		let calls = 0;
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("run service should not be called");
				},
			},
			executionControlService: {
				async restartFlowRun() { throw new Error("unexpected restart"); },
				async interruptConversation() { throw new Error("unexpected interrupt"); },
				async pauseFlowRun() {
					calls += 1;
					throw new Error("pause should not be called");
				},
				async resumeFlowRun() {
					calls += 1;
					throw new Error("resume should not be called");
				},
				async cancelFlowRun() {
					calls += 1;
					throw new Error("cancel should not be called");
				},
				async answerInputRequest() {
					calls += 1;
					throw new Error("answer should not be called");
				},
				async recoveryRestart() {
					calls += 1;
					throw new Error("recovery restart should not be called");
				},
				async recoveryCancel() {
					calls += 1;
					throw new Error("recovery cancel should not be called");
				},
			},
		};

		await expect(
			postFlowRunPauseRoute(
				context,
				{ sessionId: "session_other", flowRunId: "flow_run_route" },
				{
					client_command_id: "client_command_pause_wrong_session",
					payload: { requested_by: { actor_id: "actor_captain" } },
				},
			),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				flow_run_id: "flow_run_route",
			},
		});
		await expect(
			postFlowRunResumeRoute(
				context,
				{ sessionId: "session_app_server", flowRunId: "flow_run_route" },
				{ payload: { requested_by: { actor_id: "actor_captain" } } },
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: { status: "invalid_request", code: "invalid_client_command_id" },
		});
		await expect(
			postInputRequestAnswerRoute(
				context,
				{
					sessionId: "session_app_server",
					inputRequestId: "input_request_route",
				},
				{
					client_command_id: "client_command_answer_invalid",
					payload: { requested_by: { actor_id: "actor_captain" } },
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: { status: "invalid_request", code: "invalid_answer_payload" },
		});
		await expect(
			postRecoveryRestartRoute(
				context,
				{ sessionId: "session_other" },
				{
					client_command_id: "client_command_recovery_wrong_session",
					payload: {
						flow_run_id: "flow_run_route",
						recovery_id: "recovery_route",
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
			},
		});
		await expect(
			postRecoveryCancelRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_recovery_invalid",
					payload: {
						recovery_id: "recovery_route",
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: { status: "invalid_request", code: "invalid_flow_run_id" },
		});
		expect(calls).toBe(0);
	});

	it("returns CommandResultDTO for pause, resume, and cancel controls", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(db, "graph_version_app_server_controls");
		const clock = createDeterministicClock({
			now: "2026-05-16T00:04:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-control-flow"),
			now: () => clock.tick(),
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};
		const runResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_controls"),
			graphVersionId: "graph_version_app_server_controls",
			clientCommandId: "client_command_app_server_control_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_2",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			runResult.status === "accepted" &&
			runResult.target_ref?.kind === "flow_run"
				? runResult.target_ref.flow_run_id
				: "";

		expect(
			await pauseFlowRunCommand(context, {
				flowRunId: flowRunId,
				clientCommandId: "client_command_app_server_pause",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_2",
					turnId: "turn_2",
				},
			}),
		).toMatchObject({
			status: "completed",
			command_type: "flow_run.pause",
			result_ref: {
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: flowRunId,
			},
		});
		expect(
			await pauseFlowRunCommand(context, {
				flowRunId: flowRunId,
				clientCommandId: "client_command_app_server_pause",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_2",
					turnId: "turn_3",
				},
			}),
		).toMatchObject({
			status: "already_applied",
			current_ref: {
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: flowRunId,
			},
		});
		expect(
			await resumeFlowRunCommand(context, {
				flowRunId: flowRunId,
				clientCommandId: "client_command_app_server_resume",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_2",
					turnId: "turn_4",
				},
			}),
		).toMatchObject({
			status: "completed",
			command_type: "flow_run.resume",
		});
		expect(
			await cancelFlowRunCommand(context, {
				flowRunId: flowRunId,
				clientCommandId: "client_command_app_server_cancel",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_2",
					turnId: "turn_5",
				},
			}),
		).toMatchObject({
			status: "completed",
			command_type: "flow_run.cancel",
		});
		expect(readCurrentFlow(db, flowRunId)).toMatchObject({
			status: "cancelled",
			terminal_at: expect.any(String),
		});
	});

	it("returns CommandResultDTO for recovery cancel controls", async () => {
		const db = await openTempSessionDb();
		const flowRunId = "flow_run_app_server_recovery";
		const recoveryCalls: string[] = [];
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
			executionControlService: {
				async recoveryCancel() {
					recoveryCalls.push("cancel");
					return {
						commandId: "command_app_server_recovery_cancel",
						commandType: "recovery.cancel" as const,
						flowRunId: flowRunId,
						status: "completed" as const,
						targetStatus: "cancelled" as const,
					};
				},
			},
		} as unknown as AppServerContext;

		expect(
			await postRecoveryCancelRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_app_server_recovery_cancel",
					payload: {
						flow_run_id: flowRunId,
						recovery_id: "recovery_app_2",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_3",
							turn_id: "turn_3",
						},
					},
				},
			),
		).toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "recovery.cancel",
				result_ref: {
					kind: "flow_run",
					session_id: "session_app_server",
					flow_run_id: flowRunId,
				},
			},
		});
		expect(recoveryCalls).toEqual(["cancel"]);
	});

	it("returns CommandResultDTO for explicit input answers and exposes pending input on the FlowRun page", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_input",
			buildInputDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:08:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-input-flow"),
			now: () => clock.tick(),
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
			wakeFlowRuntime() {},
		};
		const runResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_input"),
			graphVersionId: "graph_version_app_server_input",
			clientCommandId: "client_command_app_server_input_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_4",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			runResult.status === "accepted" &&
			runResult.target_ref?.kind === "flow_run"
				? runResult.target_ref.flow_run_id
				: "";

		const running = services.flowRuntimeService.kick({ flowRunId: flowRunId });
		await waitForFlowStatus(db, flowRunId, "waiting_input");
		await expect(running).resolves.toMatchObject({
			result: { kind: "blocked", reason: "waiting_input" },
		});
		const pendingInput = db.sqlite
			.prepare(`
				SELECT request.input_request_id, request.status, tool.direct_input_json
				FROM input_requests AS request
				JOIN tool_invocations AS tool
				  ON tool.tool_invocation_id=request.input_request_id
				JOIN node_runs AS node ON node.node_run_id=tool.direct_node_run_id
				WHERE node.flow_run_id=?
			`)
			.get(flowRunId) as {
			input_request_id: string;
			status: string;
			direct_input_json: string;
		};
		const inputRequestId = pendingInput.input_request_id;
		const answer = {
			deployment: { target: "staging", sequence: 1 },
			approved: true,
		};
		expect(pendingInput.status).toBe("pending");
		expect(JSON.parse(pendingInput.direct_input_json)).toMatchObject({
			prompt: "Provide the deployment target.",
		});

		expect(
			await postInputRequestAnswerRoute(
				context,
				{
					sessionId: "session_app_server",
					inputRequestId,
				},
				{
					client_command_id: "client_command_app_server_input_answer",
					payload: {
						answer,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_4",
							turn_id: "turn_2",
						},
					},
				},
			),
		).toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_type: "input_request.answer",
				result_ref: {
					kind: "input_request",
					session_id: "session_app_server",
					input_request_id: inputRequestId,
				},
			},
		});
		expect(
			await postInputRequestAnswerRoute(
				context,
				{
					sessionId: "session_app_server",
					inputRequestId,
				},
				{
					client_command_id: "client_command_app_server_input_answer",
					payload: {
						answer,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_4",
							turn_id: "turn_3",
						},
					},
				},
			),
		).toMatchObject({
			http_status: 200,
			body: {
				status: "already_applied",
				current_ref: {
					kind: "input_request",
					session_id: "session_app_server",
					input_request_id: inputRequestId,
				},
			},
		});

		await expect(
			services.flowRuntimeService.kick({ flowRunId: flowRunId }),
		).resolves.toMatchObject({
			result: { kind: "terminal", status: "succeeded" },
		});
		expect(readCurrentFlow(db, flowRunId)).toMatchObject({
			status: "succeeded",
			terminal_at: expect.any(String),
		});
		const storedAnswer = db.sqlite
				.prepare(`
					SELECT request.status, tool.result_json
					FROM input_requests AS request
					JOIN tool_invocations AS tool
					  ON tool.tool_invocation_id=request.input_request_id
					WHERE request.input_request_id=?
				`)
				.get(inputRequestId) as { status: string; result_json: string };
		expect({
			status: storedAnswer.status,
			result: JSON.parse(storedAnswer.result_json),
		}).toEqual({
			status: "answered",
			result: answer,
		});
		const outputAnswers = db.sqlite
				.prepare(`
					SELECT result.value_kind, result.json_body
					FROM output_node_emissions AS output
					JOIN node_results AS result
					  ON result.node_result_id=output.source_node_result_id
					JOIN node_runs AS node
					  ON node.node_run_id=output.output_node_run_id
					WHERE node.flow_run_id=?
				`)
				.all(flowRunId) as Array<{ value_kind: string; json_body: string }>;
		expect(
			outputAnswers.map((row) => ({
				value_kind: row.value_kind,
				value: JSON.parse(row.json_body),
			})),
		).toEqual([
			{
				value_kind: "json",
				value: answer,
			},
		]);
	});
});

function readCurrentFlow(
	db: SessionDbHandle,
	flowRunId: string,
): { status: string; terminal_at: string | null } | undefined {
	return db.sqlite
		.prepare("SELECT status, terminal_at FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as
		| { status: string; terminal_at: string | null }
		| undefined;
}

async function waitForFlowStatus(
	db: SessionDbHandle,
	flowRunId: string,
	status: string,
): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		if (readCurrentFlow(db, flowRunId)?.status === status) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Flow ${flowRunId} did not reach ${status}.`);
}
