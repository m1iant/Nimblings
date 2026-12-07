import { describe, expect, it } from "vitest";

import {
	type ExecuteMcpToolInput,
	type McpClientFactory,
	type McpEventDraft,
	createLifecycleMcpManager,
} from "../../../../../mcp";
import { createFixtureMcpClientFactory } from "../../../../support/fakes/mcpFixtureClient";

describe("mcp: lifecycle connect", () => {
	it("discovers the fixture catalog and forwards raw calls through the lifecycle manager", async () => {
		const calls: ExecuteMcpToolInput[] = [];
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			servers: [{ server_id: "github", transport: { kind: "stdio", command: "never-executed" } }],
			clientFactory: createFixtureMcpClientFactory({
				servers: [
					{
						server_id: "github",
						tools: [
							{
								tool_name: "issues.search",
								description: "Search GitHub issues.",
								input_schema: {
									type: "object",
									properties: { q: { type: "string" } },
									additionalProperties: false,
								},
								result(input) {
									calls.push(input);
									return {
										ok: true,
										summary: "Found 1 issue.",
										structured: {
											kind: "mcp.fixture_result",
											query: (input.arguments_json as { q?: string }).q ?? "",
										},
										content: [
											{
												role: "mcp.tool.result.items",
												value: [{ number: 1, title: "Bug" }],
												mime: "application/json",
												field: "items_ref",
											},
										],
									};
								},
							},
						],
						resources: [
							{ uri: "repo://readme", mime: "text/plain", content: "README" },
						],
						resourceTemplates: [{ uri_template: "repo://{path}" }],
					},
				],
			}),
		});

		try {
			await manager.start();
			expect(manager.getCatalogSnapshot()).toStrictEqual({
				generated_at: "2026-05-17T00:00:00.000Z",
				tools: [
					{
						server_id: "github",
						tool_name: "issues.search",
						display_name: undefined,
						description: "Search GitHub issues.",
						input_schema: {
							type: "object",
							properties: { q: { type: "string" } },
							additionalProperties: false,
						},
						enabled: true,
						read_only: true,
						spec_hash:
							"mcp:github.issues.search_2026-05-17T00:00:00.000Z:lifecycle",
					},
				],
				resources: [
					{
						server_id: "github",
						uri: "repo://readme",
						name: undefined,
						description: undefined,
						mime: "text/plain",
						metadata: undefined,
					},
				],
				resourceTemplates: [
					{
						server_id: "github",
						uri_template: "repo://{path}",
						name: undefined,
						description: undefined,
						mime: undefined,
						metadata: undefined,
					},
				],
			});

			await expect(
				manager.executeTool({
					server_id: "github",
					tool_name: "issues.search",
					arguments_json: { q: "bug" },
				}),
			).resolves.toStrictEqual({
				ok: true,
				summary: "Found 1 issue.",
				modelText: undefined,
				uiText: undefined,
				structured: { kind: "mcp.fixture_result", query: "bug" },
				content: [
					{
						role: "mcp.tool.result.items",
						value: [{ number: 1, title: "Bug" }],
						mime: "application/json",
						field: "items_ref",
					},
				],
			});
			expect(calls).toStrictEqual([
				{
					server_id: "github",
					tool_name: "issues.search",
					arguments_json: { q: "bug" },
					provenance: undefined,
				},
			]);
			await expect(
				manager.readResource({ server_id: "github", uri: "repo://readme" }),
			).resolves.toMatchObject({
				ok: true,
				content: { value: "README" },
			});
		} finally {
			await manager.stop();
		}
	});

	it("returns missing-server and configuration-disabled tool failures through the lifecycle manager", async () => {
		const manager = createLifecycleMcpManager({
			servers: [
				{
					server_id: "github",
					transport: { kind: "stdio", command: "never-executed" },
					tool_deny: ["disabled"],
				},
			],
			clientFactory: createFixtureMcpClientFactory({
				servers: [
					{
						server_id: "github",
						tools: [
							{
								tool_name: "disabled",
								result: { ok: true, summary: "unexpected execution" },
							},
						],
					},
				],
			}),
		});

		try {
			await manager.start();
			await expect(
				manager.executeTool({
					server_id: "missing",
					tool_name: "search",
					arguments_json: {},
				}),
			).resolves.toStrictEqual({
				ok: false,
				code: "mcp_server_not_found",
				message: "MCP server missing is not configured.",
				structured: { server_id: "missing" },
			});
			await expect(
				manager.executeTool({
					server_id: "github",
					tool_name: "disabled",
					arguments_json: {},
				}),
			).resolves.toStrictEqual({
				ok: false,
				code: "mcp_tool_disabled",
				message: "MCP tool github.disabled is disabled.",
				structured: { server_id: "github", tool_name: "disabled" },
			});
		} finally {
			await manager.stop();
		}
	});

	it("starts fixture clients through a deterministic lifecycle boundary", async () => {
		const clientFactory = createFixtureMcpClientFactory({
			servers: [
				{
					server_id: "github",
					tools: [
						{
							tool_name: "issues.search",
							result: { ok: true, summary: "search complete" },
						},
						{
							tool_name: "issues.delete",
							result: { ok: true, summary: "delete complete" },
						},
					],
				},
				{
					server_id: "manual",
					resources: [
						{
							uri: "repo://manual",
							mime: "text/plain",
							content: "manual resource",
						},
					],
				},
			],
		});
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			clientFactory,
			servers: [
				{
					server_id: "github",
					transport: { kind: "stdio", command: "never-executed" },
					tool_deny: ["issues.delete"],
				},
				{
					server_id: "manual",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: { auto_start: false },
				},
				{
					server_id: "disabled",
					enabled: false,
					transport: { kind: "stdio", command: "never-executed" },
				},
			],
		});

		await expect(manager.start()).resolves.toMatchObject({
			states: [
				{ server_id: "disabled", state: "disabled" },
				{ server_id: "github", state: "ready" },
				{ server_id: "manual", state: "configured" },
			],
			catalog: {
				tools: [
					{ server_id: "github", tool_name: "issues.delete", enabled: false },
					{ server_id: "github", tool_name: "issues.search", enabled: true },
				],
			},
		});

		await expect(
			manager.executeTool({
				server_id: "github",
				tool_name: "issues.search",
				arguments_json: {},
			}),
		).resolves.toMatchObject({ ok: true, summary: "search complete" });
		await expect(
			manager.executeTool({
				server_id: "github",
				tool_name: "issues.delete",
				arguments_json: {},
			}),
		).resolves.toMatchObject({ ok: false, code: "mcp_tool_disabled" });
		await expect(
			manager.executeTool({
				server_id: "manual",
				tool_name: "any",
				arguments_json: {},
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_server_unavailable",
			structured: { state: "configured" },
		});

		await manager.refreshDiscovery({ server_id: "manual" });
		await expect(
			manager.readResource({ server_id: "manual", uri: "repo://manual" }),
		).resolves.toMatchObject({
			ok: true,
			content: { value: "manual resource" },
		});

		await manager.stop({ server_id: "github" });
		expect(manager.getCatalogSnapshot().tools).toEqual([]);
		await expect(
			manager.executeTool({
				server_id: "github",
				tool_name: "issues.search",
				arguments_json: {},
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_server_unavailable",
			structured: { state: "stopped" },
		});
		expect(manager.getLifecycleEvents().map((event) => event.kind)).toContain(
			"mcp.discovery.completed",
		);
		expect(manager.getLifecycleEvents().map((event) => event.kind)).toContain(
			"mcp.connection.stopped",
		);
	});

	it("retries transient connection failures before marking a server failed", async () => {
		let connectAttempts = 0;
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
						if (connectAttempts === 1) {
							throw new Error("transient connect failure");
						}
						return { protocol_version: "fixture" };
					},
					async disconnect() {
						disconnects += 1;
					},
					async listTools() {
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
						retry: { max_attempts: 2, initial_delay_ms: 25 },
					},
				},
			],
		});

		await expect(manager.start()).resolves.toMatchObject({
			states: [{ server_id: "github", state: "ready" }],
			catalog: { tools: [{ tool_name: "issues.search" }] },
		});
		expect(connectAttempts).toBe(2);
		expect(disconnects).toBe(1);
		expect(delays).toEqual([25]);
		expect(emitted.map((event) => event.event_type)).toEqual([
			"mcp.server.configured",
			"mcp.connection.started",
			"mcp.connection.started",
			"mcp.connection.ready",
			"mcp.discovery.started",
			"mcp.discovery.completed",
			"mcp.catalog.refreshed",
		]);
		expect(emitted.map((event) => event.event_type)).not.toContain(
			"mcp.connection.failed",
		);
	});

	it("marks retry-exhausted connection attempts failed once", async () => {
		let connectAttempts = 0;
		const delays: number[] = [];
		const emitted: McpEventDraft[] = [];
		const clientFactory: McpClientFactory = {
			createClient(config) {
				return {
					serverId: config.server_id,
					transportKind: "stdio",
					async connect() {
						connectAttempts += 1;
						throw new Error(`connect failed ${connectAttempts}`);
					},
					async disconnect() {},
					async listTools() {
						return { tools: [] };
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
					server_id: "broken",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: {
						retry: { max_attempts: 2, initial_delay_ms: 5 },
					},
				},
			],
		});

		await expect(manager.start()).resolves.toMatchObject({
			states: [
				{
					server_id: "broken",
					state: "failed",
					last_error: { message: "connect failed 2" },
				},
			],
			catalog: { tools: [] },
		});
		expect(connectAttempts).toBe(2);
		expect(delays).toEqual([5]);
		expect(emitted.map((event) => event.event_type)).toEqual([
			"mcp.server.configured",
			"mcp.connection.started",
			"mcp.connection.started",
			"mcp.connection.failed",
			"mcp.catalog.refreshed",
		]);
		expect(
			emitted.filter((event) => event.event_type === "mcp.connection.failed"),
		).toHaveLength(1);
	});
});
