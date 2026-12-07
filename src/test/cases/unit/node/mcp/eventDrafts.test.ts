import { describe, expect, it } from "vitest";

import {
	type McpEventDraft,
	createLifecycleMcpManager,
	mcpEventModule,
} from "../../../../../mcp";
import { createFixtureMcpClientFactory } from "../../../../support/fakes/mcpFixtureClient";

describe("mcp: event drafts", () => {
	it("exports strict public MCP event schemas without storage coupling", () => {
		expect(mcpEventModule.component).toBe("mcp");
		expect(mcpEventModule.events.map((event) => event.event_type)).toEqual([
			"mcp.server.configured",
			"mcp.server.disabled",
			"mcp.connection.started",
			"mcp.connection.ready",
			"mcp.connection.failed",
			"mcp.connection.stopped",
			"mcp.discovery.started",
			"mcp.discovery.completed",
			"mcp.discovery.failed",
			"mcp.catalog.refreshed",
			"mcp.resource.read",
			"mcp.resource.denied",
		]);

		const configured = mcpEventModule.events.find(
			(event) => event.event_type === "mcp.server.configured",
		);
		expect(
			configured?.payload_schema.safeParse({
				server_id: "github",
				enabled: true,
				transport_kind: "stdio",
				unexpected: true,
			}).success,
		).toBe(false);
	});

	it("emits deterministic MCP lifecycle and catalog event drafts through an injected sink", async () => {
		const emitted: McpEventDraft[] = [];
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory: createFixtureMcpClientFactory({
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
						resources: [
							{
								uri: "repo://readme",
								mime: "text/plain",
								content: "README",
							},
						],
						resourceTemplates: [{ uri_template: "repo://{path}" }],
					},
				],
			}),
			servers: [
				{
					server_id: "github",
					transport: { kind: "stdio", command: "never-executed" },
					tool_deny: ["issues.delete"],
				},
			],
		});

		await manager.start({ event_provenance: { actor_id: "actor-captain" } });

		expect(emitted.map((event) => event.event_type)).toEqual([
			"mcp.server.configured",
			"mcp.connection.started",
			"mcp.connection.ready",
			"mcp.discovery.started",
			"mcp.discovery.completed",
			"mcp.catalog.refreshed",
		]);
		expect(emitted[0]).toMatchObject({
			component: "mcp",
			payload_schema_version: 1,
			occurred_at: "2026-05-17T00:00:00.000Z",
			actor_id: "actor-captain",
		});
		expect(
			emitted.find((event) => event.event_type === "mcp.discovery.completed"),
		).toMatchObject({
			payload: {
				server_id: "github",
				counts: {
					tool_count: 2,
					enabled_tool_count: 1,
					disabled_tool_count: 1,
					resource_count: 1,
					resource_template_count: 1,
				},
				tools: [
					{
						server_id: "github",
						tool_name: "issues.delete",
						tool_id: "mcp:github.issues.delete",
						enabled: false,
					},
					{
						server_id: "github",
						tool_name: "issues.search",
						tool_id: "mcp:github.issues.search",
						enabled: true,
					},
				],
				resources: [{ server_id: "github", uri: "repo://readme" }],
				resource_templates: [
					{ server_id: "github", uri_template: "repo://{path}" },
				],
			},
		});
		expect(
			emitted.find((event) => event.event_type === "mcp.catalog.refreshed"),
		).toMatchObject({
			payload: {
				reason: "start",
				catalog: {
					counts: {
						tool_count: 2,
						enabled_tool_count: 1,
						disabled_tool_count: 1,
						resource_count: 1,
						resource_template_count: 1,
					},
				},
			},
		});

		await manager.refreshDiscovery({ server_id: "github" });
		await manager.stop({ server_id: "github" });

		expect(
			emitted.filter((event) => event.event_type === "mcp.server.configured"),
		).toHaveLength(1);
		expect(emitted.map((event) => event.event_type)).toContain(
			"mcp.connection.stopped",
		);
		expect(
			emitted
				.filter((event) => event.event_type === "mcp.catalog.refreshed")
				.map((event) => event.payload.reason),
		).toEqual(["start", "refresh", "stop"]);
	});

	it("emits resource read and denied events with injected content refs", async () => {
		const emitted: McpEventDraft[] = [];
		const contentWrites: unknown[] = [];
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-17T00:00:00.000Z",
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			resourceContentWriter: {
				writeResourceContent(input) {
					contentWrites.push(input);
					return {
						content_id: "content_fixture_readme",
						role: input.content.role,
					};
				},
			},
			clientFactory: createFixtureMcpClientFactory({
				servers: [
					{
						server_id: "github",
						resources: [
							{
								uri: "repo://readme",
								mime: "text/plain",
								content: "README",
							},
						],
					},
				],
			}),
			servers: [{ server_id: "github", transport: { kind: "stdio", command: "never-executed" } }],
		});

		await manager.start();
		emitted.length = 0;

		await expect(
			manager.readResource({
				server_id: "github",
				uri: "repo://readme",
				event_provenance: { turn_id: "turn_read" },
			}),
		).resolves.toMatchObject({
			ok: true,
			content_ref: "content_fixture_readme",
			content_role: "mcp.resource.content",
		});
		expect(contentWrites).toHaveLength(1);
		expect(emitted[0]).toMatchObject({
			component: "mcp",
			event_type: "mcp.resource.read",
			turn_id: "turn_read",
			content_refs: [
				{ content_id: "content_fixture_readme", role: "mcp.resource.content" },
			],
			payload: {
				server_id: "github",
				uri: "repo://readme",
				mime: "text/plain",
				content_ref: "content_fixture_readme",
				content_role: "mcp.resource.content",
			},
		});

		await expect(
			manager.readResource({
				server_id: "github",
				uri: "repo://missing",
				event_provenance: { turn_id: "turn_missing" },
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_resource_not_found",
		});
		expect(emitted[1]).toMatchObject({
			event_type: "mcp.resource.denied",
			turn_id: "turn_missing",
			payload: {
				server_id: "github",
				uri: "repo://missing",
				reason: "resource_not_found",
				error: { code: "mcp_resource_not_found" },
			},
		});
		expect(manager.getLifecycleEvents().map((event) => event.kind)).toEqual(
			expect.arrayContaining(["mcp.resource.read", "mcp.resource.denied"]),
		);
	});
});
