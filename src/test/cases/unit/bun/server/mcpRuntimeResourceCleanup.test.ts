import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	createConfiguredMcpAppServerContext,
	readMcpResourceWithPolicy,
	readMcpRuntimeCatalog,
} from "../../../../../server";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import type {
	McpClientFactory,
	McpEventProvenance,
	McpProtocolClient,
	ReadMcpResourceResult,
} from "../../../../../mcp";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: MCP runtime resource cleanup", () => {
	it("stops only MCP servers with matching in-flight resource read provenance", async () => {
		const db = await openTempSessionDb();
		const slowMcp = createSlowMcpResourceClientFactory();
		const context = await createMcpResourceContext({
			db,
			idPrefix: "server-mcp-resource-cleanup",
			now: "2026-05-19T00:00:00.000Z",
			mcpClientFactory: slowMcp.factory,
		});
		const read = readMcpResourceWithPolicy({
			manager: context.mcpManager,
			server_id: "docs",
			uri: "docs://slow",
			effectivePolicy: effectivePolicy(),
			event_provenance: mcpEventProvenance({
				flow_run_id: "flow_mcp_resource_cleanup",
				node_run_id: "node_mcp_resource_cleanup",
				turn_id: "turn_mcp_resource_cleanup",
				operation_id: "operation_mcp_resource_cleanup",
			}),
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

		await expect(
			context.mcpRuntimeCleanupService.cleanupMcpRuntime({
				flowRunId: "flow_other",
				nodeRunId: "node_mcp_resource_cleanup",
				turnId: "turn_mcp_resource_cleanup",
				reason: "turn_interrupted",
			}),
		).resolves.toEqual({
			reason: "turn_interrupted",
			stoppedServerIds: [],
		});
		expect(slowMcp.disconnects()).toBe(0);

		await expect(
			context.mcpRuntimeCleanupService.cleanupMcpRuntime({
				flowRunId: "flow_mcp_resource_cleanup",
				nodeRunId: "node_mcp_resource_cleanup",
				turnId: "turn_mcp_resource_cleanup",
				reason: "turn_interrupted",
			}),
		).resolves.toEqual({
			reason: "turn_interrupted",
			stoppedServerIds: ["docs"],
		});

		expect(slowMcp.disconnects()).toBe(1);
		await expect(read).resolves.toMatchObject({
			ok: false,
			code: "mcp_server_stopped",
		});
		await expect(readMcpRuntimeCatalog(context)).resolves.toMatchObject({
			servers: [{ server_id: "docs", state: "stopped" }],
			executable_tools: [],
		});
	});
});

async function createMcpResourceContext(input: {
	db: Awaited<ReturnType<typeof openTempSessionDb>>;
	idPrefix: string;
	now: string;
	mcpClientFactory: McpClientFactory;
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
		adapter: new FakeProviderAdapter({ scripts: [] }),
		mcpServers: [
			{
				server_id: "docs",
				transport: { kind: "stdio", command: "never-executed" },
			},
		],
		mcpClientFactory: input.mcpClientFactory,
		mcpStartProvenance: mcpEventProvenance({
			actor_id: "actor_captain",
			operation_id: "operation_app_server_mcp_start",
		}),
	});
}

function effectivePolicy() {
	return resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "ai_mcp_resource",
		now: () => "2026-05-19T00:00:00.000Z",
	}).effectivePolicy;
}

function createSlowMcpResourceClientFactory(): {
	factory: McpClientFactory;
	started: Deferred<void>;
	disconnects(): number;
} {
	const started = deferred<void>();
	const result = deferred<ReadMcpResourceResult>();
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
						capabilities: { resources: true, tools: true },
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
								name: "summarize",
								description: "Summarize docs.",
								inputSchema: {
									type: "object",
									additionalProperties: true,
								},
							},
						],
					};
				},
				async callTool() {
					return { ok: true, summary: "summarized" };
				},
				async listResources() {
					return {
						resources: [
							{
								uri: "docs://slow",
								name: "Slow resource",
								mime: "text/plain",
							},
						],
					};
				},
				async readResource() {
					started.resolve(undefined);
					return result.promise;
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

function mcpEventProvenance(input: Record<string, string>): McpEventProvenance {
	return input as McpEventProvenance;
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
