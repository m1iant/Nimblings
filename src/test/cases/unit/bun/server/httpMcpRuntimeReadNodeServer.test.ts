import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	createConfiguredMcpAppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	type McpClientFactory,
	type McpProtocolClient,
} from "../../../../../mcp";
import {
	type FixtureMcpServer,
	type FixtureMcpTool,
	createFixtureMcpClientFactory,
} from "../../../../support/fakes/mcpFixtureClient";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Node HTTP MCP runtime read adapter", () => {
	it("serves configured MCP runtime catalog metadata without raw schemas or resource bodies", async () => {
		const db = await openTempSessionDb();
		const context = await createMcpHttpContext({
			db,
			idPrefix: "http-mcp-runtime-read",
			now: "2026-05-23T10:10:00.000Z",
		});
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const catalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			const resourceRead = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/resources/${encodeURIComponent("docs://readme")}`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/mcp-runtime`,
			);

			expect(catalog.statusCode).toBe(200);
			expect(catalog.body).toMatchObject({
				kind: "mcp_runtime_catalog",
				session_id: "session_app_server",
			});
			const body = catalog.body as McpRuntimeCatalogBody;
			expect(body.servers).toContainEqual(
				expect.objectContaining({
					server_id: "docs",
					enabled: true,
					transport_kind: "stdio",
					state: "ready",
				}),
			);
			expect(body.tools).toContainEqual(
				expect.objectContaining({
					tool_id: "mcp:docs.summarize",
					input_schema: expect.objectContaining({
						value_kind: "object",
						keys: expect.arrayContaining(["properties", "type"]),
					}),
				}),
			);
			expect(body.resources).toContainEqual(
				expect.objectContaining({
					server_id: "docs",
					uri: "docs://readme",
					metadata: expect.objectContaining({
						value_kind: "object",
						keys: ["category", "visibility"],
					}),
				}),
			);
			expect(body.resource_templates).toContainEqual(
				expect.objectContaining({
					uri_template: "docs://{slug}",
					metadata: expect.objectContaining({
						value_kind: "object",
						keys: ["template_kind", "visibility"],
					}),
				}),
			);
			expect(body.executable_tools).toContainEqual(
				expect.objectContaining({
					tool_id: "mcp:docs.summarize",
					input_schema: expect.objectContaining({
						value_kind: "object",
						keys: expect.arrayContaining(["properties", "type"]),
					}),
				}),
			);
			const serialized = JSON.stringify(catalog.body);
			expectMcpRuntimeReadRedacted(serialized, db);

			expect(resourceRead.statusCode).toBe(404);
			expect(resourceRead.body).toMatchObject({
				status: "not_found",
				code: "route_not_found",
				path: `/sessions/session_app_server/mcp-runtime/resources/${encodeURIComponent("docs://readme")}`,
			});
			expectMcpRuntimeReadRedacted(JSON.stringify(resourceRead.body), db);

			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
			});
			expectMcpRuntimeReadRedacted(JSON.stringify(wrongSession.body), db);
		} finally {
			await listener.close();
		}
	});

	it("serves unconfigured MCP runtime routes through the real Node HTTP listener as redacted 503s", async () => {
		const db = await openTempSessionDb();
		const context = { sessionId: "session_app_server" } as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const catalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			const refresh = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http_unconfigured_refresh",
						payload: {
							server_id: "HTTP_MCP_UNCONFIGURED_REFRESH_SECRET",
							allow_while_active_flow_runs: true,
						},
					}),
				},
			);
			const reconnect = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/reconnect`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http_unconfigured_reconnect",
						payload: {
							server_id: "HTTP_MCP_UNCONFIGURED_RECONNECT_SECRET",
							allow_while_active_flow_runs: true,
						},
					}),
				},
			);
			const stop = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/stop`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http_unconfigured_stop",
						payload: {
							requested_by: {
								actor_id: "actor_captain",
								conversation_id:
									"HTTP_MCP_UNCONFIGURED_STOP_CONVERSATION_SECRET",
								turn_id: "turn_mcp_unconfigured_stop",
							},
						},
					}),
				},
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/mcp-runtime`,
			);

			for (const response of [catalog, refresh, reconnect, stop]) {
				expect(response.statusCode).toBe(503);
				expect(response.body).toMatchObject({
					status: "unavailable",
					session_id: "session_app_server",
					code: "mcp_runtime_not_configured",
				});
			}
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});

			const serialized = JSON.stringify({
				catalog: catalog.body,
				refresh: refresh.body,
				reconnect: reconnect.body,
				stop: stop.body,
				wrongSession: wrongSession.body,
			});
			expectMcpRuntimeReadRedacted(serialized, db);
			expect(serialized).not.toContain("HTTP_MCP_UNCONFIGURED");
		} finally {
			await listener.close();
		}
	});

	it("stops configured MCP runtime through the real Node HTTP listener", async () => {
		const db = await openTempSessionDb();
		const context = await createMcpHttpContext({
			db,
			idPrefix: "http-mcp-runtime-stop",
			now: "2026-05-23T10:11:00.000Z",
		});
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const stopBody = {
				client_command_id: "client_command_mcp_http_stop",
				payload: {
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_mcp_http_stop",
						turn_id: "turn_mcp_http_stop",
					},
				},
			};
			const stopped = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/stop`,
				{
					method: "POST",
					body: JSON.stringify(stopBody),
				},
			);

			expect(stopped.statusCode).toBe(200);
			expect(stopped.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_stop",
				command_type: "mcp.runtime.stop",
				read_model_hint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			});

			const stoppedRetry = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/stop`,
				{
					method: "POST",
					body: JSON.stringify(stopBody),
				},
			);
			expect(stoppedRetry.statusCode).toBe(200);
			expect(stoppedRetry.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_stop",
				command_type: "mcp.runtime.stop",
				read_model_hint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			});

			const stoppedConflict = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/stop`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http_stop",
						payload: {
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_mcp_http_stop_conflict",
								turn_id: "turn_mcp_http_stop",
							},
						},
					}),
				},
			);
			expect(stoppedConflict.statusCode).toBe(200);
			expect(stoppedConflict.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_stop",
				command_type: "mcp.runtime.stop",
			});

			const catalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			expect(catalog.statusCode).toBe(200);
			expect(catalog.body).toMatchObject({
				kind: "mcp_runtime_catalog",
				servers: [
					expect.objectContaining({ server_id: "docs", state: "stopped" }),
				],
				executable_tools: [],
			});
			expectMcpRuntimeReadRedacted(
				JSON.stringify({
					stopped: stopped.body,
					stoppedRetry: stoppedRetry.body,
					stoppedConflict: stoppedConflict.body,
					catalog: catalog.body,
				}),
				db,
			);
		} finally {
			await listener.close();
		}
	});

	it("refreshes configured MCP runtime through the real Node HTTP listener", async () => {
		const db = await openTempSessionDb();
		let tools = [summarizeFixtureTool()];
		const context = await createMcpHttpContext({
			db,
			idPrefix: "http-mcp-runtime-refresh",
			now: "2026-05-23T10:12:00.000Z",
			fixtureServer: dynamicFixtureMcpServer(() => tools),
		});
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const initialCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			expect(initialCatalog.statusCode).toBe(200);
			expect(initialCatalog.body).toMatchObject({
				executable_tools: [
					expect.objectContaining({ tool_id: "mcp:docs.summarize" }),
				],
			});

			tools = [translateFixtureTool()];
			const wrongSessionRefresh = await fetchJson(
				`${listener.url}/sessions/session_other/mcp-runtime/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http_refresh_wrong_session",
						payload: {
							server_id: "HTTP_MCP_REFRESH_WRONG_SERVER_SECRET",
							allow_while_active_flow_runs:
								"HTTP_MCP_REFRESH_WRONG_ALLOW_SECRET",
							requested_by: "HTTP_MCP_REFRESH_WRONG_REQUESTED_BY_SECRET",
						},
					}),
				},
			);
			expect(wrongSessionRefresh).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});
			const unchangedCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			expect(unchangedCatalog.statusCode).toBe(200);
			expect(unchangedCatalog.body).toMatchObject({
				executable_tools: [
					expect.objectContaining({ tool_id: "mcp:docs.summarize" }),
				],
			});
			const unchangedBody = unchangedCatalog.body as McpRuntimeCatalogBody;
			expect(
				hasToolId(unchangedBody.executable_tools, "mcp:docs.translate"),
			).toBe(false);

			const refreshBody = {
				client_command_id: "client_command_mcp_http_refresh",
				payload: {
					server_id: "docs",
					allow_while_active_flow_runs: true,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_mcp_http_refresh",
						turn_id: "turn_mcp_http_refresh",
					},
				},
			};
			const refreshed = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/refresh`,
				{
					method: "POST",
					body: JSON.stringify(refreshBody),
				},
			);

			expect(refreshed.statusCode).toBe(200);
			expect(refreshed.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_refresh",
				command_type: "mcp.runtime.refresh",
				read_model_hint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			});

			const refreshedCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			expect(refreshedCatalog.statusCode).toBe(200);
			expect(refreshedCatalog.body).toMatchObject({
				kind: "mcp_runtime_catalog",
				executable_tools: [
					expect.objectContaining({ tool_id: "mcp:docs.translate" }),
				],
			});
			const refreshedBody = refreshedCatalog.body as McpRuntimeCatalogBody;
			expect(
				hasToolId(refreshedBody.executable_tools, "mcp:docs.summarize"),
			).toBe(false);

			tools = [summarizeFixtureTool()];
			const refreshedRetry = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/refresh`,
				{
					method: "POST",
					body: JSON.stringify(refreshBody),
				},
			);
			expect(refreshedRetry.statusCode).toBe(200);
			expect(refreshedRetry.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_refresh",
				command_type: "mcp.runtime.refresh",
				read_model_hint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			});

			const refreshedConflict = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/refresh`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http_refresh",
						payload: {
							server_id: "docs",
							allow_while_active_flow_runs: false,
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_mcp_http_refresh",
								turn_id: "turn_mcp_http_refresh",
							},
						},
					}),
				},
			);
			expect(refreshedConflict.statusCode).toBe(200);
			expect(refreshedConflict.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_refresh",
				command_type: "mcp.runtime.refresh",
			});

			const retryCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			expect(retryCatalog.statusCode).toBe(200);
			const retryBody = retryCatalog.body as McpRuntimeCatalogBody;
			expect(hasToolId(retryBody.executable_tools, "mcp:docs.translate")).toBe(
				false,
			);
			expect(hasToolId(retryBody.executable_tools, "mcp:docs.summarize")).toBe(
				true,
			);
			expect(context.toolRuntimeManifest).toMatchObject({
				capabilities: expect.arrayContaining([
					expect.objectContaining({
						capability_id: "runtime.mcp.configured",
						status: "enabled",
						tool_ids: ["mcp:docs.summarize"],
						handler_count: 1,
					}),
				]),
			});

			const serialized = JSON.stringify({
				wrongSessionRefresh: wrongSessionRefresh.body,
				unchangedCatalog: unchangedCatalog.body,
				refreshed: refreshed.body,
				refreshedRetry: refreshedRetry.body,
				refreshedConflict: refreshedConflict.body,
				retryCatalog: retryCatalog.body,
				catalog: refreshedCatalog.body,
			});
			expectMcpRuntimeReadRedacted(serialized, db);
			expect(serialized).not.toContain("HTTP_MCP_REFRESH_WRONG");
			expect(serialized).not.toContain("invalid_server_id");
			expect(serialized).not.toContain("invalid_allow_while_active_flow_runs");
			expect(serialized).not.toContain("invalid_requested_by");
		} finally {
			await listener.close();
		}
	});

	it("reconnects failed configured MCP runtime through the real Node HTTP listener", async () => {
		const db = await openTempSessionDb();
		const recovering = createRecoveringMcpClientFactory();
		const context = await createMcpHttpContext({
			db,
			idPrefix: "http-mcp-runtime-reconnect",
			now: "2026-05-23T10:13:00.000Z",
			mcpClientFactory: recovering.factory,
			mcpServers: [
				{
					server_id: "docs",
					display_name: "Docs fixture",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: { reconnect_on_runtime_break: true },
				},
			],
		});
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const initialCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			expect(initialCatalog.statusCode).toBe(200);
			expect(initialCatalog.body).toMatchObject({
				kind: "mcp_runtime_catalog",
				servers: [
					expect.objectContaining({ server_id: "docs", state: "failed" }),
				],
				executable_tools: [],
			});
			expect(recovering.createClientCalls()).toEqual({ docs: 1 });

			const reconnectBody = {
				client_command_id: "client_command_mcp_http_reconnect",
				payload: {
					server_id: "docs",
					allow_while_active_flow_runs: true,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_mcp_http_reconnect",
						turn_id: "turn_mcp_http_reconnect",
					},
				},
			};
			const reconnected = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/reconnect`,
				{
					method: "POST",
					body: JSON.stringify(reconnectBody),
				},
			);

			expect(reconnected.statusCode).toBe(200);
			expect(reconnected.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_reconnect",
				command_type: "mcp.runtime.reconnect",
				read_model_hint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			});
			expect(recovering.createClientCalls()).toEqual({ docs: 2 });

			const reconnectedRetry = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/reconnect`,
				{
					method: "POST",
					body: JSON.stringify(reconnectBody),
				},
			);
			expect(reconnectedRetry.statusCode).toBe(200);
			expect(reconnectedRetry.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_reconnect",
				command_type: "mcp.runtime.reconnect",
				read_model_hint: {
					kind: "session_timeline",
					session_id: "session_app_server",
				},
			});
			expect(recovering.createClientCalls()).toEqual({ docs: 2 });

			const reconnectedConflict = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime/reconnect`,
				{
					method: "POST",
					body: JSON.stringify({
						client_command_id: "client_command_mcp_http_reconnect",
						payload: {
							server_id: "docs",
							allow_while_active_flow_runs: false,
							requested_by: {
								actor_id: "actor_captain",
								conversation_id: "conversation_mcp_http_reconnect",
								turn_id: "turn_mcp_http_reconnect",
							},
						},
					}),
				},
			);
			expect(reconnectedConflict.statusCode).toBe(200);
			expect(reconnectedConflict.body).toMatchObject({
				status: "completed",
				command_id: "client_command_mcp_http_reconnect",
				command_type: "mcp.runtime.reconnect",
			});
			expect(recovering.createClientCalls()).toEqual({ docs: 2 });

			const reconnectedCatalog = await fetchJson(
				`${listener.url}/sessions/session_app_server/mcp-runtime`,
			);
			expect(reconnectedCatalog.statusCode).toBe(200);
			expect(reconnectedCatalog.body).toMatchObject({
				kind: "mcp_runtime_catalog",
				servers: [
					expect.objectContaining({ server_id: "docs", state: "ready" }),
				],
				tools: [
					expect.objectContaining({
						tool_id: "mcp:docs.summarize",
						tool_name: "summarize",
					}),
				],
				executable_tools: [
					expect.objectContaining({ tool_id: "mcp:docs.summarize" }),
				],
			});
			expect(context.toolRuntimeManifest).toMatchObject({
				capabilities: expect.arrayContaining([
					expect.objectContaining({
						capability_id: "runtime.mcp.configured",
						status: "enabled",
						tool_ids: ["mcp:docs.summarize"],
						handler_count: 1,
					}),
				]),
			});

			const serialized = JSON.stringify({
				reconnected: reconnected.body,
				reconnectedRetry: reconnectedRetry.body,
				reconnectedConflict: reconnectedConflict.body,
				catalog: reconnectedCatalog.body,
			});
			expectMcpRuntimeReadRedacted(serialized, db);
		} finally {
			await listener.close();
		}
	});
});

async function createMcpHttpContext(input: {
	db: Awaited<ReturnType<typeof openTempSessionDb>>;
	idPrefix: string;
	now: string;
	fixtureServer?: FixtureMcpServer;
	mcpClientFactory?: McpClientFactory;
	mcpServers?: Parameters<
		typeof createConfiguredMcpAppServerContext
	>[0]["mcpServers"];
}) {
	const clock = createDeterministicClock(input.now);
	return createConfiguredMcpAppServerContext({
		sessionId: "session_app_server",
		db: input.db,
		ids: createDeterministicIdSource(input.idPrefix),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new FakeProviderAdapter({ scripts: [] }),
		mcpServers: input.mcpServers ?? [
			{
				server_id: "docs",
				display_name: "Docs fixture",
				transport: { kind: "stdio", command: "never-executed" },
			},
		],
		mcpClientFactory:
			input.mcpClientFactory ??
			createFixtureMcpClientFactory({
				servers: [input.fixtureServer ?? fixtureMcpServer()],
			}),
	});
}

function fixtureMcpServer(): FixtureMcpServer {
	return {
		server_id: "docs",
		display_name: "Docs fixture",
		tools: [
			{
				tool_name: "summarize",
				description: "Summarize docs.",
				input_schema: {
					type: "object",
					description: "secret-mcp-schema-token",
					properties: { topic: { type: "string" } },
					required: ["topic"],
					additionalProperties: false,
				},
				result: {
					ok: true,
					summary: "Summarized docs.",
					modelText: "MCP docs summary is ready.",
				},
			},
		],
		resources: [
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
		],
		resourceTemplates: [
			{
				uri_template: "docs://{slug}",
				name: "Doc by slug",
				mime: "text/plain",
				metadata: {
					template_kind: "lookup",
					visibility: "secret-mcp-template-metadata-token",
				},
			},
		],
	};
}

function dynamicFixtureMcpServer(
	getTools: () => readonly FixtureMcpTool[],
): FixtureMcpServer {
	const base = fixtureMcpServer();
	return {
		...base,
		get tools() {
			return getTools();
		},
	};
}

function summarizeFixtureTool(): FixtureMcpTool {
	return {
		tool_name: "summarize",
		description: "Summarize docs.",
		input_schema: {
			type: "object",
			description: "secret-mcp-schema-token",
			properties: { topic: { type: "string" } },
			required: ["topic"],
			additionalProperties: false,
		},
		result: {
			ok: true,
			summary: "Summarized docs.",
			modelText: "MCP docs summary is ready.",
		},
	};
}

function translateFixtureTool(): FixtureMcpTool {
	return {
		tool_name: "translate",
		description: "Translate refreshed docs.",
		input_schema: {
			type: "object",
			description: "secret-mcp-refreshed-schema-token",
			properties: { text: { type: "string" } },
			required: ["text"],
			additionalProperties: false,
		},
		result: {
			ok: true,
			summary: "Translated docs.",
			modelText: "MCP translation is ready.",
		},
	};
}

type McpRuntimeCatalogBody = {
	servers: unknown[];
	tools: unknown[];
	resources: unknown[];
	resource_templates: unknown[];
	executable_tools: unknown[];
};

function hasToolId(tools: unknown[], toolId: string): boolean {
	return tools.some(
		(tool) =>
			typeof tool === "object" &&
			tool !== null &&
			"tool_id" in tool &&
			tool.tool_id === toolId,
	);
}

function expectMcpRuntimeReadRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"secret-mcp-schema-token",
		"secret-mcp-refreshed-schema-token",
		"secret-mcp-reconnect-schema-token",
		"secret-mcp-resource-metadata-token",
		"secret-mcp-template-metadata-token",
		"Public MCP README.",
		"MCP docs summary is ready.",
		"MCP translation is ready.",
		"Reconnected docs summary is ready.",
		"input_schema_json",
		"metadata_json",
		"discovery_json",
		"policy_json",
		"server_info_json",
		"capabilities_json",
		"last_error_json",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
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
							description: "secret-mcp-reconnect-schema-token",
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

async function fetchJson(
	url: string,
	init?: RequestInit,
): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url, init);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}
