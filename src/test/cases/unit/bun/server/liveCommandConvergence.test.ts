import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	type AppServerContext,
	cancelFlowRunCommand,
	createAppServerContextWithoutCaptain,
	createInMemoryServerPushBus,
	pauseFlowRunCommand,
	resumeFlowRunCommand,
	runGraphVersionCommand,
} from "../../../../../server";
import { publishFlowRunTargetUpdated } from "../../../../../server/live/publish";
import type { ServerPush } from "../../../../../core";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { readLatestFlowRunEventSeq } from "../../../../../storage";
import {
	drainAppServerRuntime,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";
import {
	readFreshFlow,
	readModelCalls,
	readNodeRunRows,
	readFreshTurns,
} from "../../../../support/harnesses/flowReaders";

describe("server LIVE command convergence", () => {
	it("keeps a committed Flow control transition authoritative when delivery throws and later stored publication converges", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(db, "graph_version_live_publish_failure");
		const clock = createDeterministicClock({
			now: "2026-07-05T07:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("live-publish-failure"),
			now: () => clock.tick(),
			modelCompletion: () => "unused",
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_live_publish_failure",
			clientCommandId: "client_command_live_publish_failure_start",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_live_publish_failure",
				turnId: "turn_live_publish_failure_start",
			},
		});
		if (started.status !== "accepted") {
			throw new Error("Expected the publication-failure fixture to start.");
		}

		const healthyBus = createInMemoryServerPushBus();
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			executionControlService: services.executionControlService,
			serverPushBus: {
				publish() {
					throw new Error("PRIVATE_LIVE_DELIVERY_FAILURE");
				},
				subscribe: healthyBus.subscribe.bind(healthyBus),
				closeSession: healthyBus.closeSession.bind(healthyBus),
				getSubscriberCount: healthyBus.getSubscriberCount.bind(healthyBus),
			},
		} as AppServerContext;

		await expect(
			pauseFlowRunCommand(context, {
				flowRunId: started.flowRunId,
				clientCommandId: "client_command_live_publish_failure_pause",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ status: "completed" });
		expect(readFreshFlow(db, started.flowRunId)).toMatchObject({
			status: "paused",
		});

		const subscription = healthyBus.subscribe({
			sessionId: "session_app_server",
		});
		const latestEventSeq = readLatestFlowRunEventSeq(db, started.flowRunId);
		if (latestEventSeq === undefined) {
			throw new Error("Expected the paused Flow to own a latest Event.");
		}
		const later = publishFlowRunTargetUpdated(
			{ ...context, serverPushBus: healthyBus },
			{
				flowRunId: started.flowRunId,
				latestEventSeq,
				serverMessageId: "server_push_live_publish_failure_recovered",
			},
		);
		expect(later).toMatchObject({
			kind: "target_updated",
			server_message_id: "server_push_live_publish_failure_recovered",
			read_model_hints: expect.arrayContaining([
				{ kind: "session_page", session_id: "session_app_server" },
				{ kind: "element_tree", session_id: "session_app_server" },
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
		});
		expect(subscription.pendingCount).toBe(1);
		subscription.close();
	});

	it("keeps an idempotent Flow control replay silent for pending and resuming subscribers", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(db, "graph_version_live_noop_control");
		const clock = createDeterministicClock({
			now: "2026-07-05T08:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("live-noop-control"),
			now: () => clock.tick(),
			modelCompletion: () => "unused",
		});
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_live_noop_control",
			clientCommandId: "client_command_live_noop_start",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_live_noop",
				turnId: "turn_live_noop_start",
			},
		});
		if (started.status !== "accepted") {
			throw new Error("Expected the no-op control fixture to start.");
		}

		const serverPushBus = createInMemoryServerPushBus();
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			executionControlService: services.executionControlService,
			serverPushBus,
		} as AppServerContext;

		await expect(
			pauseFlowRunCommand(context, {
				flowRunId: started.flowRunId,
				clientCommandId: "client_command_live_noop_pause",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ status: "completed" });
		const includeFlowRunUpdate = (push: ServerPush) =>
			push.kind === "target_updated" &&
			push.affected_targets.some(
				(target) =>
					target.kind === "flow_run" &&
					target.flow_run_id === started.flowRunId,
			);
		const subscription = serverPushBus.subscribe({
			sessionId: "session_app_server",
			include: includeFlowRunUpdate,
		});
		await expect(
			resumeFlowRunCommand(context, {
				flowRunId: started.flowRunId,
				clientCommandId: "client_command_live_noop_resume",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ status: "completed" });
		const first = await subscription.next();
		expect(first).toMatchObject({
			done: false,
			value: {
				kind: "target_updated",
			},
		});
		if (first.done) throw new Error("Expected the committed resume update.");

		let pendingDelivered = false;
		const pending = subscription.next().then((result) => {
			pendingDelivered = !result.done;
			return result;
		});
		await expect(
			resumeFlowRunCommand(context, {
				flowRunId: started.flowRunId,
				clientCommandId: "client_command_live_noop_resume",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ status: "already_applied" });
		await Promise.resolve();

		expect(pendingDelivered).toBe(false);
		expect(subscription.pendingCount).toBe(0);
		const historyResume = serverPushBus.subscribe({
			sessionId: "session_app_server",
			afterServerMessageId: first.value.server_message_id,
			include: includeFlowRunUpdate,
		});
		expect(historyResume.pendingCount).toBe(0);

		historyResume.close();
		subscription.close();
		await expect(pending).resolves.toEqual({ done: true, value: undefined });
	});

	it("publishes a normalized Flow stop from committed storage when caller metadata is stale", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_live_flow_stop",
			createGraphFixtureBuilder()
				.start("start")
				.inputNode("input", { prompt: "Choose the deployment target." })
				.aiNode("interactive", {
					initial_prompt: "Review the selected deployment target.",
					context_mode: "fresh",
				})
				.end("end")
				.edge("start_input", "start", "input")
				.edge("input_interactive", "input", "interactive")
				.edge("interactive_end", "interactive", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-07-05T09:00:01.000Z",
			step_ms: 1,
		});
		const serverPushBus = createInMemoryServerPushBus();
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("live-flow-stop"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "live_flow_stop_wait",
						match: {
							contains_text: "Review the selected deployment target.",
						},
						events: [
							{
								kind: "text_delta",
								text: "The target is ready for an explicit stop decision.",
							},
						],
					},
				],
			}),
			serverPushBus,
		});
		const started = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_live_flow_stop"),
			graphVersionId: "graph_version_live_flow_stop",
			clientCommandId: "client_command_live_flow_stop_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_live_flow_stop",
				turnId: "turn_live_flow_stop_captain",
			},
		});
		if (
			started.status !== "accepted" ||
			started.target_ref?.kind !== "flow_run"
		) {
			throw new Error("Expected the Flow stop fixture to start.");
		}
		const flowRunId = started.target_ref.flow_run_id;
		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"waiting_input",
		);
		const inputRequest = db.sqlite
			.prepare("SELECT input_request_id, status FROM input_requests")
			.get() as
			| { input_request_id: string; status: "pending" | "answered" | "cancelled" }
			| undefined;
		if (!inputRequest || !context.executionControlService) {
			throw new Error("Expected the durable InputRequest and Flow controls.");
		}
		await expect(
			context.executionControlService.answerInputRequest({
				inputRequestId: inputRequest.input_request_id,
				answer: "staging",
				clientCommandId: "client_command_live_flow_stop_answer",
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ status: "completed" });
		if (!context.flowRuntimeService) {
			throw new Error("Expected the normalized Flow runtime service.");
		}
		await expect(
			context.flowRuntimeService.kick({
				flowRunId: flowRunId,
				reason: "test_drain",
			}),
			// The interactive AINode ended its reply in plain text and waits for the user.
		).resolves.toMatchObject({ result: { kind: "blocked", reason: "waiting_input" } });
		const interactiveNode = readNodeRunRows(db, flowRunId).find(
			(row) => row.graph_node_id === "interactive",
		);
		const interactiveTurn = readFreshTurns(db, flowRunId).find(
			(row) => row.node_run_id === interactiveNode?.node_run_id,
		);
		const modelCall = readModelCalls(db, flowRunId).find(
			(row) => row.node_run_id === interactiveNode?.node_run_id,
		);
		if (!interactiveNode || !interactiveTurn || !modelCall) {
			throw new Error("Expected the interactive AINode durable owners.");
		}
		expect(interactiveNode.status).toBe("running");
		expect(interactiveTurn.status).toBe("completed");
		expect(modelCall).toMatchObject({
			operation_status: "finished",
			outcome: "success",
		});

		const executionControlService = context.executionControlService;
		const cancelFlowRun =
			executionControlService.cancelFlowRun.bind(executionControlService);
		context.executionControlService = {
			...executionControlService,
			async cancelFlowRun(input) {
				const result = await cancelFlowRun(input);
				return { ...result, latestEventSeq: 1 };
			},
		};
		const beforeStopEventSeq = readLatestFlowRunEventSeq(db, flowRunId);
		const subscription = serverPushBus.subscribe({
			sessionId: "session_app_server",
		});
		const response = await cancelFlowRunCommand(context, {
			flowRunId: flowRunId,
			clientCommandId: "client_command_live_flow_stop",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_live_flow_stop",
				turnId: "turn_live_flow_stop_request",
			},
		});
		expect(response).toMatchObject({
			status: "completed",
			command_type: "flow_run.cancel",
		});
		if (response.status !== "completed") {
			throw new Error("Expected the normalized Flow stop to complete.");
		}
		const next = await subscription.next();
		if (next.done || next.value.kind !== "target_updated") {
			throw new Error("Expected the normalized Flow stop target update.");
		}
		const targetUpdated = next.value;
		const committedEventSeq = readLatestFlowRunEventSeq(db, flowRunId);
		expect(committedEventSeq).toEqual(expect.any(Number));
		expect(committedEventSeq).toBeGreaterThan(beforeStopEventSeq ?? 0);
		expect(readFreshFlow(db, flowRunId)).toMatchObject({ status: "cancelled" });
		expect(
			db.sqlite
				.prepare("SELECT status FROM input_requests WHERE input_request_id=?")
				.get(inputRequest.input_request_id),
		).toEqual({ status: "answered" });
		expect(
			readNodeRunRows(db, flowRunId).find(
				(row) => row.node_run_id === interactiveNode.node_run_id,
			),
		).toMatchObject({ status: "cancelled" });
		expect(
			readFreshTurns(db, flowRunId).find(
				(row) => row.turn_id === interactiveTurn.turn_id,
			),
		).toMatchObject({ status: "completed" });
		expect(readModelCalls(db, flowRunId)).toMatchObject([
			{
				model_call_id: modelCall.model_call_id,
				operation_status: "finished",
				outcome: "success",
			},
		]);
		expect(targetUpdated).toMatchObject({
			server_message_id: `server_push_${response.command_id}`,
			latest_event_seq: committedEventSeq,
			affected_targets: expect.arrayContaining([
				{
					kind: "flow_run",
					session_id: "session_app_server",
					flow_run_id: flowRunId,
				},
			]),
			read_model_hints: expect.arrayContaining([
				{ kind: "session_page", session_id: "session_app_server" },
				{ kind: "element_tree", session_id: "session_app_server" },
				{
					kind: "flow_run_page",
					session_id: "session_app_server",
					flow_run_id: flowRunId,
				},
				{
					kind: "flow_run_timeline",
					session_id: "session_app_server",
					flow_run_id: flowRunId,
				},
			]),
		});
		expect(targetUpdated.latest_event_seq).not.toBe(1);
		subscription.close();
	});
});
