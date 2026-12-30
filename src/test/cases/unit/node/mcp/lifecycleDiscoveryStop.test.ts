import { describe, expect, it } from "vitest";

import {
	type McpClientFactory,
	type McpEventDraft,
	createLifecycleMcpManager,
} from "../../../../../mcp";

describe("mcp: lifecycle discovery and stop", () => {
	it("retries transient discovery failures before completing the catalog", async () => {
		let connectAttempts = 0;
		let listToolAttempts = 0;
		let disconnects = 0;
		const delays: number[] = [];
		const emitted: McpEventDraft[] = [];
		const clientFactory: McpClientFactory = {
			createClient(config) {
				return {
					serverId: config.server_id,
					transportKind: "stdio",
					async connect() {
						connectAttempts += 1;
						return { protocol_version: "fixture" };
					},
					async disconnect() {
						disconnects += 1;
					},
					async listTools() {
						listToolAttempts += 1;
						if (listToolAttempts === 1) {
							throw new Error("transient discovery failure");
						}
						return { tools: [{ name: "issues.search" }] };
					},
					async callTool() {
						return { ok: true, summary: "search complete" };
					},
					async listResources() {
						return { resources: [] };
					},
					async readResource() {
						return {
							ok: false,
							code: "unreachable",
							message: "unreachable",
						};
					},
					async listResourceTemplates() {
						return { resourceTemplates: [] };
					},
				};
			},
		};
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			sleep(delayMs) {
				delays.push(delayMs);
			},
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory,
			servers: [
				{
					server_id: "github",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: {
						retry: { max_attempts: 2, initial_delay_ms: 7 },
					},
				},
			],
		});

		await expect(manager.start()).resolves.toMatchObject({
			states: [{ server_id: "github", state: "ready" }],
			catalog: { tools: [{ tool_name: "issues.search" }] },
		});
		expect(connectAttempts).toBe(2);
		expect(listToolAttempts).toBe(2);
		expect(disconnects).toBe(1);
		expect(delays).toEqual([7]);
		expect(emitted.map((event) => event.event_type)).toEqual([
			"mcp.server.configured",
			"mcp.connection.started",
			"mcp.connection.ready",
			"mcp.discovery.started",
			"mcp.connection.started",
			"mcp.connection.ready",
			"mcp.discovery.started",
			"mcp.discovery.completed",
			"mcp.catalog.refreshed",
		]);
		expect(emitted.map((event) => event.event_type)).not.toContain(
			"mcp.discovery.failed",
		);
	});

	it("emits stop failure drafts and removes stale catalog facts", async () => {
		const clientFactory: McpClientFactory = {
			createClient(config) {
				return {
					serverId: config.server_id,
					transportKind: "stdio",
					async connect() {
						return { protocol_version: "fixture" };
					},
					async disconnect() {
						throw new Error("disconnect failed");
					},
					async listTools() {
						return {
							tools: [{ name: "issues.search" }],
						};
					},
					async callTool() {
						return { ok: true, summary: "unreachable" };
					},
					async listResources() {
						return { resources: [] };
					},
					async readResource() {
						return {
							ok: false,
							code: "unreachable",
							message: "unreachable",
						};
					},
					async listResourceTemplates() {
						return { resourceTemplates: [] };
					},
				};
			},
		};
		const emitted: McpEventDraft[] = [];
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory,
			servers: [{ server_id: "github", transport: { kind: "stdio", command: "never-executed" } }],
		});

		await manager.start();
		emitted.length = 0;

		await expect(manager.stop({ server_id: "github" })).resolves.toMatchObject({
			states: [
				{
					server_id: "github",
					state: "failed",
					last_error: { message: "disconnect failed" },
				},
			],
		});
		expect(manager.getCatalogSnapshot().tools).toEqual([]);
		expect(emitted.map((event) => event.event_type)).toEqual([
			"mcp.connection.failed",
			"mcp.catalog.refreshed",
		]);
		expect(emitted[0]).toMatchObject({
			payload: {
				server_id: "github",
				phase: "stop",
				error: { message: "disconnect failed" },
			},
		});
	});

	it("sanitizes retryable Flow cleanup failures and retains the client for one later stop", async () => {
		const rawFailure =
			"RAW_MCP_PROVIDER_PROMPT disconnect /Users/private/nimblings/secret.json";
		let createClientCalls = 0;
		let disconnectCalls = 0;
		const emitted: McpEventDraft[] = [];
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory: {
				createClient(config) {
					createClientCalls += 1;
					return {
						serverId: config.server_id,
						transportKind: "stdio",
						async connect() {
							return { protocol_version: "fixture" };
						},
						async disconnect() {
							disconnectCalls += 1;
							if (disconnectCalls === 1) throw new Error(rawFailure);
							return {
								kind: "mcp_disconnect",
								transport_kind: "stdio",
								status: "closed",
							} as const;
						},
						async listTools() {
							return { tools: [{ name: "issues.search" }] };
						},
						async callTool() {
							return { ok: true, summary: "unreachable" };
						},
						async listResources() {
							return { resources: [] };
						},
						async readResource() {
							return {
								ok: false,
								code: "unreachable",
								message: "unreachable",
							} as const;
						},
						async listResourceTemplates() {
							return { resourceTemplates: [] };
						},
					};
				},
			},
			servers: [{ server_id: "github", transport: { kind: "stdio", command: "never-executed" } }],
		});

		await manager.start();
		emitted.length = 0;

		const first = await manager.stop({
			server_id: "github",
			failure_mode: "retryable_flow_cleanup",
		});
		expect(first).toMatchObject({
			states: [
				{
					server_id: "github",
					state: "failed",
					last_error: {
						code: "mcp_flow_cleanup_stop_failed",
						message: "MCP runtime cleanup failed and requires retry.",
					},
				},
			],
		});
		expect(disconnectCalls).toBe(1);
		expect(createClientCalls).toBe(1);
		expect(manager.getCatalogSnapshot().tools).toEqual([]);
		expect(
			emitted.find((event) => event.event_type === "mcp.connection.failed"),
		).toMatchObject({
			payload: {
				phase: "stop",
				error: {
					code: "mcp_flow_cleanup_stop_failed",
					message: "MCP runtime cleanup failed and requires retry.",
				},
			},
		});
		expect(
			JSON.stringify({
				first,
				emitted,
				states: manager.getServerStates(),
				lifecycle: manager.getLifecycleEvents(),
			}),
		).not.toContain(rawFailure);

		await expect(
			manager.stop({
				server_id: "github",
				failure_mode: "retryable_flow_cleanup",
			}),
		).resolves.toMatchObject({
			states: [{ server_id: "github", state: "stopped" }],
		});
		expect(disconnectCalls).toBe(2);
		expect(createClientCalls).toBe(1);
		expect(manager.getServerStates()[0]?.last_error).toBeUndefined();
	});

	it("emits bounded stop result facts when disconnect returns process evidence", async () => {
		const emitted: McpEventDraft[] = [];
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory: {
				createClient(config) {
					return {
						serverId: config.server_id,
						transportKind: "stdio",
						async connect() {
							return { protocol_version: "fixture" };
						},
						async disconnect() {
							return {
								kind: "mcp_disconnect",
								transport_kind: "stdio",
								status: "killed",
								pid: 12345,
								stop_signal: "SIGTERM",
								escalated: true,
								exit_code: null,
								signal: "SIGKILL",
								duration_ms: 4005,
							} as const;
						},
						async listTools() {
							return { tools: [{ name: "issues.search" }] };
						},
						async callTool() {
							return { ok: true, summary: "unreachable" };
						},
						async listResources() {
							return { resources: [] };
						},
						async readResource() {
							return {
								ok: false,
								code: "unreachable",
								message: "unreachable",
							};
						},
						async listResourceTemplates() {
							return { resourceTemplates: [] };
						},
					};
				},
			},
			servers: [
				{
					server_id: "github",
					transport: { kind: "stdio", command: "fixture" },
				},
			],
		});

		await manager.start();
		emitted.length = 0;

		await expect(manager.stop({ server_id: "github" })).resolves.toMatchObject({
			states: [{ server_id: "github", state: "stopped" }],
		});
		expect(
			emitted.find((event) => event.event_type === "mcp.connection.stopped"),
		).toMatchObject({
			payload: {
				server_id: "github",
				stop_result: {
					status: "killed",
					stop_signal: "SIGTERM",
					escalated: true,
					signal: "SIGKILL",
				},
			},
		});
	});

	it("marks discovery failures as unavailable without exposing stale tools", async () => {
		const clientFactory: McpClientFactory = {
			createClient(config) {
				return {
					serverId: config.server_id,
					transportKind: "stdio",
					async connect() {
						return { protocol_version: "fixture" };
					},
					async disconnect() {},
					async listTools() {
						throw new Error("discovery failed");
					},
					async callTool() {
						return { ok: true, summary: "unreachable" };
					},
					async listResources() {
						return { resources: [] };
					},
					async readResource() {
						return {
							ok: false,
							code: "unreachable",
							message: "unreachable",
						};
					},
					async listResourceTemplates() {
						return { resourceTemplates: [] };
					},
				};
			},
		};
		const emitted: McpEventDraft[] = [];
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory,
			servers: [{ server_id: "broken", transport: { kind: "stdio", command: "never-executed" } }],
		});

		await expect(manager.start()).resolves.toMatchObject({
			states: [
				{
					server_id: "broken",
					state: "failed",
					last_error: { message: "discovery failed" },
				},
			],
			catalog: { tools: [] },
		});
		await expect(
			manager.executeTool({
				server_id: "broken",
				tool_name: "search",
				arguments_json: {},
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_server_unavailable",
			structured: { state: "failed" },
		});
		expect(manager.getLifecycleEvents().map((event) => event.kind)).toContain(
			"mcp.connection.failed",
		);
		expect(emitted.map((event) => event.event_type)).toEqual([
			"mcp.server.configured",
			"mcp.connection.started",
			"mcp.connection.ready",
			"mcp.discovery.started",
			"mcp.discovery.failed",
			"mcp.connection.failed",
			"mcp.catalog.refreshed",
		]);
		expect(
			emitted.find((event) => event.event_type === "mcp.connection.failed"),
		).toMatchObject({
			payload: {
				server_id: "broken",
				phase: "discover",
				error: { message: "discovery failed" },
			},
		});
	});

	it("keeps tools ready when optional resources or resource templates discovery returns method-not-found", async () => {
		const clientFactory: McpClientFactory = {
			createClient(config) {
				return {
					serverId: config.server_id,
					transportKind: "streamable_http",
					async connect() {
						return { protocol_version: "2025-11-25" };
					},
					async disconnect() {},
					async listTools() {
						return {
							tools: [{ name: "read_wiki_structure", description: "Read wiki" }],
						};
					},
					async callTool() {
						return { ok: true, summary: "wiki loaded" };
					},
					async listResources() {
						throw Object.assign(new Error("MCP error -32601: Method not found"), {
							code: -32601,
						});
					},
					async readResource() {
						return {
							ok: false,
							code: "mcp_resources_unsupported",
							message: "Unsupported",
						};
					},
					async listResourceTemplates() {
						throw new Error("resources/templates/list is not supported");
					},
				};
			},
		};
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			clientFactory,
			servers: [
				{
					server_id: "deepwiki",
					transport: {
						kind: "streamable_http",
						url: "https://mcp.deepwiki.com/mcp",
					},
				},
			],
		});

		const started = await manager.start();
		expect(started.states).toMatchObject([
			{ server_id: "deepwiki", state: "ready" },
		]);
		expect(started.catalog.tools.map((tool) => tool.tool_name)).toEqual([
			"read_wiki_structure",
		]);
		expect(started.catalog.resources).toEqual([]);
		expect(started.catalog.resourceTemplates).toEqual([]);
	});
});
