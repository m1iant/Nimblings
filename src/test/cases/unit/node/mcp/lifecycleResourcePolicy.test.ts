import { describe, expect, it } from "vitest";

import { idSchema } from "../../../../../core";
import { checkMcpResourceAllowed, resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import type {
	McpClientFactory,
	McpEventDraft,
	McpProtocolClient,
	McpResourcePolicyCheck,
} from "../../../../../mcp";
import { createLifecycleMcpManager } from "../../../../../mcp";
import { createFixtureMcpClientFactory } from "../../../../support/fakes/mcpFixtureClient";

describe("mcp: resource read policy", () => {
	it("preserves policy evidence and provenance before lifecycle resource content is read", async () => {
		let protocolReads = 0;
		const fixtures = createFixtureMcpClientFactory({
			servers: [
				{
					server_id: "docs",
					resources: [
						{ uri: "repo://secret", mime: "text/plain", content: "secret" },
					],
				},
			],
		});
		const manager = createLifecycleMcpManager({
			servers: [{ server_id: "docs", transport: { kind: "stdio", command: "never-executed" } }],
			clientFactory: {
				createClient(config) {
					const client = fixtures.createClient(config);
					const readResource = client.readResource.bind(client);
					client.readResource = async (input) => {
						protocolReads += 1;
						return readResource(input);
					};
					return client;
				},
			},
		});
		const operationId = idSchema.parse("operation_mcp_fixture_policy");
		const policyCalls: unknown[] = [];
		const policy = {
			checkResource(input) {
				policyCalls.push(input);
				return {
					allowed: false,
					reason_code: "mcp_resource_denied",
					message: "Resource read denied by fixture policy.",
					evidence: { policy_id: "deny_secret" },
				};
			},
		} satisfies McpResourcePolicyCheck;

		try {
			await manager.start();
			await expect(
				manager.readResource({
					server_id: "docs",
					uri: "repo://secret",
					event_provenance: { operation_id: operationId },
					policy,
				}),
			).resolves.toStrictEqual({
				ok: false,
				code: "mcp_resource_denied",
				message: "Resource read denied by fixture policy.",
				structured: {
					server_id: "docs",
					uri: "repo://secret",
					reason_code: "mcp_resource_denied",
					evidence: { policy_id: "deny_secret" },
				},
			});
			expect(policyCalls).toStrictEqual([
				{
					server_id: "docs",
					uri: "repo://secret",
					resource_ref: "repo://secret",
					event_provenance: { operation_id: operationId },
				},
			]);
			expect(protocolReads).toBe(0);

			await expect(
				manager.readResource({ server_id: "docs", uri: "repo://secret" }),
			).resolves.toMatchObject({
				ok: true,
				content: { value: "secret" },
			});
			expect(protocolReads).toBe(1);
		} finally {
			await manager.stop();
		}
	});

	it("denies resource reads through a Guard policy adapter before protocol read", async () => {
		const emitted: McpEventDraft[] = [];
		const counters = {
			connectCalls: 0,
			listToolsCalls: 0,
			listResourcesCalls: 0,
			readResourceCalls: 0,
		};
		const clientFactory: McpClientFactory = {
			createClient(config) {
				return createResourceClient({
					serverId: config.server_id,
					transportKind: config.transport.kind,
					counters,
				});
			},
		};
		const manager = createLifecycleMcpManager({
			now: () => "2026-05-18T02:00:00.000Z",
			clientFactory,
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			servers: [{ server_id: "docs", transport: { kind: "stdio", command: "never-executed" } }],
		});
		const operationId = idSchema.parse("operation_mcp_resource_deny");
		const policy = createGuardBackedResourcePolicy("repo://secret");

		await manager.start();
		await expect(
			manager.readResource({
				server_id: "docs",
				uri: "repo://secret",
				event_provenance: { operation_id: operationId },
				policy,
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_resource_denied",
			structured: {
				server_id: "docs",
				uri: "repo://secret",
				reason_code: "mcp_resource_denied",
			},
		});

		expect(counters.readResourceCalls).toBe(0);
		expect(
			emitted.filter((event) => event.event_type === "mcp.resource.denied"),
		).toMatchObject([
			{
				operation_id: operationId,
				payload: {
					server_id: "docs",
					uri: "repo://secret",
					reason: "policy_denied",
					error: { code: "mcp_resource_denied" },
				},
			},
		]);
	});
});

function createGuardBackedResourcePolicy(deniedResource: string) {
	const effectivePolicy = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		nodeGuardPolicy: {
			id: "policy_mcp_resource_deny",
			profile: "custom",
			mcp: { resources: { deny: [deniedResource] } },
		},
		now: () => "2026-05-18T02:00:00.000Z",
	}).effectivePolicy;
	return {
		checkResource(input) {
			const decision = checkMcpResourceAllowed(
				input.server_id,
				input.resource_ref,
				{
					effectivePolicy,
					surface: "mcp_internal",
				},
			);
			if (decision.allowed) return { allowed: true };
			return {
				allowed: false,
				reason_code: decision.reasonCode,
				message: decision.message,
				evidence: decision.evidence,
			};
		},
	} satisfies McpResourcePolicyCheck;
}

function createResourceClient(input: {
	serverId: string;
	transportKind: McpProtocolClient["transportKind"];
	counters: {
		connectCalls: number;
		listToolsCalls: number;
		listResourcesCalls: number;
		readResourceCalls: number;
	};
}): McpProtocolClient {
	return {
		serverId: input.serverId,
		transportKind: input.transportKind,
		async connect() {
			input.counters.connectCalls += 1;
			return { protocol_version: "resource-policy-fixture" };
		},
		async disconnect() {},
		async listTools() {
			input.counters.listToolsCalls += 1;
			return { tools: [] };
		},
		async callTool() {
			return { ok: true, summary: "unused" };
		},
		async listResources() {
			input.counters.listResourcesCalls += 1;
			return {
				resources: [
					{
						uri: "repo://secret",
						mime: "text/plain",
						name: "Secret",
					},
				],
			};
		},
		async readResource() {
			input.counters.readResourceCalls += 1;
			return {
				ok: true,
				resource: {
					server_id: input.serverId,
					uri: "repo://secret",
					mime: "text/plain",
				},
				content: {
					role: "mcp.resource.content",
					value: "secret",
					mime: "text/plain",
				},
				summary: "Read secret.",
			};
		},
		async listResourceTemplates() {
			return { resourceTemplates: [] };
		},
	};
}
