

import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
} from "../../../../support";
import {
	type AppServerContext,
	createAppServerContextWithoutCaptain,
	postGraphVersionRunRoute,
	readFlowRunPage,
	runGraphVersionCommand,
} from "../../../../../server";
import type { KickFlowRunRuntimeInput } from "../../../../../execution";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	listNodeRunsSync,
	listFlowRuns,
	readFlowRun,
} from "../../../../../storage";
import {
	buildTeammateBoundDraftGraph,
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server command boundary: GraphVersion runs", () => {
	it("returns CommandResultDTO for GraphVersion run without inlining final FlowRun page state", async () => {
		const db = await openTempSessionDb("session_app_server");
		await persistGraphVersion(db, "graph_version_app_server");
		const clock = createDeterministicClock({
			now: "2026-05-16T00:02:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-flow"),
			now: () => clock.tick(),
			modelCompletion: () => "Linear fixture completed by fake AINode.",
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server"),
			graphVersionId: "graph_version_app_server",
			clientCommandId: "client_command_app_server",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_1",
				turnId: "turn_1",
			},
		});

		expect(commandResult).toMatchObject({
			status: "accepted",
			command_type: "graph.run",
			target_ref: { kind: "flow_run", session_id: "session_app_server" },
			read_model_hint: {
				kind: "flow_run_page",
				session_id: "session_app_server",
			},
		});
		expect(commandResult).not.toHaveProperty("flow_run");

		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";
		expect(await readFlowRun(db, flowRunId)).toMatchObject({
			status: "succeeded",
		});

		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		const page = await readFlowRunPage(context, flowRunId);
		expect(page).toMatchObject({
			status: "ok",
			kind: "flow_run",
			flow_status: "succeeded",
			node_results: [
				{
					result_preview: {
						text: "Linear fixture completed by fake AINode.",
						truncated: false,
					},
				},
			],
		});
		if (page?.status !== "ok") throw new Error("expected FlowRun page");
		expect(page.graph).toMatchObject({
			view: "flow_run",
			graph_version_id: "graph_version_app_server",
			flow_run_id: flowRunId,
			layout: {
				engine: "deterministic_layered",
				graph_hash: expect.any(String),
			},
			nodes: expect.arrayContaining([
				expect.objectContaining({
					graph_node_id: "ai_complete",
					runtime: expect.objectContaining({
						node_run_id: expect.any(String),
						status: "succeeded",
					}),
					scope_refs: expect.arrayContaining([
						{
							kind: "flow_run",
							session_id: "session_app_server",
							flow_run_id: flowRunId,
						},
					]),
				}),
			]),
		});
		expect(page.graph.focus_index?.node_ids_by_ref).toHaveProperty(
			JSON.stringify({
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: flowRunId,
			}),
		);
		expect(page.nodes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					graph_node_id: "ai_complete",
					status: "succeeded",
				}),
			]),
		);
	});

	it("kicks runtime once after a new GraphVersion run commits", async () => {
		const db = await openTempSessionDb("session_app_server");
		await persistGraphVersion(db, "graph_version_app_server_after_start");
		const clock = createDeterministicClock({
			now: "2026-05-16T00:02:30.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-flow-after-start"),
			now: () => clock.tick(),
			modelCompletion: () => "After-start fixture completion.",
		});
		const kickCalls: unknown[] = [];
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: {
				async kick(input: KickFlowRunRuntimeInput) {
					kickCalls.push(input);
					return services.flowRuntimeService.kick(input);
				},
			},
			executionControlService: services.executionControlService,
		};
		const runInput = {
			graphId: testGraphIdForVersion("graph_version_app_server_after_start"),
			graphVersionId: "graph_version_app_server_after_start",
			clientCommandId: "client_command_app_server_after_start",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_after_start",
				turnId: "turn_1",
			},
		};

		const commandResult = await runGraphVersionCommand(context, runInput);

		expect(commandResult).toMatchObject({
			status: "accepted",
			command_type: "graph.run",
			target_ref: { kind: "flow_run", session_id: "session_app_server" },
		});
		expect(commandResult).not.toHaveProperty("flow_run");
		expect(commandResult).not.toHaveProperty("node_results");
		expect(commandResult).not.toHaveProperty("timeline");
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";
		expect(kickCalls).toEqual([{ flowRunId: flowRunId, reason: "after_start" }]);
		expect(await readFlowRun(db, flowRunId)).toMatchObject({
			status: "succeeded",
		});
		expect(await listNodeRunsSync(db, flowRunId)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					graph_node_id: "start",
					status: "succeeded",
				}),
			]),
		);

		await expect(
			runGraphVersionCommand(context, runInput),
		).resolves.toMatchObject({
			status: "already_applied",
			current_ref: {
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: flowRunId,
			},
		});
		expect(kickCalls).toHaveLength(1);
	});

	it("keeps an accepted Run response when the first runtime boundary fails", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphVersionId = "graph_version_app_server_first_kick_error";
		await persistGraphVersion(db, graphVersionId);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-first-kick-error"),
			now: () => "2026-05-16T00:02:40.000Z",
			async beforeFlowExecutionStart() {
				throw new Error("injected first-kick execution failure");
			},
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};

		const response = await postGraphVersionRunRoute(
			context,
			{
				sessionId: "session_app_server",
				graphVersionId,
			},
			{
				client_command_id: "client_command_first_kick_error",
				payload: {
					graph_id: testGraphIdForVersion(graphVersionId),
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);

		expect(response).toMatchObject({
			http_status: 200,
			body: {
				status: "accepted",
				command_type: "graph.run",
				target_ref: { kind: "flow_run" },
			},
		});
		const flowRunId =
			response.body.status === "accepted" &&
			response.body.target_ref?.kind === "flow_run"
				? response.body.target_ref.flow_run_id
				: "";
		expect(await readFlowRun(db, flowRunId)).toMatchObject({
			status: "failed",
		});
	});

	it("maps one queued FlowRun behind the single active FlowRun", async () => {
		const db = await openTempSessionDb("session_app_server");
		const activeGraphVersionId = "graph_version_app_server_active_run";
		const blockedGraphVersionId = "graph_version_app_server_blocked_run";
		await persistGraphVersion(db, activeGraphVersionId);
		await persistGraphVersion(db, blockedGraphVersionId);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-active-run-admission"),
			modelCompletion: () => "unused",
		});
		const first = await services.flowRunService.startGraphVersionRun({
			graphVersionId: activeGraphVersionId,
			clientCommandId: "client_command_active_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			executionControlService: services.executionControlService,
		};

		const response = await postGraphVersionRunRoute(
			context,
			{
				sessionId: "session_app_server",
				graphVersionId: blockedGraphVersionId,
			},
			{
				client_command_id: "client_command_blocked_run",
				payload: {
					graph_id: testGraphIdForVersion(blockedGraphVersionId),
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);

		expect(response).toMatchObject({
			http_status: 200,
			body: {
				status: "accepted",
				command_type: "graph.run",
				target_ref: {
					kind: "graph_version",
					graph_version_id: blockedGraphVersionId,
				},
			},
		});
		expect(await listFlowRuns(db)).toHaveLength(1);
		expect(await readFlowRun(db, first.flowRunId)).toMatchObject({
			status: "queued",
		});
	});

	it("bounds terminal FlowRun node-result text previews on the read route", async () => {
		const db = await openTempSessionDb("session_app_server");
		await persistGraphVersion(db, "graph_version_app_server_report_preview");
		const clock = createDeterministicClock({
			now: "2026-05-16T00:02:30.000Z",
			step_ms: 1,
		});
		const longResult = "x".repeat(450);
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-flow-report-preview"),
			now: () => clock.tick(),
			modelCompletion: () => longResult,
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_report_preview"),
			graphVersionId: "graph_version_app_server_report_preview",
			clientCommandId: "client_command_app_server_report_preview",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_1",
				turnId: "turn_1",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		const page = await readFlowRunPage(context, flowRunId);
		expect(page).toMatchObject({
			status: "ok",
			node_results: [
					{
						result_preview: {
							text: "x".repeat(400),
							truncated: true,
							omitted_chars: 50,
							max_chars: 400,
						},
					},
				],
		});
	});

	it("maps GraphVersion run route envelopes without running the scheduler inline", async () => {
		const db = await openTempSessionDb("session_app_server");
		await persistGraphVersion(db, "graph_version_app_server_route");
		const clock = createDeterministicClock({
			now: "2026-05-16T00:03:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-flow-route"),
			now: () => clock.tick(),
			modelCompletion: () => "Route run should not drain inline.",
		});
		const context = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};

		const route = await postGraphVersionRunRoute(
			context,
			{
				sessionId: "session_app_server",
				graphVersionId: "graph_version_app_server_route",
			},
			{
				client_command_id: "client_command_app_server_route_run",
				payload: {
					graph_id: testGraphIdForVersion(
						"graph_version_app_server_route",
					),
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_route",
						turn_id: "turn_1",
					},
				},
			},
		);

		expect(route).toMatchObject({
			http_status: 200,
			body: {
				status: "accepted",
				command_type: "graph.run",
				target_ref: {
					kind: "flow_run",
					session_id: "session_app_server",
				},
				read_model_hint: {
					kind: "flow_run_page",
					session_id: "session_app_server",
				},
			},
		});
		expect(route.body).not.toHaveProperty("flow_run");
		expect(route.body).not.toHaveProperty("node_results");
		expect(route.body).not.toHaveProperty("timeline");

		const flowRunId =
			route.body.status === "accepted" &&
			route.body.target_ref?.kind === "flow_run"
				? route.body.target_ref.flow_run_id
				: "";
		expect(await readFlowRun(db, flowRunId)).toMatchObject({
			status: "succeeded",
		});
	});

	it("resolves the current Teammate by stable identity without revision admission", async () => {
		const db = await openTempSessionDb("session_app_server");
		const draft = buildTeammateBoundDraftGraph("developer");
		await persistGraphVersion(
			db,
			"graph_version_teammate_stale_route",
			draft,
			{
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return {
							ok: true,
							ref: {
								teammateId: ref.teammateId,
								definitionHash: "hash_developer_v1",
								displayName: "Developer",
							},
						};
					},
				},
			},
		);
		const fake = createInMemoryTeammateRegistry([
			{
				...fakeTeammateDefinition(db.session.project_root, {
					id: "developer",
					name: "Developer",
					description: "Use for implementation.",
					prompt: "New prompt.",
				}),
				definitionHash: "hash_developer_v2",
			},
		]);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:03:30.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			projectRoot: db.session.project_root,
			teammateRegistry: fake.registry,
			ids: createDeterministicIdSource("server-stale-teammate"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
		});

		const route = await postGraphVersionRunRoute(
			context,
			{
				sessionId: "session_app_server",
				graphVersionId: "graph_version_teammate_stale_route",
			},
			{
				client_command_id: "client_command_teammate_stale_route",
				payload: {
					graph_id: testGraphIdForVersion(
						"graph_version_teammate_stale_route",
					),
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_route",
						turn_id: "turn_1",
					},
				},
			},
		);

		expect(route).toMatchObject({
			http_status: 200,
			body: {
				status: "accepted",
				command_id: expect.any(String),
				command_type: "graph.run",
				target_ref: {
					kind: "flow_run",
					session_id: "session_app_server",
					flow_run_id: expect.any(String),
				},
				read_model_hint: {
					kind: "flow_run_page",
					session_id: "session_app_server",
					flow_run_id: expect.any(String),
				},
			},
		});
		expect(route.body).not.toHaveProperty("flow_run");
		expect(await listFlowRuns(db)).toHaveLength(1);
	});

	it("guards GraphVersion run route sessions and validates command envelopes before service calls", async () => {
		const db = await openTempSessionDb("session_app_server");
		let calls = 0;
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					calls += 1;
					return {
						commandId: "client_command_should_not_be_used",
						flowRunId: "flow_run_should_not_be_used",
						graphVersionId: "graph_version_should_not_be_used",
						status: "accepted",
					};
				},
			},
		};

		await expect(
			postGraphVersionRunRoute(
				context,
				{
					sessionId: "session_other",
					graphVersionId: "graph_version_app_server_route",
				},
				{
					client_command_id: "client_command_wrong_session",
					payload: { requested_by: { actor_id: "actor_captain" } },
				},
			),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				graph_version_id: "graph_version_app_server_route",
			},
		});
		await expect(
			postGraphVersionRunRoute(
				context,
				{
					sessionId: "session_app_server",
					graphVersionId: "graph_version_app_server_route",
				},
				{ payload: { requested_by: { actor_id: "actor_captain" } } },
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_client_command_id",
				session_id: "session_app_server",
				graph_version_id: "graph_version_app_server_route",
			},
		});
		await expect(
			postGraphVersionRunRoute(
				context,
				{
					sessionId: "session_app_server",
					graphVersionId: "graph_version_app_server_route",
				},
				{
					client_command_id: "client_command_invalid_requested_by",
					payload: { requested_by: { actor_id: "" } },
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_actor_id",
			},
		});
		expect(calls).toBe(0);
	});
});
