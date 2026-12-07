import { describe, expect, it } from "vitest";

import { buildLinearDraftGraph, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	createContentDeltaPush,
	createHeartbeatPush,
	createTargetUpdatedPush,
	createInMemoryServerPushBus,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { createFlowRunAINodeInteractionService } from "../../../../../server/conversations/aiNodeInteractions";
import {
	completeModelCall,
	createAINodeTurn,
	listConversationTurns,
	readCommandByClientIdSync,
	readTimelineEvents,
	startModelCall,
} from "../../../../../storage";
import {
	appendManagedAsyncShellProcessRow,
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";

describe("server Node HTTP server adapter", () => {
	it("serves read and mutation routes through a real local HTTP listener", async () => {
		const calls: Array<{ route: string; params: unknown; body?: unknown }> = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			readFacades: {
				getElementTreeRoute: (ignoredContext, params) => {
					calls.push({ route: "element_tree", params });
					return {
						http_status: 200,
						body: { status: "ok", route: "element_tree", params },
					};
				},
				getMcpRuntimeCatalogRoute: (ignoredContext, params) => {
					calls.push({ route: "mcp_runtime_catalog", params });
					return {
						http_status: 200,
						body: { status: "ok", route: "mcp_runtime_catalog", params },
					};
				},
				getGraphPreviewRoute: (ignoredContext, params) => {
					calls.push({ route: "graph_preview_page", params });
					return {
						http_status: 200,
						body: { status: "ok", route: "graph_preview_page", params },
					};
				},
				getShellLiveOutputSnapshotRoute: (ignoredContext, params) => {
					calls.push({ route: "shell_live_output_snapshot", params });
					return {
						http_status: 200,
						body: {
							status: "not_active",
							route: "shell_live_output_snapshot",
							params,
						},
					};
				},
			},
			mutationFacades: {
				captainGraph: {
					postCaptainUserMessageRoute: (ignoredContext, params, body) => {
						calls.push({ route: "captain_turn", params, body });
						return {
							http_status: 202,
							body: { status: "accepted", route: "captain_turn", params },
						};
					},
					postGraphPreviewConfirmRoute: (ignoredContext, params, body) => {
						calls.push({ route: "graph_preview_confirm", params, body });
						return {
							http_status: 200,
							body: {
								status: "completed",
								route: "graph_preview_confirm",
								params,
							},
						};
					},
				},
				mcpRuntime: {
					postMcpRuntimeRefreshRoute: (ignoredContext, params, body) => {
						calls.push({ route: "mcp_runtime_refresh", params, body });
						return {
							http_status: 200,
							body: { status: "ok", route: "mcp_runtime_refresh", params },
						};
					},
				},
			},
		});

		try {
			const read = await fetch(
				`${listener.url}/sessions/session_app_server/elements/tree`,
			);
			await expectJson(read, {
				statusCode: 200,
				body: {
					status: "ok",
					route: "element_tree",
					params: { sessionId: "session_app_server" },
				},
			});

			const mcpCatalog = await fetch(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			await expectJson(mcpCatalog, {
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_catalog",
					params: { sessionId: "session_app_server" },
				},
			});

			const graphPreview = await fetch(
				`${listener.url}/sessions/session_app_server/graph-previews/preview_http`,
			);
			await expectJson(graphPreview, {
				statusCode: 200,
				body: {
					status: "ok",
					route: "graph_preview_page",
					params: {
						sessionId: "session_app_server",
						graphPreviewId: "preview_http",
					},
				},
			});

			const shellOutput = await fetch(
				`${listener.url}/sessions/session_app_server/operations/operation_shell/shell-output`,
			);
			await expectJson(shellOutput, {
				statusCode: 200,
				body: {
					status: "not_active",
					route: "shell_live_output_snapshot",
					params: {
						sessionId: "session_app_server",
						operationId: "operation_shell",
					},
				},
			});

			const mutation = await fetch(
				`${listener.url}/sessions/session_app_server/captain-turns`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_http",
						payload: { message_text: "Create a graph." },
					}),
				},
			);
			await expectJson(mutation, {
				statusCode: 202,
				body: {
					status: "accepted",
					route: "captain_turn",
					params: { sessionId: "session_app_server" },
				},
			});

			const graphPreviewConfirm = await fetch(
				`${listener.url}/sessions/session_app_server/graph-previews/confirm`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_graph_preview_confirm",
						payload: { preview_id: "preview_http" },
					}),
				},
			);
			await expectJson(graphPreviewConfirm, {
				statusCode: 200,
				body: {
					status: "completed",
					route: "graph_preview_confirm",
					params: { sessionId: "session_app_server" },
				},
			});

			const mcpRefresh = await fetch(
				`${listener.url}/sessions/session_app_server/mcp-runtime/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http",
						payload: { server_id: "docs" },
					}),
				},
			);
			await expectJson(mcpRefresh, {
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_refresh",
					params: { sessionId: "session_app_server" },
				},
			});
		} finally {
			await listener.close();
		}

		expect(calls).toEqual([
			{
				route: "element_tree",
				params: { sessionId: "session_app_server" },
			},
			{
				route: "mcp_runtime_catalog",
				params: { sessionId: "session_app_server" },
			},
			{
				route: "graph_preview_page",
				params: {
					sessionId: "session_app_server",
					graphPreviewId: "preview_http",
				},
			},
			{
				route: "shell_live_output_snapshot",
				params: {
					sessionId: "session_app_server",
					operationId: "operation_shell",
				},
			},
			{
				route: "captain_turn",
				params: { sessionId: "session_app_server" },
				body: {
					client_command_id: "client_command_http",
					payload: { message_text: "Create a graph." },
				},
			},
			{
				route: "graph_preview_confirm",
				params: { sessionId: "session_app_server" },
				body: {
					client_command_id: "client_command_graph_preview_confirm",
					payload: { preview_id: "preview_http" },
				},
			},
			{
				route: "mcp_runtime_refresh",
				params: { sessionId: "session_app_server" },
				body: {
					client_command_id: "client_command_mcp_http",
					payload: { server_id: "docs" },
				},
			},
		]);
	});

	it("serves storage-backed read models through default read facades", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_read_model",
			flowRunId: "flow_run_http_read_model",
			nodeRunId: "node_run_http_read_model",
			graphNodeId: "ai_complete",
			draft: buildLinearDraftGraph(),
			createdAt: "2026-05-19T01:00:00.000Z",
		});
		createAINodeTurn(db, {
			node_run_id: "node_run_http_read_model",
			prompt: "Create the HTTP read-model fixture.",
			conversation_id: "conversation_http_read_model",
			input_item_id: "item_http_read_model_prompt",
			turn_id: "turn_http_read_model",
			created_at: "2026-05-19T01:00:00.100Z",
		});
		startModelCall(db, {
			model_call_id: "operation_http_read_model",
			turn_id: "turn_http_read_model",
			provider_id: "fake",
			model_id: "deterministic",
			created_at: "2026-05-19T01:00:01.000Z",
		});
		completeModelCall(db, {
			model_call_id: "operation_http_read_model",
			responses: [
				{
					item_id: "item_http_read_model_response",
					item_kind: "assistant_output",
					text_body: "HTTP read model completed.",
				},
			],
			terminal_at: "2026-05-19T01:00:02.000Z",
		});
		const listener = await listenAppServerNodeHttpServer(
			storageReadContext(db),
		);

		try {
			const flowRun = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_read_model`,
			);
			expect(flowRun.statusCode).toBe(200);
			expect(flowRun.body).toMatchObject({
				status: "ok",
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: "flow_run_http_read_model",
				graph_version_id: "graph_version_http_read_model",
				flow_status: "running",
			});

			const graphVersion = await fetchJson(
				`${listener.url}/sessions/session_app_server/graph-versions/graph_version_http_read_model`,
			);
			expect(graphVersion.statusCode).toBe(200);
				expect(graphVersion.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				graph_version_id: "graph_version_http_read_model",
				graph: {
					view: "graph_version",
					graph_version_id: "graph_version_http_read_model",
					nodes: expect.arrayContaining([
						expect.objectContaining({ graph_node_id: "ai_complete" }),
					]),
				},
			});

			const operation = await fetchJson(
				`${listener.url}/sessions/session_app_server/operations/operation_http_read_model`,
			);
			expect(operation.statusCode).toBe(200);
			expect(operation.body).toMatchObject({
				status: "ok",
				operation: { operation_id: "operation_http_read_model" },
				detail_kind: "model_debug",
				view: {
					kind: "model_debug",
					model_call_id: "operation_http_read_model",
					provider_id: "fake",
					model_id: "deterministic",
					outcome: "success",
				},
			});

			const conversation = await fetchJson(
				`${listener.url}/sessions/session_app_server/conversations/conversation_http_read_model`,
			);
			expect(conversation.statusCode).toBe(200);
				expect(conversation.body).toMatchObject({
				status: "ok",
				kind: "conversation",
				session_id: "session_app_server",
				conversation_id: "conversation_http_read_model",
				conversation: {
					owner: {
						kind: "default_ai_node",
						discriminator: "actor_default_ai_node",
					},
				},
				recent_turns: [
					expect.objectContaining({
						turn_id: "turn_http_read_model",
						node_run_id: "node_run_http_read_model",
						items: [
							expect.objectContaining({
								item_id: "item_http_read_model_response",
								item_kind: "assistant_output",
							}),
						],
					}),
				],
			});

			const turn = await fetchJson(
				`${listener.url}/sessions/session_app_server/conversations/conversation_http_read_model/turns/turn_http_read_model`,
			);
			expect(turn.statusCode).toBe(200);
			expect(turn.body).toMatchObject({
				status: "ok",
				kind: "conversation_turn",
				session_id: "session_app_server",
				conversation_id: "conversation_http_read_model",
				turn_id: "turn_http_read_model",
				turn: {
					node_run_id: "node_run_http_read_model",
					items: [
						expect.objectContaining({
							item_id: "item_http_read_model_response",
							item_kind: "assistant_output",
						}),
					],
				},
			});

			const sessionTimeline = await fetchJson(
				`${listener.url}/sessions/session_app_server/timeline?limit=100`,
			);
			expect(sessionTimeline.statusCode).toBe(200);
			expect(sessionTimeline.body).toMatchObject({
				status: "ok",
				target: { kind: "session", session_id: "session_app_server" },
				limit: 100,
				items: expect.arrayContaining([
					expect.objectContaining({
						event_type: "operation.starting",
						subject: {
							kind: "operation",
							operation_id: "operation_http_read_model",
						},
					}),
					expect.objectContaining({
						event_type: "operation.terminal",
						subject: {
							kind: "operation",
							operation_id: "operation_http_read_model",
						},
					}),
				]),
			});

			const flowTimeline = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_read_model/timeline?after_event_seq=0&limit=100`,
			);
			expect(flowTimeline.statusCode).toBe(200);
			expect(flowTimeline.body).toMatchObject({
				status: "ok",
				target: {
					kind: "flow_run",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_read_model",
				},
				items: expect.arrayContaining([
					expect.objectContaining({
						event_type: "flow_run.created",
					}),
					expect.objectContaining({
						event_type: "node_run.running",
					}),
					expect.objectContaining({
						event_type: "turn.running",
					}),
				]),
			});
			expect(JSON.stringify(flowRun.body)).not.toContain("payload_json");
			expect(JSON.stringify(graphVersion.body)).not.toContain("payload_json");
			expect(JSON.stringify(operation.body)).not.toContain("request_json");
			expect(JSON.stringify([conversation.body, turn.body])).not.toContain(
				"request_ref",
			);
			expect(JSON.stringify(sessionTimeline.body)).not.toContain(
				"payload_json",
			);
		} finally {
			await listener.close();
		}
	});

	it("answers the retired AINode Stop route with 404 and mutates no execution facts", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_ai_node_stop",
			flowRunId: "flow_run_http_ai_node_stop",
			nodeRunId: "node_run_http_ai_node_stop",
			graphNodeId: "ai_complete",
			draft: buildLinearDraftGraph(),
			createdAt: "2026-05-19T02:00:00.000Z",
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("http-ai-node-stop"),
			modelCompletion: () => "Unused by the retired Stop boundary.",
		});
		const before = await readTimelineEvents(db, { limit: 100 });
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		} as AppServerContext;
		context.aiNodeInteractionService =
			createFlowRunAINodeInteractionService(context);
		const listener = await listenAppServerNodeHttpServer(context);
		const stopUrl = `${listener.url}/sessions/session_app_server/ai-nodes/node_run_http_ai_node_stop/stop`;
		const commandBody = {
			client_command_id: "client_http_ai_node_stop",
			payload: {
				reason: "Stop from the concrete HTTP boundary.",
				requested_by: { actor_id: "actor_captain" },
			},
		};
		try {
			const first = await postJson(stopUrl, commandBody);
			expect(first).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", code: "route_not_found" },
			});
			const wrongSession = await postJson(
				`${listener.url}/sessions/other_session/ai-nodes/node_run_http_ai_node_stop/stop`,
				{
					...commandBody,
					client_command_id: "client_http_ai_node_stop_wrong_session",
				},
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", code: "route_not_found" },
			});
		} finally {
			await listener.close();
		}

		expect(await readTimelineEvents(db, { limit: 100 })).toEqual(before);
		expect(
			await listConversationTurns(db, {
				node_run_id: "node_run_http_ai_node_stop",
			}),
		).toEqual([]);
		expect(
			readCommandByClientIdSync(db, "client_http_ai_node_stop"),
		).toBeNull();
	});

	it("serves the live route as SSE and closes the subscription with the client", async () => {
		const serverPushBus = createInMemoryServerPushBus();
		const listener = await listenAppServerNodeHttpServer(
			liveContext(serverPushBus),
		);

		try {
			const abort = new AbortController();
			const response = await fetch(
				`${listener.url}/sessions/session_app_server/live`,
				{ signal: abort.signal },
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe(
				"text/event-stream; charset=utf-8",
			);
			expect(serverPushBus.getSubscriberCount("session_app_server")).toBe(1);

			const reader = response.body?.getReader();
			if (!reader) throw new Error("expected SSE response body reader");
			const connected = await reader.read();
			expect(new TextDecoder().decode(connected.value)).toBe(
				": nimblings-live\n\n",
			);
			const push = createHeartbeatPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_http_1",
				sentAt: "2026-05-19T00:00:00.000Z",
				latestEventSeq: 11,
			});
			serverPushBus.publish(push);

			const chunk = await reader.read();
			expect(chunk.done).toBe(false);
			expect(new TextDecoder().decode(chunk.value)).toBe(
				[
					"event: heartbeat",
					`data: ${JSON.stringify(push)}`,
					"",
					"",
				].join("\n"),
			);
			await reader.cancel();
			abort.abort();
			await expectSubscriberCount(serverPushBus, "session_app_server", 0);
		} finally {
			serverPushBus.closeSession("session_app_server");
			await listener.close();
		}
	});

	it("serves shell live-output attach as SSE with a snapshot frame", async () => {
		const db = await openTempSessionDb();
		const serverPushBus = createInMemoryServerPushBus();
		const operationId = "operation_shell_http_live";
		const processRef = "process_shell_http_live";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "http_live",
			operationId,
			processRef,
		});
		const listener = await listenAppServerNodeHttpServer(
			shellSseContext({
				db,
				processRef,
				serverPushBus,
			}),
		);

		try {
			const abort = new AbortController();
			const response = await fetch(
				`${listener.url}/sessions/session_app_server/operations/${operationId}/shell-output/live`,
				{ signal: abort.signal },
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe(
				"text/event-stream; charset=utf-8",
			);
			expect(serverPushBus.getSubscriberCount("session_app_server")).toBe(1);

			const reader = response.body?.getReader();
			if (!reader) throw new Error("expected SSE response body reader");

			const first = await reader.read();
			expect(first.done).toBe(false);
			expect(new TextDecoder().decode(first.value)).toContain(
				"event: shell_snapshot",
			);

			const push = createContentDeltaPush({
				sessionId: "session_app_server",
				serverMessageId: "server_push_shell_http_live_1",
				streamId: "shell:process_shell_http_live:output",
				contentKind: "shell_stdout",
				textDelta: "tail\n",
			});
			serverPushBus.publish(push);

			const second = await reader.read();
			expect(second.done).toBe(false);
			expect(new TextDecoder().decode(second.value)).toBe(
				[
					"id: server_push_shell_http_live_1",
					"event: content_delta",
					`data: ${JSON.stringify(push)}`,
					"",
					"",
				].join("\n"),
			);
			await reader.cancel();
			abort.abort();
			await expectSubscriberCount(serverPushBus, "session_app_server", 0);
		} finally {
			serverPushBus.closeSession("session_app_server");
			await listener.close();
		}
	});

	it("rejects oversized mutation bodies at the HTTP boundary", async () => {
		const calls: unknown[] = [];
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			maxBodyBytes: 8,
			mutationFacades: {
				captainGraph: {
					postCaptainUserMessageRoute: (ignoredContext, params, body) => {
						calls.push({ params, body });
						return { http_status: 200, body: { status: "ok" } };
					},
				},
			},
		});

		try {
			await expectJson(
				await fetch(`${listener.url}/sessions/session_app_server/captain-turns`, {
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_http",
						payload: {},
					}),
				}),
				{
					statusCode: 413,
					body: {
						status: "invalid_request",
						code: "payload_too_large",
					},
				},
			);
		} finally {
			await listener.close();
		}

		expect(calls).toEqual([]);
	});

	it("preserves route-family method errors through the concrete listener", async () => {
		const listener = await listenAppServerNodeHttpServer(createContext());

		try {
			await expectJson(
				await fetch(`${listener.url}/sessions/session_app_server/captain-turns`),
				{
					statusCode: 405,
					body: {
						status: "method_not_allowed",
						code: "method_not_allowed",
						allowed_methods: ["POST"],
					},
				},
			);

			await expectJson(
				await fetch(
					`${listener.url}/sessions/session_app_server/elements/tree`,
					{
						method: "POST",
						body: "{}",
					},
				),
				{
					statusCode: 405,
					body: {
						status: "method_not_allowed",
						code: "method_not_allowed",
						allowed_methods: ["GET"],
					},
				},
			);

			await expectJson(
				await fetch(`${listener.url}/sessions/session_app_server/live`, {
					method: "POST",
					body: "{}",
				}),
				{
					statusCode: 405,
					body: {
						status: "method_not_allowed",
						code: "method_not_allowed",
						allowed_methods: ["GET"],
					},
				},
			);
		} finally {
			await listener.close();
		}
	});

	it("exposes Session creation as a sanitized host command", async () => {
		const db = await openTempSessionDb();
		const listener = await listenAppServerNodeHttpServer(
			storageReadContext(db),
			{
				maxBodyBytes: 2048,
			},
		);

		try {
			const response = await fetch(`${listener.url}/sessions`, {
				method: "POST",
				body: JSON.stringify({
					client_command_id: "client_command_create_session_http",
					payload: {
						requested_by: { actor_id: "actor_captain" },
						title: "New session",
						local_path: db.session.project_root,
						secret: "HTTP_SESSION_CREATE_BODY_SECRET".repeat(4),
					},
				}),
			});
			const responseText = await response.text();

			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("application/json");
			expect(JSON.parse(responseText)).toMatchObject({
				status: "failed",
				command_id: "client_command_create_session_http",
				command_type: "session.create",
				error: {
					code: "session_creation_service_missing",
				},
			});
			expect(responseText).not.toContain("HTTP_SESSION_CREATE_BODY_SECRET");
			expect(responseText).not.toContain(db.session.project_root);
			expect(responseText).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});

	it("returns deterministic JSON for unknown routes without echoing query secrets", async () => {
		const db = await openTempSessionDb();
		const listener = await listenAppServerNodeHttpServer(
			storageReadContext(db),
		);

		try {
			const response = await fetch(
				`${listener.url}/sessions/session_app_server/nope?debug_path=${encodeURIComponent(db.session.project_root)}`,
			);
			const responseText = await response.text();

			expect(response.status).toBe(404);
			expect(response.headers.get("content-type")).toBe("application/json");
			expect(JSON.parse(responseText)).toMatchObject({
				status: "not_found",
				code: "route_not_found",
				path: "/sessions/session_app_server/nope",
			});
			expect(responseText).not.toContain("debug_path");
			expect(responseText).not.toContain(db.session.project_root);
			expect(responseText).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});

	it("maps Last-Event-ID and query resume ids through real HTTP", async () => {
		const serverPushBus = createInMemoryServerPushBus();
		const first = createTargetUpdatedPush({
			affectedTargets: [], readModelHints: [],
			sessionId: "session_app_server",
			serverMessageId: "server_push_resume_1",
			sentAt: "2026-05-19T00:00:00.000Z",
			latestEventSeq: 1,
		});
		const second = createTargetUpdatedPush({
			affectedTargets: [], readModelHints: [],
			sessionId: "session_app_server",
			serverMessageId: "server_push_resume_2",
			sentAt: "2026-05-19T00:00:01.000Z",
			latestEventSeq: 2,
		});
		serverPushBus.publish(first);
		serverPushBus.publish(second);
		const listener = await listenAppServerNodeHttpServer(
			liveContext(serverPushBus),
		);

		try {
			const byHeader = await fetch(
				`${listener.url}/sessions/session_app_server/live`,
				{
					headers: { "Last-Event-ID": "server_push_resume_1" },
				},
			);
			expect(await readSseFrame(byHeader)).toContain(
				"id: server_push_resume_2",
			);

			const byQuery = await fetch(
				`${listener.url}/sessions/session_app_server/live?after_server_message_id=server_push_resume_1`,
			);
			expect(await readSseFrame(byQuery)).toContain("id: server_push_resume_2");
		} finally {
			serverPushBus.closeSession("session_app_server");
			await listener.close();
		}
	});

	it("returns JSON 500 for facade errors without killing the listener", async () => {
		const listener = await listenAppServerNodeHttpServer(createContext(), {
			readFacades: {
				getElementTreeRoute: () => {
					throw new Error("synthetic facade failure");
				},
				getSessionPageRoute: () => {
					throw {
						message: "PRIVATE_UNUSUAL_THROW_MUST_NOT_LEAK",
					};
				},
				getFlowRunPageRoute: (ignoredContext, params) => ({
					http_status: 200,
					body: { status: "ok", params },
				}),
			},
		});

		try {
			await expectJson(
				await fetch(
					`${listener.url}/sessions/session_app_server/elements/tree`,
				),
				{
					statusCode: 500,
					body: {
						status: "error",
						code: "internal_server_error",
						message: "AppServer HTTP request failed.",
					},
				},
			);

			const unusual = await fetch(
				`${listener.url}/sessions/session_app_server`,
			);
			await expectJson(unusual, {
				statusCode: 500,
				body: {
					status: "error",
					code: "internal_server_error",
					message: "AppServer HTTP request failed.",
				},
			});

			await expectJson(
				await fetch(
					`${listener.url}/sessions/session_app_server/flow-runs/flow_run_ok`,
				),
				{
					statusCode: 200,
					body: {
						status: "ok",
						params: {
							sessionId: "session_app_server",
							flowRunId: "flow_run_ok",
						},
					},
				},
			);
		} finally {
			await listener.close();
		}
	});
});

async function expectJson(
	response: Response,
	expected: { statusCode: number; body: Record<string, unknown> },
): Promise<void> {
	expect(response.status).toBe(expected.statusCode);
	expect(response.headers.get("content-type")).toBe("application/json");
	expect(await response.json()).toMatchObject(expected.body);
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: Record<string, unknown>;
}> {
	const response = await fetch(url);
	expect(response.headers.get("content-type")).toBe("application/json");
	return {
		statusCode: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

async function postJson(
	url: string,
	body: Record<string, unknown>,
): Promise<{
	statusCode: number;
	body: Record<string, unknown>;
}> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(response.headers.get("content-type")).toBe("application/json");
	return {
		statusCode: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function createContext(): AppServerContext {
	return {
		sessionId: "session_app_server",
	} as AppServerContext;
}

function storageReadContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	flowRunService?: AppServerContext["flowRunService"],
): AppServerContext {
	return {
		sessionId: "session_app_server",
		db,
		flowRunService: flowRunService ?? {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
	} as AppServerContext;
}

function liveContext(
	serverPushBus: AppServerContext["serverPushBus"],
): AppServerContext {
	return {
		sessionId: "session_app_server",
		serverPushBus,
	} as AppServerContext;
}

function shellSseContext(input: {
	db: Awaited<ReturnType<typeof openTempSessionDb>>;
	processRef: string;
	serverPushBus: AppServerContext["serverPushBus"];
}): AppServerContext {
	return {
		sessionId: "session_app_server",
		db: input.db,
		serverPushBus: input.serverPushBus,
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
		shellProcessSnapshotSource: {
			snapshot(requestedProcessRef) {
				expect(requestedProcessRef).toBe(input.processRef);
				return {
					process_ref: input.processRef,
					command: "java SimpleHttpServer",
					cwd: input.db.session.project_root,
					status: "running",
					exit_code: null,
					signal: null,
					stdout: {
						text: "server booted\n",
						bytes: 14,
						truncated: false,
					},
					stderr: { text: "", bytes: 0, truncated: false },
					duration_ms: 13,
				};
			},
		},
	};
}

async function nextTick(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

async function expectSubscriberCount(
	serverPushBus: ReturnType<typeof createInMemoryServerPushBus>,
	sessionId: string,
	expected: number,
): Promise<void> {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		if (serverPushBus.getSubscriberCount(sessionId) === expected) {
			expect(serverPushBus.getSubscriberCount(sessionId)).toBe(expected);
			return;
		}
		await nextTick();
	}
	expect(serverPushBus.getSubscriberCount(sessionId)).toBe(expected);
}

async function readSseFrame(response: Response): Promise<string> {
	expect(response.status).toBe(200);
	const reader = response.body?.getReader();
	if (!reader) throw new Error("expected SSE response body reader");
	try {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const chunk = await reader.read();
			if (chunk.done) throw new Error("expected SSE frame");
			const text = new TextDecoder().decode(chunk.value);
			const withoutLeadingComment = text.replace(/^:[^\n]*\n\n/, "");
			if (withoutLeadingComment) return withoutLeadingComment;
		}
		throw new Error("expected a non-comment SSE frame");
	} finally {
		await reader.cancel();
	}
}
