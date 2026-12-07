import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	cleanupSessionMcpRuntime,
	createConfiguredMcpAppServerContext,
	getMcpRuntimeCatalogRoute,
	postMcpRuntimeReconnectRoute,
	postMcpRuntimeRefreshRoute,
	postMcpRuntimeStopRoute,
	readFlowRunPage,
	readMcpRuntimeCatalog,
	readSessionPage,
	reconnectMcpRuntimeCommand,
	refreshMcpRuntimeCatalog,
	refreshMcpRuntimeCatalogCommand,
	runGraphVersionCommand,
	stopConfiguredMcpRuntime,
} from "../../../../../server";
import {
	type ExecuteMcpToolResult,
	type McpCallToolInput,
	type McpClientFactory,
	type McpEventProvenance,
	type McpProtocolClient,
} from "../../../../../mcp";
import {
	type FixtureMcpServer,
	type FixtureMcpTool,
	createFixtureMcpClientFactory,
} from "../../../../support/fakes/mcpFixtureClient";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { listToolInvocationsSync } from "../../../../../storage";
import { createMcpToolHandlers } from "../../../../../tools";
import {
	buildPromptAINodeDraftGraph,
	drainAppServerRuntime,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: configured MCP runtime assembly", () => {
	it("starts configured fixture MCP servers through AppServer context storage", async () => {
		const db = await openTempSessionDb();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-start",
			now: "2026-05-18T00:00:00.000Z",
		});

		expect(context.mcpStartup.states).toEqual([
			expect.objectContaining({ server_id: "docs", state: "ready" }),
		]);
		expect(context.mcpStartup.catalog.tools).toEqual([
			expect.objectContaining({
				server_id: "docs",
				tool_name: "summarize",
				enabled: true,
			}),
		]);
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "ready", enabled: true }],
			tools: [{ server_id: "docs", tool_name: "summarize", enabled: true }],
			resources: [
				{ server_id: "docs", uri: "docs://readme" },
				{ server_id: "docs", uri: "docs://secret" },
			],
		});
	});

	it("lets an AINode call configured MCP tools and records tool_kind=mcp", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_mcp_tool",
			buildPromptAINodeDraftGraph("Call configured MCP before completing."),
		);
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-tool",
			now: "2026-05-18T00:01:00.000Z",
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_configured_mcp_tool",
						match: { contains_text: "Tool: mcp:docs.summarize" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_mcp_tool_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text: "MCP tool completed through AppServer.",
									},
								},
							},
						],
					},
					{
						script_id: "call_configured_mcp_tool",
						match: {
							contains_text: "Call configured MCP before completing.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_mcp_docs_summarize",
									tool_id: "mcp:docs.summarize",
									arguments_json: { topic: "runtime assembly" },
								},
							},
						],
					},
				],
			}),
		});

		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_mcp_tool"),
			graphVersionId: "graph_version_app_server_mcp_tool",
			clientCommandId: "client_command_app_server_mcp_tool",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_mcp_tool",
				turnId: "turn_parent_mcp_tool",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect(await readFlowRunPage(context, flowRunId)).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			node_results: [
				{
					result_preview: {
						text: "MCP tool completed through AppServer.",
						truncated: false,
					},
				},
			],
		});
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_id: "mcp:docs.summarize",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_mcp_docs_summarize",
				input_json: { topic: "runtime assembly" },
				result_json: expect.objectContaining({ ok: true }),
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				operation_status: "finished",
				outcome: "success",
				source_model_tool_call_id: "call_mcp_tool_complete",
				result_json: expect.objectContaining({ ok: true }),
			}),
		]);
		for (const invocation of toolInvocations) {
			expect(invocation).not.toHaveProperty("tool_kind");
			expect(invocation.detail_json).toBeUndefined();
		}
	});

	it("refreshes configured MCP catalog into the existing runtime tool service", async () => {
		const db = await openTempSessionDb();
		let tools = [summarizeFixtureTool()];
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-refresh",
			now: "2026-05-18T00:05:00.000Z",
			fixtureServer: dynamicFixtureMcpServer(() => tools),
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "complete_after_refreshed_mcp_tool",
						match: { contains_text: "Tool: mcp:docs.translate" },
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_mcp_refresh_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: {
										text:
											"Refreshed MCP tool completed through AppServer.",
									},
								},
							},
						],
					},
					{
						script_id: "call_refreshed_mcp_tool",
						match: {
							contains_text: "Call refreshed MCP before completing.",
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_mcp_docs_translate",
									tool_id: "mcp:docs.translate",
									arguments_json: { text: "refresh" },
								},
							},
						],
					},
				],
			}),
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeDefined();
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.translate"),
		).toBeUndefined();
		await expectMcpCapability(context, {
			status: "enabled",
			tool_ids: ["mcp:docs.summarize"],
			handler_count: 1,
		});

		tools = [translateFixtureTool()];
		const refresh = await refreshMcpRuntimeCatalog(context, {
			eventProvenance: mcpEventProvenance({
				actor_id: "actor_captain",
				operation_id: "operation_mcp_refresh",
			}),
		});

		expect(refresh).toMatchObject({
			status: "refreshed",
			registry_update: {
				source_component: "mcp",
				removed_tool_ids: ["mcp:docs.summarize"],
				registered_tool_ids: ["mcp:docs.translate"],
			},
		});
		expect(await readMcpRuntimeCatalog(context)).toMatchObject({
			kind: "mcp_runtime_catalog",
			tools: [{ tool_id: "mcp:docs.translate", tool_name: "translate" }],
			executable_tools: [{ tool_id: "mcp:docs.translate" }],
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeUndefined();
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.translate"),
		).toBeDefined();
		await expectMcpCapability(context, {
			status: "enabled",
			tool_ids: ["mcp:docs.translate"],
			handler_count: 1,
		});
		const refreshedToolRuntime = await readSessionToolRuntime(context);
		expect(refreshedToolRuntime.tool_ids).toContain("mcp:docs.translate");
		expect(refreshedToolRuntime.tool_ids).not.toContain("mcp:docs.summarize");

		await persistGraphVersion(
			db,
			"graph_version_app_server_mcp_refresh",
			buildPromptAINodeDraftGraph("Call refreshed MCP before completing."),
		);
		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_mcp_refresh"),
			graphVersionId: "graph_version_app_server_mcp_refresh",
			clientCommandId: "client_command_app_server_mcp_refresh",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_mcp_refresh",
				turnId: "turn_parent_mcp_refresh",
			},
		});
		const flowRunId =
			commandResult.status === "accepted" &&
			commandResult.target_ref?.kind === "flow_run"
				? commandResult.target_ref.flow_run_id
				: "";

		expect(await drainAppServerRuntime(context, flowRunId)).toBe("succeeded");
		expect(await readFlowRunPage(context, flowRunId)).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			node_results: [
				{
					result_preview: {
						text: "Refreshed MCP tool completed through AppServer.",
						truncated: false,
					},
				},
			],
		});
		const toolInvocations = await listToolInvocationsSync(db, {
			flow_run_id: flowRunId,
		});
		expect(toolInvocations).toEqual([
			expect.objectContaining({
				tool_id: "mcp:docs.translate",
				outcome: "success",
				source_model_tool_call_id: "call_mcp_docs_translate",
				input_json: { text: "refresh" },
				result_json: expect.objectContaining({ ok: true }),
			}),
			expect.objectContaining({
				tool_id: "tool:ai_node.complete",
				outcome: "success",
				source_model_tool_call_id: "call_mcp_refresh_complete",
				result_json: expect.objectContaining({ ok: true }),
			}),
		]);
		for (const invocation of toolInvocations) {
			expect(invocation).not.toHaveProperty("tool_kind");
			expect(invocation.detail_json).toBeUndefined();
		}
	});

	it("stops configured MCP runtime and removes executable handlers", async () => {
		const db = await openTempSessionDb();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-stop",
			now: "2026-05-18T00:08:00.000Z",
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeDefined();

		await expect(
			stopConfiguredMcpRuntime(context, {
				eventProvenance: mcpEventProvenance({
					actor_id: "actor_captain",
					operation_id: "operation_mcp_stop",
				}),
			}),
		).resolves.toMatchObject({
			status: "stopped",
			states: [{ server_id: "docs", state: "stopped" }],
			registry_update: {
				source_component: "mcp",
				removed_tool_ids: ["mcp:docs.summarize"],
				registered_tool_ids: [],
			},
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeUndefined();
		await expectMcpCapability(context, {
			status: "unavailable",
			tool_ids: [],
			handler_count: 0,
		});
		const stoppedToolRuntime = await readSessionToolRuntime(context);
		expect(stoppedToolRuntime.tool_ids).not.toContain("mcp:docs.summarize");
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "stopped" }],
			tools: [],
			resources: [],
			resource_templates: [],
			executable_tools: [],
		});
		expect(context.mcpManager.getServerStates()).toMatchObject([
			{ server_id: "docs", state: "stopped" },
		]);
	});

	it("stops configured MCP runtime through the command route", async () => {
		const db = await openTempSessionDb();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-stop-route",
			now: "2026-05-18T00:08:15.000Z",
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeDefined();

		await expect(
			postMcpRuntimeStopRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_mcp_stop",
					payload: {
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_mcp_stop",
							turn_id: "turn_mcp_stop",
						},
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_id: "client_command_mcp_stop",
				command_type: "mcp.runtime.stop",
				read_model_hint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			},
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeUndefined();
		await expectMcpCapability(context, {
			status: "unavailable",
			tool_ids: [],
			handler_count: 0,
		});
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "stopped" }],
			executable_tools: [],
		});
	});

	it("rejects partial MCP runtime stop route payloads", async () => {
		const db = await openTempSessionDb();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-stop-route-invalid",
			now: "2026-05-18T00:08:20.000Z",
		});

		await expect(
			postMcpRuntimeStopRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_mcp_stop_invalid",
					payload: { server_id: "docs" },
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "unsupported_server_id",
			},
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeDefined();
	});

	it("cleans configured MCP runtime on session close", async () => {
		const db = await openTempSessionDb();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-session-cleanup",
			now: "2026-05-18T00:08:30.000Z",
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeDefined();

		await expect(cleanupSessionMcpRuntime(context)).resolves.toEqual({
			status: "completed",
			session_id: "session_app_server",
			reason: "session_close",
			stopped_server_ids: ["docs"],
			registry_update: {
				source_component: "mcp",
				removed_tool_ids: ["mcp:docs.summarize"],
				registered_tool_ids: [],
			},
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.summarize"),
		).toBeUndefined();
		await expectMcpCapability(context, {
			status: "unavailable",
			tool_ids: [],
			handler_count: 0,
		});
		const cleanedToolRuntime = await readSessionToolRuntime(context);
		expect(cleanedToolRuntime.tool_ids).not.toContain("mcp:docs.summarize");
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "stopped" }],
			executable_tools: [],
		});
	});

	it("stops only MCP servers with matching in-flight Flow provenance", async () => {
		const db = await openTempSessionDb();
		const slowMcp = createSlowMcpClientFactory();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-flow-cleanup",
			now: "2026-05-18T00:09:00.000Z",
			mcpClientFactory: slowMcp.factory,
		});
		const execution = context.mcpManager.executeTool({
			server_id: "docs",
			tool_name: "slow",
			arguments_json: { topic: "cleanup" },
			provenance: {
				flow_run_id: "flow_mcp_cleanup",
				node_run_id: "node_mcp_cleanup",
				turn_id: "turn_mcp_cleanup",
			},
		});
		await slowMcp.started.promise;

		await expect(
			context.mcpRuntimeCleanupService.cleanupMcpRuntime({
				reason: "session_close",
			}),
		).resolves.toEqual({
			reason: "session_close",
			stoppedServerIds: [],
		});
		expect(slowMcp.disconnects()).toBe(0);
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.slow"),
		).toBeDefined();

		await expect(
			context.mcpRuntimeCleanupService.cleanupMcpRuntime({
				flowRunId: "flow_other",
				nodeRunId: "node_mcp_cleanup",
				turnId: "turn_mcp_cleanup",
				reason: "turn_interrupted",
			}),
		).resolves.toEqual({
			reason: "turn_interrupted",
			stoppedServerIds: [],
		});
		expect(slowMcp.disconnects()).toBe(0);
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.slow"),
		).toBeDefined();

		await expect(
			context.mcpRuntimeCleanupService.cleanupMcpRuntime({
				flowRunId: "flow_mcp_cleanup",
				nodeRunId: "node_mcp_cleanup",
				turnId: "turn_mcp_cleanup",
				reason: "turn_interrupted",
			}),
		).resolves.toEqual({
			reason: "turn_interrupted",
			stoppedServerIds: ["docs"],
		});

		expect(slowMcp.disconnects()).toBe(1);
		expect(context.toolInvocationService?.getSpec("mcp:docs.slow")).toBe(
			undefined,
		);
		await expect(execution).resolves.toMatchObject({
			ok: false,
			code: "mcp_server_stopped",
		});
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "stopped" }],
			executable_tools: [],
		});
	});

	it("keeps unrelated configured MCP handlers after scoped Flow cleanup", async () => {
		const db = await openTempSessionDb();
		const mixedMcp = createMixedSlowMcpClientFactory();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-flow-cleanup-partial",
			now: "2026-05-18T00:09:30.000Z",
			mcpServers: [
				{ server_id: "docs", transport: { kind: "stdio", command: "never-executed" } },
				{ server_id: "notes", transport: { kind: "stdio", command: "never-executed" } },
			],
			mcpClientFactory: mixedMcp.factory,
		});
		expect(
			context.toolInvocationService?.getSpec("mcp:docs.slow"),
		).toBeDefined();
		expect(
			context.toolInvocationService?.getSpec("mcp:notes.keep"),
		).toBeDefined();
		await expectMcpCapability(context, {
			status: "enabled",
			tool_ids: ["mcp:docs.slow", "mcp:notes.keep"],
			handler_count: 2,
		});
		const execution = context.mcpManager.executeTool({
			server_id: "docs",
			tool_name: "slow",
			arguments_json: { topic: "cleanup" },
			provenance: {
				flow_run_id: "flow_mcp_cleanup_partial",
				node_run_id: "node_mcp_cleanup_partial",
				turn_id: "turn_mcp_cleanup_partial",
			},
		});
		await mixedMcp.started.promise;

		await expect(
			context.mcpRuntimeCleanupService.cleanupMcpRuntime({
				flowRunId: "flow_mcp_cleanup_partial",
				nodeRunId: "node_mcp_cleanup_partial",
				turnId: "turn_mcp_cleanup_partial",
				reason: "turn_interrupted",
			}),
		).resolves.toEqual({
			reason: "turn_interrupted",
			stoppedServerIds: ["docs"],
		});

		expect(mixedMcp.docsDisconnects()).toBe(1);
		expect(context.toolInvocationService?.getSpec("mcp:docs.slow")).toBe(
			undefined,
		);
		expect(
			context.toolInvocationService?.getSpec("mcp:notes.keep"),
		).toBeDefined();
		await expectMcpCapability(context, {
			status: "enabled",
			tool_ids: ["mcp:notes.keep"],
			handler_count: 1,
		});
		await expect(execution).resolves.toMatchObject({
			ok: false,
			code: "mcp_server_stopped",
		});
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [
				{ server_id: "docs", state: "stopped" },
				{ server_id: "notes", state: "ready" },
			],
			executable_tools: [{ tool_id: "mcp:notes.keep" }],
		});
	});

	it("returns a failed command result instead of refreshing during active FlowRuns", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_app_server_mcp_refresh_blocked",
			buildPromptAINodeDraftGraph("Park before MCP refresh."),
		);
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-refresh-blocked",
			now: "2026-05-18T00:06:00.000Z",
		});
		const commandResult = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion("graph_version_app_server_mcp_refresh_blocked"),
			graphVersionId: "graph_version_app_server_mcp_refresh_blocked",
			clientCommandId: "client_command_app_server_mcp_refresh_blocked_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_mcp_refresh_blocked",
				turnId: "turn_parent_mcp_refresh_blocked",
			},
		});
		expect(commandResult.status).toBe("accepted");

		await expect(
			refreshMcpRuntimeCatalogCommand(context, {
				clientCommandId: "client_command_app_server_mcp_refresh_blocked",
				eventProvenance: mcpEventProvenance({
					actor_id: "actor_captain",
					operation_id: "operation_mcp_refresh_blocked",
				}),
			}),
		).resolves.toMatchObject({
			status: "failed",
			command_type: "mcp.runtime.refresh",
			error: {
				code: "mcp_refresh_blocked_by_active_flow_runs",
				details: {
					active_flow_run_ids: [expect.stringContaining("flow_")],
				},
			},
		});
		await expect(
			reconnectMcpRuntimeCommand(context, {
				clientCommandId: "client_command_app_server_mcp_reconnect_blocked",
				eventProvenance: mcpEventProvenance({
					actor_id: "actor_captain",
					operation_id: "operation_mcp_reconnect_blocked",
				}),
			}),
		).resolves.toMatchObject({
			status: "failed",
			command_type: "mcp.runtime.reconnect",
			error: {
				code: "mcp_reconnect_blocked_by_active_flow_runs",
				details: {
					active_flow_run_ids: [expect.stringContaining("flow_")],
				},
			},
		});
	});

	it("reconnects failed configured MCP runtime through the command route", async () => {
		const db = await openTempSessionDb();
		const recovering = createRecoveringMcpClientFactory();
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-reconnect-route",
			now: "2026-05-18T00:06:30.000Z",
			mcpServers: [
				{
					server_id: "docs",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: { reconnect_on_runtime_break: true },
				},
			],
			mcpClientFactory: recovering.factory,
		});
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "failed" }],
			executable_tools: [],
		});
		expect(recovering.createClientCalls()).toEqual({ docs: 1 });

		await expect(
			postMcpRuntimeReconnectRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_mcp_route_reconnect",
					payload: {
						server_id: "docs",
						allow_while_active_flow_runs: true,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_mcp_reconnect",
							turn_id: "turn_mcp_reconnect",
						},
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_id: "client_command_mcp_route_reconnect",
				command_type: "mcp.runtime.reconnect",
			},
		});

		expect(recovering.createClientCalls()).toEqual({ docs: 2 });
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "ready" }],
			tools: [{ tool_id: "mcp:docs.summarize", tool_name: "summarize" }],
			executable_tools: [{ tool_id: "mcp:docs.summarize" }],
		});
		await expectMcpCapability(context, {
			status: "enabled",
			tool_ids: ["mcp:docs.summarize"],
			handler_count: 1,
		});
	});

	it("exposes MCP runtime catalog read and refresh through route helpers", async () => {
		const db = await openTempSessionDb();
		let tools = [summarizeFixtureTool()];
		const context = await createMcpContext({
			db,
			idPrefix: "server-mcp-route",
			now: "2026-05-18T00:07:00.000Z",
			fixtureServer: dynamicFixtureMcpServer(() => tools),
		});

		await expect(
			getMcpRuntimeCatalogRoute(context, { sessionId: "session_other" }),
		).resolves.toMatchObject({
			http_status: 404,
			body: { status: "not_found", session_id: "session_other" },
		});
		const catalogRoute = await getMcpRuntimeCatalogRoute(context, {
			sessionId: "session_app_server",
		});
		expect(catalogRoute).toMatchObject({
			http_status: 200,
			body: {
				kind: "mcp_runtime_catalog",
				session_id: "session_app_server",
			},
		});
		if (
			!("kind" in catalogRoute.body) ||
			catalogRoute.body.kind !== "mcp_runtime_catalog"
		) {
			throw new Error("expected MCP runtime catalog route body");
		}
		const catalogBody = catalogRoute.body;
		expect(catalogBody.tools[0]).toMatchObject({
			tool_id: "mcp:docs.summarize",
			input_schema: {
				value_kind: "object",
				key_count: 5,
				keys: [
					"additionalProperties",
					"description",
					"properties",
					"required",
					"type",
				],
				has_string_values: true,
				has_boolean_values: true,
				has_array_values: true,
				has_object_values: true,
			},
		});
		expect(catalogBody.resources).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					uri: "docs://readme",
					metadata: expect.objectContaining({
						value_kind: "object",
						key_count: 2,
						keys: ["category", "visibility"],
						has_string_values: true,
					}),
				}),
			]),
		);
		expect(catalogBody.resource_templates[0]).toMatchObject({
			uri_template: "docs://{slug}",
			metadata: {
				value_kind: "object",
				key_count: 2,
				keys: ["template_kind", "visibility"],
				has_string_values: true,
			},
		});
		expect(catalogBody.executable_tools[0]).toMatchObject({
			tool_id: "mcp:docs.summarize",
			input_schema: {
				value_kind: "object",
				key_count: 5,
			},
		});
		const serializedCatalogRoute = JSON.stringify(catalogRoute);
		expect(serializedCatalogRoute).not.toContain("input_schema_json");
		expect(serializedCatalogRoute).not.toContain("metadata_json");
		expect(serializedCatalogRoute).not.toContain("discovery_json");
		expect(serializedCatalogRoute).not.toContain("policy_json");
		expect(serializedCatalogRoute).not.toContain("secret-mcp-schema-token");
		expect(serializedCatalogRoute).not.toContain(
			"secret-mcp-resource-metadata-token",
		);
		expect(serializedCatalogRoute).not.toContain(
			"secret-mcp-template-metadata-token",
		);

		tools = [translateFixtureTool()];
		await expect(
			postMcpRuntimeRefreshRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_mcp_route_refresh",
					payload: {
						server_id: "docs",
						allow_while_active_flow_runs: true,
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_mcp_route",
							turn_id: "turn_mcp_route",
						},
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "completed",
				command_id: "client_command_mcp_route_refresh",
				command_type: "mcp.runtime.refresh",
			},
		});
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			executable_tools: [{ tool_id: "mcp:docs.translate" }],
		});

		await expect(
			postMcpRuntimeRefreshRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_mcp_route_invalid",
					payload: { allow_while_active_flow_runs: "yes" },
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: {
				status: "invalid_request",
				code: "invalid_allow_while_active_flow_runs",
			},
		});
	});

	it("attributes configured MCP tools through a named runtime capability", async () => {
		const db = await openTempSessionDb();

		await expect(
			createMcpContext({
				db,
				idPrefix: "server-mcp-capability",
				now: "2026-05-18T00:04:00.000Z",
				extraCapabilities: [
					{
						capability_id: "runtime.duplicate_mcp",
						phase: "phase2",
						handlers: createMcpToolHandlers({
							catalog: {
								tools: [
									{
										server_id: "docs",
										tool_name: "summarize",
										description: "Duplicate MCP tool.",
										input_schema: {
											type: "object",
											additionalProperties: true,
										},
									},
								],
								resources: [],
								resourceTemplates: [],
								generated_at: "2026-05-18T00:04:00.000Z",
							},
							executeTool() {
								return { ok: true, summary: "duplicate" };
							},
						}),
					},
				],
			}),
		).rejects.toThrow(
			"Tool mcp:docs.summarize is registered by both runtime.mcp.configured and runtime.duplicate_mcp.",
		);
	});
});

async function createMcpContext(input: {
	db: Awaited<ReturnType<typeof openTempSessionDb>>;
	idPrefix: string;
	now: string;
	adapter?: FakeProviderAdapter;
	extraCapabilities?: Parameters<
		typeof createConfiguredMcpAppServerContext
	>[0]["extraCapabilities"];
	mcpServers?: Parameters<
		typeof createConfiguredMcpAppServerContext
	>[0]["mcpServers"];
	fixtureServer?: FixtureMcpServer;
	mcpClientFactory?: McpClientFactory;
}) {
	const clock = createDeterministicClock({
		now: input.now,
		step_ms: 1,
	});
	return createConfiguredMcpAppServerContext({
		sessionId: "session_app_server",
		db: input.db,
		ids: createDeterministicIdSource(input.idPrefix),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: input.adapter ?? new FakeProviderAdapter({ scripts: [] }),
		mcpServers: input.mcpServers ?? [
			{
				server_id: "docs",
				transport: { kind: "stdio", command: "never-executed" },
			},
		],
		mcpClientFactory:
			input.mcpClientFactory ??
			createFixtureMcpClientFactory({
				servers: [input.fixtureServer ?? fixtureMcpServer()],
			}),
		mcpStartProvenance: mcpEventProvenance({
			actor_id: "actor_captain",
			operation_id: "operation_app_server_mcp_start",
		}),
		extraCapabilities: input.extraCapabilities,
	});
}

async function readSessionToolRuntime(context: AppServerContext) {
	const page = await readSessionPage(context);
	if (page.status !== "ok") throw new Error("Expected Session page DTO.");
	expect(page).not.toHaveProperty("runtime");
	if (!context.toolRuntimeManifest) {
		throw new Error("Expected AppServerContext Tool runtime manifest.");
	}
	return context.toolRuntimeManifest;
}

async function expectMcpCapability(
	context: AppServerContext,
	expected: Record<string, unknown>,
) {
	expect(await readMcpCapabilityFromSession(context)).toMatchObject({
		capability_id: "runtime.mcp.configured",
		...expected,
	});
}

async function readMcpCapabilityFromSession(context: AppServerContext) {
	const toolRuntime = await readSessionToolRuntime(context);
	const capability = toolRuntime.capabilities.find(
		(item) => item.capability_id === "runtime.mcp.configured",
	);
	if (!capability) {
		throw new Error("Expected runtime.mcp.configured in Session tool runtime.");
	}
	return capability;
}

function fixtureMcpServer(): FixtureMcpServer {
	return {
		server_id: "docs",
		tools: [summarizeFixtureTool()],
		resources: fixtureMcpResources(),
		resourceTemplates: fixtureMcpResourceTemplates(),
	};
}

function dynamicFixtureMcpServer(
	getTools: () => readonly FixtureMcpTool[],
): FixtureMcpServer {
	return {
		server_id: "docs",
		get tools() {
			return getTools();
		},
		resources: fixtureMcpResources(),
		resourceTemplates: fixtureMcpResourceTemplates(),
	};
}

function summarizeFixtureTool(): FixtureMcpTool {
	return {
		tool_name: "summarize",
		description: "Summarize a configured docs fixture.",
		input_schema: {
			type: "object",
			description: "secret-mcp-schema-token",
			properties: { topic: { type: "string" } },
			required: ["topic"],
			additionalProperties: false,
		},
		result(input) {
			const args = input.arguments_json;
			const topic =
				args && typeof args === "object" && !Array.isArray(args)
					? (args as Record<string, unknown>).topic
					: undefined;
			return {
				ok: true,
				summary: `Summarized ${topic ?? "docs"}.`,
				modelText: "MCP docs summary is ready.",
				structured: {
					kind: "docs.summary",
					server_id: input.server_id,
					tool_name: input.tool_name,
					topic: typeof topic === "string" ? topic : null,
				},
			};
		},
	};
}

function translateFixtureTool(): FixtureMcpTool {
	return {
		tool_name: "translate",
		description: "Translate refreshed docs text.",
		input_schema: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
			additionalProperties: false,
		},
		result(input) {
			const args = input.arguments_json;
			const text =
				args && typeof args === "object" && !Array.isArray(args)
					? (args as Record<string, unknown>).text
					: undefined;
			return {
				ok: true,
				summary: `Translated ${text ?? "docs"}.`,
				modelText: "MCP refreshed translation is ready.",
				structured: {
					kind: "docs.translation",
					server_id: input.server_id,
					tool_name: input.tool_name,
					text: typeof text === "string" ? text : null,
				},
			};
		},
	};
}

function fixtureMcpResources(): FixtureMcpServer["resources"] {
	return [
		{
			uri: "docs://readme",
			name: "README",
			mime: "text/plain",
			metadata: {
				category: "public",
				visibility: "secret-mcp-resource-metadata-token",
			},
			content: "Public MCP README.",
		},
		{
			uri: "docs://secret",
			name: "Secret",
			mime: "text/plain",
			metadata: {
				category: "restricted",
				visibility: "secret-mcp-resource-metadata-token",
			},
			content: "Denied content should not be read.",
		},
	];
}

function fixtureMcpResourceTemplates(): FixtureMcpServer["resourceTemplates"] {
	return [
		{
			uri_template: "docs://{slug}",
			name: "Doc by slug",
			mime: "text/plain",
			metadata: {
				template_kind: "lookup",
				visibility: "secret-mcp-template-metadata-token",
			},
		},
	];
}

function mcpEventProvenance(input: Record<string, string>): McpEventProvenance {
	return input as McpEventProvenance;
}

function createRecoveringMcpClientFactory(): {
	factory: McpClientFactory;
	createClientCalls(): Record<string, number>;
} {
	const createCounts = new Map<string, number>();
	const factory: McpClientFactory = {
		createClient(config): McpProtocolClient {
			const clientIndex = createCounts.get(config.server_id) ?? 0;
			createCounts.set(config.server_id, clientIndex + 1);
			return createReconnectMcpClient({
				serverId: config.server_id,
				failDiscovery: clientIndex === 0,
			});
		},
	};
	return {
		factory,
		createClientCalls() {
			return Object.fromEntries(
				[...createCounts.entries()].sort(([left], [right]) =>
					left.localeCompare(right),
				),
			);
		},
	};
}

function createReconnectMcpClient(input: {
	serverId: string;
	failDiscovery: boolean;
}): McpProtocolClient {
	return {
		serverId: input.serverId,
		transportKind: "stdio",
		async connect() {
			return {
				protocol_version: "fixture",
				server_info: { server_id: input.serverId },
				capabilities: { tools: true },
			};
		},
		async disconnect() {
			return {
				kind: "mcp_disconnect",
				transport_kind: "stdio",
				status: "closed",
			};
		},
		async listTools() {
			if (input.failDiscovery) {
				const error = new Error("catalog unavailable");
				error.name = "CatalogUnavailable";
				throw error;
			}
			return {
				tools: [
					{
						name: "summarize",
						description: "Summarize docs after reconnect.",
						inputSchema: {
							type: "object",
							properties: { topic: { type: "string" } },
							required: ["topic"],
							additionalProperties: false,
						},
					},
				],
			};
		},
		async callTool() {
			return {
				ok: true,
				summary: "Reconnected MCP tool completed.",
				modelText: "Reconnected docs summary is ready.",
			};
		},
		async listResources() {
			return { resources: [] };
		},
		async readResource() {
			return {
				ok: false,
				code: "mcp_resource_not_found",
				message: "No resources in reconnect fixture.",
			};
		},
		async listResourceTemplates() {
			return { resourceTemplates: [] };
		},
	};
}

function createSlowMcpClientFactory(): {
	factory: McpClientFactory;
	started: Deferred<void>;
	disconnects(): number;
} {
	const started = deferred<void>();
	const result = deferred<ExecuteMcpToolResult>();
	let disconnectCount = 0;
	const factory: McpClientFactory = {
		createClient(config): McpProtocolClient {
			return {
				serverId: config.server_id,
				transportKind: "stdio",
				async connect() {
					return {
						protocol_version: "fixture",
						server_info: { server_id: config.server_id },
						capabilities: { tools: true },
					};
				},
				async disconnect() {
					disconnectCount += 1;
					result.resolve({
						ok: false,
						code: "mcp_server_stopped",
						message: "MCP server stopped during Flow cleanup.",
						structured: { server_id: config.server_id },
					});
					return {
						kind: "mcp_disconnect",
						transport_kind: "stdio",
						status: "closed",
					};
				},
				async listTools() {
					return {
						tools: [
							{
								name: "slow",
								description: "Slow MCP tool for Flow cleanup.",
								inputSchema: {
									type: "object",
									additionalProperties: true,
								},
							},
						],
					};
				},
				async callTool(ignoredInput: McpCallToolInput) {
					started.resolve(undefined);
					return result.promise;
				},
				async listResources() {
					return { resources: [] };
				},
				async readResource() {
					return {
						ok: false,
						code: "mcp_resource_not_found",
						message: "No fixture resources.",
					};
				},
				async listResourceTemplates() {
					return { resourceTemplates: [] };
				},
			};
		},
	};
	return {
		factory,
		started,
		disconnects() {
			return disconnectCount;
		},
	};
}

function createMixedSlowMcpClientFactory(): {
	factory: McpClientFactory;
	started: Deferred<void>;
	docsDisconnects(): number;
} {
	const started = deferred<void>();
	const result = deferred<ExecuteMcpToolResult>();
	let docsDisconnectCount = 0;
	const factory: McpClientFactory = {
		createClient(config): McpProtocolClient {
			if (config.server_id === "notes") {
				return {
					serverId: "notes",
					transportKind: "stdio",
					async connect() {
						return {
							protocol_version: "fixture",
							server_info: { server_id: "notes" },
							capabilities: { tools: true },
						};
					},
					async disconnect() {
						return {
							kind: "mcp_disconnect",
							transport_kind: "stdio",
							status: "closed",
						};
					},
					async listTools() {
						return {
							tools: [
								{
									name: "keep",
									description: "Unrelated MCP tool that should stay ready.",
									inputSchema: {
										type: "object",
										additionalProperties: true,
									},
								},
							],
						};
					},
					async callTool() {
						return {
							ok: true,
							summary: "Notes MCP tool stayed ready.",
							modelText: "Notes are ready.",
							structured: {
								kind: "notes.keep",
								server_id: "notes",
							},
						};
					},
					async listResources() {
						return { resources: [] };
					},
					async readResource() {
						return {
							ok: false,
							code: "mcp_resource_not_found",
							message: "Notes fixture has no resources.",
							structured: { server_id: "notes" },
						};
					},
					async listResourceTemplates() {
						return { resourceTemplates: [] };
					},
				};
			}
			return {
				serverId: "docs",
				transportKind: "stdio",
				async connect() {
					return {
						protocol_version: "fixture",
						server_info: { server_id: "docs" },
						capabilities: { tools: true },
					};
				},
				async disconnect() {
					docsDisconnectCount += 1;
					result.resolve({
						ok: false,
						code: "mcp_server_stopped",
						message: "MCP server stopped during scoped Flow cleanup.",
						structured: { server_id: "docs" },
					});
					return {
						kind: "mcp_disconnect",
						transport_kind: "stdio",
						status: "closed",
					};
				},
				async listTools() {
					return {
						tools: [
							{
								name: "slow",
								description: "Slow MCP tool for scoped Flow cleanup.",
								inputSchema: {
									type: "object",
									additionalProperties: true,
								},
							},
						],
					};
				},
				async callTool(ignoredInput: McpCallToolInput) {
					started.resolve(undefined);
					return result.promise;
				},
				async listResources() {
					return { resources: [] };
				},
				async readResource() {
					return {
						ok: false,
						code: "mcp_resource_not_found",
						message: "Docs fixture has no resources.",
						structured: { server_id: "docs" },
					};
				},
				async listResourceTemplates() {
					return { resourceTemplates: [] };
				},
			};
		},
	};
	return {
		factory,
		started,
		docsDisconnects() {
			return docsDisconnectCount;
		},
	};
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}
