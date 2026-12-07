import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	createConfiguredMcpAppServerContext,
	readMcpResourceWithPolicy,
} from "../../../../../server";
import type { RequestedAbilityPolicy } from "../../../../../core";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import {
	type McpEventProvenance,
} from "../../../../../mcp";
import {
	type FixtureMcpServer,
	createFixtureMcpClientFactory,
} from "../../../../support/fakes/mcpFixtureClient";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { readOperation } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: MCP resource policy", () => {
	it("reads MCP resources through Guard policy and records allowed or denied outcomes", async () => {
		const db = await openTempSessionDb();
		const clock = createDeterministicClock({
			now: "2026-05-18T00:02:00.000Z",
			step_ms: 1,
		});
		const context = await createConfiguredMcpAppServerContext({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("server-mcp-resource"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
			mcpServers: [
				{
					server_id: "docs",
					transport: { kind: "stdio", command: "never-executed" },
				},
			],
			mcpClientFactory: createFixtureMcpClientFactory({
				servers: [fixtureMcpServer()],
			}),
			mcpStartProvenance: mcpEventProvenance({
				actor_id: "actor_captain",
				operation_id: "operation_app_server_mcp_resource_start",
			}),
		});

		const allowed = await readMcpResourceWithPolicy({
			manager: context.mcpManager,
			server_id: "docs",
			uri: "docs://readme",
			effectivePolicy: effectivePolicy(),
			event_provenance: mcpEventProvenance({
				actor_id: "actor_captain",
				operation_id: "operation_mcp_resource_allowed",
			}),
		});
		expect(allowed).toMatchObject({
			ok: true,
			resource: { server_id: "docs", uri: "docs://readme" },
			content: {
				role: "mcp.resource.content",
				value: "Public MCP README.",
				mime: "text/plain",
				storage_preference: "file",
			},
			content_ref: undefined,
		});
		await expect(
			readOperation(db, "operation_mcp_resource_allowed"),
		).resolves.toBeNull();

		const denied = await readMcpResourceWithPolicy({
			manager: context.mcpManager,
			server_id: "docs",
			uri: "docs://secret",
			effectivePolicy: effectivePolicy({
				id: "policy_deny_secret_mcp_resource",
				source: { kind: "node_guard", ref: "mcp_resource_test" },
				mcp: { resources: { deny: ["docs://secret"] } },
			}),
			event_provenance: mcpEventProvenance({
				actor_id: "actor_captain",
				operation_id: "operation_mcp_resource_denied",
			}),
		});
		expect(denied).toMatchObject({
			ok: false,
			code: "mcp_resource_denied",
			structured: {
				server_id: "docs",
				uri: "docs://secret",
				reason_code: "mcp_resource_denied",
			},
		});
		await expect(
			readOperation(db, "operation_mcp_resource_denied"),
		).resolves.toBeNull();
		expect(
			context.mcpManager.getLifecycleEvents().map((event) => event.kind),
		).toEqual(
			expect.arrayContaining(["mcp.resource.read", "mcp.resource.denied"]),
		);
	});
});

function fixtureMcpServer(): FixtureMcpServer {
	return {
		server_id: "docs",
		tools: [],
		resources: [
			{
				uri: "docs://readme",
				name: "README",
				mime: "text/plain",
				metadata: { category: "public" },
				content: "Public MCP README.",
			},
			{
				uri: "docs://secret",
				name: "Secret",
				mime: "text/plain",
				metadata: { category: "restricted" },
				content: "Denied content should not be read.",
			},
		],
		resourceTemplates: [],
	};
}

function effectivePolicy(nodeGuardPolicy?: RequestedAbilityPolicy) {
	return resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "ai_mcp_resource",
		nodeGuardPolicy,
		now: () => "2026-05-18T00:03:00.000Z",
	}).effectivePolicy;
}

function mcpEventProvenance(input: Record<string, string>): McpEventProvenance {
	return input as McpEventProvenance;
}
