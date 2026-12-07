import { describe, expect, it } from "vitest";

import {
	type McpClientFactory,
	type McpProtocolClient,
	createLifecycleMcpManager,
} from "../../../../../mcp";

describe("mcp: reconnectFailed", () => {
	it("reconnects only failed opt-in servers without a tool or resource call", async () => {
		const factory = createRecoveringClientFactory();
		const manager = createLifecycleMcpManager({
			now: createNowSequence("2026-05-20T00:00:00.000Z"),
			clientFactory: factory.clientFactory,
			servers: [
				{
					server_id: "github",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: { reconnect_on_runtime_break: true },
				},
				{
					server_id: "docs",
					transport: { kind: "stdio", command: "never-executed" },
				},
			],
		});

		await manager.start();
		expect(manager.getServerStates()).toMatchObject([
			{ server_id: "docs", state: "failed" },
			{ server_id: "github", state: "failed" },
		]);

		await expect(manager.reconnectFailed()).resolves.toMatchObject({
			attempted_server_ids: ["github"],
			reconnected_server_ids: ["github"],
			failed_server_ids: [],
			skipped_server_ids: ["docs"],
			states: [
				{ server_id: "docs", state: "failed" },
				{ server_id: "github", state: "ready" },
			],
			catalog: {
				tools: [{ server_id: "github", tool_name: "issues.search" }],
			},
		});
		expect(factory.createClientCalls()).toEqual({ docs: 1, github: 2 });
		expect(factory.listToolsCalls()).toEqual({ docs: 1, github: 2 });
	});
});

function createRecoveringClientFactory(): {
	clientFactory: McpClientFactory;
	createClientCalls(): Record<string, number>;
	listToolsCalls(): Record<string, number>;
} {
	const createCounts = new Map<string, number>();
	const toolCounts = new Map<string, number>();
	const clientFactory: McpClientFactory = {
		createClient(config) {
			const clientIndex = createCounts.get(config.server_id) ?? 0;
			createCounts.set(config.server_id, clientIndex + 1);
			return createReconnectClient({
				serverId: config.server_id,
				transportKind: config.transport.kind,
				listToolsCalls: toolCounts,
				failDiscovery: clientIndex === 0,
			});
		},
	};
	return {
		clientFactory,
		createClientCalls() {
			return mapToSortedRecord(createCounts);
		},
		listToolsCalls() {
			return mapToSortedRecord(toolCounts);
		},
	};
}

function createReconnectClient(input: {
	serverId: string;
	transportKind: McpProtocolClient["transportKind"];
	listToolsCalls: Map<string, number>;
	failDiscovery: boolean;
}): McpProtocolClient {
	return {
		serverId: input.serverId,
		transportKind: input.transportKind,
		async connect() {
			return { protocol_version: "reconnect-failed-fixture" };
		},
		async disconnect() {
			return {
				kind: "mcp_disconnect",
				transport_kind: input.transportKind,
				status: "closed",
			};
		},
		async listTools() {
			input.listToolsCalls.set(
				input.serverId,
				(input.listToolsCalls.get(input.serverId) ?? 0) + 1,
			);
			if (input.failDiscovery) {
				const error = new Error("catalog unavailable");
				error.name = "CatalogUnavailable";
				throw error;
			}
			return { tools: [{ name: "issues.search" }] };
		},
		async callTool() {
			return { ok: true, summary: "tool ok" };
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

function createNowSequence(startIso: string): () => string {
	let current = new Date(startIso).getTime();
	return () => {
		const value = new Date(current).toISOString();
		current += 1;
		return value;
	};
}

function mapToSortedRecord(map: Map<string, number>): Record<string, number> {
	return Object.fromEntries(
		[...map.entries()].sort(([left], [right]) => left.localeCompare(right)),
	);
}
