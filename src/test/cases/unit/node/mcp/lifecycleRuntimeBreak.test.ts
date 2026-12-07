import { describe, expect, it } from "vitest";

import { createCancellationController, idSchema } from "../../../../../core";
import type {
	McpClientFactory,
	McpEventDraft,
	McpProtocolClient,
} from "../../../../../mcp";
import { createLifecycleMcpManager } from "../../../../../mcp";

describe("mcp: lifecycle runtime protocol breaks", () => {
	it("marks a ready server failed when tool execution throws and reconnects on explicit refresh", async () => {
		const emitted: McpEventDraft[] = [];
		const counters = {
			createClientCalls: 0,
			connectCalls: 0,
			disconnectCalls: 0,
			listToolsCalls: 0,
			callToolCalls: 0,
		};
		const clientFactory: McpClientFactory = {
			createClient(config) {
				counters.createClientCalls += 1;
				return createBreakingClient({
					serverId: config.server_id,
					transportKind: config.transport.kind,
					counters,
					breakTool: true,
				});
			},
		};
		const manager = createLifecycleMcpManager({
			now: createNowSequence("2026-05-18T00:00:00.000Z"),
			clientFactory,
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			servers: [{ server_id: "github", transport: { kind: "stdio", command: "never-executed" } }],
		});

		await manager.start();
		expect(manager.getServerStates()).toMatchObject([
			{ server_id: "github", state: "ready" },
		]);
		expect(manager.getCatalogSnapshot().tools).toMatchObject([
			{ server_id: "github", tool_name: "issues.search" },
		]);

		await expect(
			manager.executeTool({
				server_id: "github",
				tool_name: "issues.search",
				arguments_json: {},
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_protocol_error",
			message: "tool channel closed",
			structured: { server_id: "github", code: "ToolTransportError" },
		});

		expect(manager.getServerStates()).toMatchObject([
			{
				server_id: "github",
				state: "failed",
				last_error: {
					code: "ToolTransportError",
					message: "tool channel closed",
				},
			},
		]);
		expect(manager.getCatalogSnapshot().tools).toEqual([]);
		expect(counters.disconnectCalls).toBe(1);
		expect(
			emitted.filter((event) => event.event_type === "mcp.connection.failed"),
		).toMatchObject([
			{
				payload: {
					server_id: "github",
					phase: "runtime",
					error: {
						code: "ToolTransportError",
						message: "tool channel closed",
					},
				},
			},
		]);

		await manager.refreshDiscovery({ server_id: "github" });
		expect(manager.getServerStates()).toMatchObject([
			{ server_id: "github", state: "ready" },
		]);
		expect(manager.getCatalogSnapshot().tools).toMatchObject([
			{ server_id: "github", tool_name: "issues.search" },
		]);
		expect(counters.createClientCalls).toBe(2);
		expect(counters.connectCalls).toBe(2);
		expect(counters.listToolsCalls).toBe(2);
		expect(counters.callToolCalls).toBe(1);
	});

	it("does not mark a ready server failed when an in-flight tool call is cancelled", async () => {
		const emitted: McpEventDraft[] = [];
		const started = deferred<void>();
		const counters = {
			createClientCalls: 0,
			connectCalls: 0,
			disconnectCalls: 0,
			listToolsCalls: 0,
			callToolCalls: 0,
		};
		const clientFactory: McpClientFactory = {
			createClient(config) {
				counters.createClientCalls += 1;
				return createCancellationThrowingClient({
					serverId: config.server_id,
					transportKind: config.transport.kind,
					counters,
					started,
				});
			},
		};
		const manager = createLifecycleMcpManager({
			now: createNowSequence("2026-05-18T00:00:00.000Z"),
			clientFactory,
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			servers: [{ server_id: "github", transport: { kind: "stdio", command: "never-executed" } }],
		});
		const cancellation = createCancellationController("cancelled" as const);

		await manager.start();
		const execution = manager.executeTool({
			server_id: "github",
			tool_name: "issues.search",
			arguments_json: {},
			cancellation,
		});
		await started.promise;
		cancellation.abort("cancelled");

		await expect(execution).resolves.toMatchObject({
			ok: false,
			code: "tool_cancelled",
			structured: {
				kind: "mcp.tool_call_cancelled",
				server_id: "github",
				tool_name: "issues.search",
			},
		});
		expect(manager.getServerStates()).toMatchObject([
			{ server_id: "github", state: "ready" },
		]);
		expect(manager.getCatalogSnapshot().tools).toMatchObject([
			{ server_id: "github", tool_name: "issues.search" },
		]);
		expect(counters.disconnectCalls).toBe(0);
		expect(
			emitted.filter((event) => event.event_type === "mcp.connection.failed"),
		).toEqual([]);
	});

	it("marks a ready server failed when resource reads throw and records the deny event", async () => {
		const emitted: McpEventDraft[] = [];
		const counters = {
			createClientCalls: 0,
			connectCalls: 0,
			disconnectCalls: 0,
			listToolsCalls: 0,
			callToolCalls: 0,
		};
		const clientFactory: McpClientFactory = {
			createClient(config) {
				counters.createClientCalls += 1;
				return createBreakingClient({
					serverId: config.server_id,
					transportKind: config.transport.kind,
					counters,
					breakResource: true,
				});
			},
		};
		const manager = createLifecycleMcpManager({
			now: createNowSequence("2026-05-18T00:00:00.000Z"),
			clientFactory,
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			servers: [{ server_id: "docs", transport: { kind: "stdio", command: "never-executed" } }],
		});
		const operationId = idSchema.parse("operation_mcp_resource");

		await manager.start();
		await expect(
			manager.readResource({
				server_id: "docs",
				uri: "repo://docs/readme",
				event_provenance: { operation_id: operationId },
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_protocol_error",
			message: "resource channel closed",
			structured: { server_id: "docs", code: "ResourceTransportError" },
		});

		expect(manager.getServerStates()).toMatchObject([
			{
				server_id: "docs",
				state: "failed",
				last_error: {
					code: "ResourceTransportError",
					message: "resource channel closed",
				},
			},
		]);
		expect(manager.getCatalogSnapshot().resources).toEqual([]);
		expect(
			emitted.filter((event) => event.event_type === "mcp.connection.failed"),
		).toMatchObject([
			{
				operation_id: operationId,
				payload: {
					server_id: "docs",
					phase: "runtime",
					error: {
						code: "ResourceTransportError",
						message: "resource channel closed",
					},
				},
			},
		]);
		expect(
			emitted.filter((event) => event.event_type === "mcp.resource.denied"),
		).toMatchObject([
			{
				operation_id: operationId,
				payload: {
					server_id: "docs",
					uri: "repo://docs/readme",
					reason: "protocol_error",
					error: {
						code: "mcp_protocol_error",
						message: "resource channel closed",
					},
				},
			},
		]);
		expect(counters.disconnectCalls).toBe(1);
	});

	it("automatically reconnects after a runtime break when configured", async () => {
		const emitted: McpEventDraft[] = [];
		const counters = {
			createClientCalls: 0,
			connectCalls: 0,
			disconnectCalls: 0,
			listToolsCalls: 0,
			callToolCalls: 0,
		};
		const clientFactory: McpClientFactory = {
			createClient(config) {
				const clientIndex = counters.createClientCalls;
				counters.createClientCalls += 1;
				return createBreakingClient({
					serverId: config.server_id,
					transportKind: config.transport.kind,
					counters,
					breakTool: clientIndex === 0,
				});
			},
		};
		const manager = createLifecycleMcpManager({
			now: createNowSequence("2026-05-18T01:00:00.000Z"),
			clientFactory,
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			servers: [
				{
					server_id: "github",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: { reconnect_on_runtime_break: true },
				},
			],
		});

		await manager.start();
		await expect(
			manager.executeTool({
				server_id: "github",
				tool_name: "issues.search",
				arguments_json: {},
			}),
		).resolves.toMatchObject({
			ok: false,
			code: "mcp_protocol_error",
			message: "tool channel closed",
		});

		expect(manager.getServerStates()).toMatchObject([
			{ server_id: "github", state: "ready" },
		]);
		expect(manager.getCatalogSnapshot().tools).toMatchObject([
			{ server_id: "github", tool_name: "issues.search" },
		]);
		expect(counters.createClientCalls).toBe(2);
		expect(counters.connectCalls).toBe(2);
		expect(counters.disconnectCalls).toBe(1);
		expect(
			emitted
				.filter((event) => event.event_type === "mcp.discovery.started")
				.map((event) => event.payload.reason),
		).toEqual(["start", "runtime_reconnect"]);
		expect(
			emitted
				.filter((event) => event.event_type === "mcp.catalog.refreshed")
				.map((event) => event.payload.reason),
		).toEqual(["start", "runtime_reconnect"]);

		await expect(
			manager.executeTool({
				server_id: "github",
				tool_name: "issues.search",
				arguments_json: {},
			}),
		).resolves.toMatchObject({ ok: true, summary: "tool ok" });
		expect(counters.callToolCalls).toBe(2);
	});
});

function createBreakingClient(input: {
	serverId: string;
	transportKind: McpProtocolClient["transportKind"];
	counters: {
		connectCalls: number;
		disconnectCalls: number;
		listToolsCalls: number;
		callToolCalls: number;
	};
	breakTool?: boolean;
	breakResource?: boolean;
}): McpProtocolClient {
	return {
		serverId: input.serverId,
		transportKind: input.transportKind,
		async connect() {
			input.counters.connectCalls += 1;
			return { protocol_version: "runtime-break-fixture" };
		},
		async disconnect() {
			input.counters.disconnectCalls += 1;
		},
		async listTools() {
			input.counters.listToolsCalls += 1;
			return { tools: [{ name: "issues.search" }] };
		},
		async callTool() {
			input.counters.callToolCalls += 1;
			if (input.breakTool) {
				const error = new Error("tool channel closed");
				error.name = "ToolTransportError";
				throw error;
			}
			return { ok: true, summary: "tool ok" };
		},
		async listResources() {
			return {
				resources: [
					{
						uri: "repo://docs/readme",
						mime: "text/plain",
						name: "README",
					},
				],
			};
		},
		async readResource() {
			if (input.breakResource) {
				const error = new Error("resource channel closed");
				error.name = "ResourceTransportError";
				throw error;
			}
			return {
				ok: true,
				resource: {
					server_id: input.serverId,
					uri: "repo://docs/readme",
					mime: "text/plain",
				},
				content: {
					role: "mcp.resource.content",
					value: "docs",
					mime: "text/plain",
				},
				summary: "Read docs.",
			};
		},
		async listResourceTemplates() {
			return { resourceTemplates: [] };
		},
	};
}

function createCancellationThrowingClient(input: {
	serverId: string;
	transportKind: McpProtocolClient["transportKind"];
	started: Deferred<void>;
	counters: {
		connectCalls: number;
		disconnectCalls: number;
		listToolsCalls: number;
		callToolCalls: number;
	};
}): McpProtocolClient {
	return {
		serverId: input.serverId,
		transportKind: input.transportKind,
		async connect() {
			input.counters.connectCalls += 1;
			return { protocol_version: "runtime-cancel-fixture" };
		},
		async disconnect() {
			input.counters.disconnectCalls += 1;
		},
		async listTools() {
			input.counters.listToolsCalls += 1;
			return { tools: [{ name: "issues.search" }] };
		},
		async callTool(callInput) {
			input.counters.callToolCalls += 1;
			input.started.resolve();
			return new Promise((_, reject) => {
				callInput.cancellation?.onAbort?.(() => {
					const error = new Error("request aborted");
					error.name = "AbortError";
					reject(error);
				});
			});
		},
		async listResources() {
			return { resources: [] };
		},
		async readResource() {
			return {
				ok: false,
				code: "not_used",
				message: "not used",
			};
		},
		async listResourceTemplates() {
			return { resourceTemplates: [] };
		},
	};
}

function createNowSequence(startIso: string): () => string {
	let currentMs = Date.parse(startIso);
	return () => {
		const value = new Date(currentMs).toISOString();
		currentMs += 1;
		return value;
	};
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}
