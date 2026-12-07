import { describe, expect, it } from "vitest";
import {
	createLifecycleMcpManager,
	type McpClientFactory,
} from "../../../../../mcp";

/** In-process clients only: no subprocesses, sockets, or filesystem output. */
function fixture(failure: "kill_failed" | "failed" | "throw") {
	const state = {
		alive: 0,
		maximum: 0,
		created: 0,
		connects: 0,
		disconnects: 0,
		failDiscovery: false,
		failTool: false,
		failClose: true,
	};
	const factory: McpClientFactory = {
		createClient(config) {
			state.created++;
			let connected = false;
			return {
				serverId: config.server_id,
				transportKind: "stdio",
				async connect() {
					state.connects++;
					if (!connected) {
						connected = true;
						state.alive++;
						state.maximum = Math.max(state.maximum, state.alive);
					}
					return {};
				},
				async disconnect() {
					state.disconnects++;
					if (state.failClose) {
						if (failure === "throw")
							throw new Error("fixture disconnect rejected");
						return {
							kind: "mcp_disconnect",
							transport_kind: "stdio",
							status: failure,
						};
					}
					if (connected) {
						connected = false;
						state.alive--;
					}
					return {
						kind: "mcp_disconnect",
						transport_kind: "stdio",
						status: "closed",
					};
				},
				async listTools() {
					if (state.failDiscovery) throw new Error("fixture discovery failed");
					return { tools: [{ name: "echo" }] };
				},
				async callTool() {
					if (state.failTool) throw new Error("fixture runtime break");
					return { ok: true, summary: "echo" };
				},
				async listResources() {
					return { resources: [] };
				},
				async listResourceTemplates() {
					return { resourceTemplates: [] };
				},
				async readResource() {
					return { ok: false, code: "unused", message: "unused" };
				},
			};
		},
	};
	const manager = createLifecycleMcpManager({
		clientFactory: factory,
		sleep() {},
		servers: [
			{
				server_id: "owned",
				transport: { kind: "stdio", command: "never-executed" },
				discovery: {
					reconnect_on_runtime_break: true,
					retry: { max_attempts: 3, initial_delay_ms: 0 },
				},
			},
		],
	});
	return { state, manager };
}

describe.each(["kill_failed", "failed", "throw"] as const)(
	"MCP cleanup ownership after %s",
	(failure) => {
		it("blocks discovery retry/refresh until its exact old client closes", async () => {
			const { state, manager } = fixture(failure);
			state.failDiscovery = true;
			try {
				await manager.start();
				expect(state).toMatchObject({
					alive: 1,
					maximum: 1,
					created: 1,
					connects: 1,
				});
				expect(manager.getServerStates()[0]?.state).toBe("failed");
				expect(manager.getCatalogSnapshot().tools).toEqual([]);
				state.failDiscovery = false;
				await manager.refreshDiscovery();
				expect(state).toMatchObject({ alive: 1, created: 1, connects: 1 });
				expect(manager.getServerStates()[0]?.last_error?.code).toBe(
					"mcp_client_cleanup_pending",
				);
				state.failClose = false;
				await manager.refreshDiscovery();
				expect(state).toMatchObject({
					alive: 1,
					maximum: 1,
					created: 2,
					connects: 2,
				});
				expect(manager.getServerStates()[0]?.state).toBe("ready");
			} finally {
				state.failClose = false;
				await manager.stop();
			}
			expect(state.alive).toBe(0);
		});
		it("blocks runtime automatic and explicit reconnect until prior cleanup succeeds", async () => {
			const { state, manager } = fixture(failure);
			try {
				await manager.start();
				state.failTool = true;
				expect(
					await manager.executeTool({
						server_id: "owned",
						tool_name: "echo",
						arguments_json: {},
					}),
				).toMatchObject({ ok: false, code: "mcp_protocol_error" });
				expect(state).toMatchObject({ alive: 1, created: 1, connects: 1 });
				expect(manager.getCatalogSnapshot().tools).toEqual([]);
				await manager.reconnectFailed();
				expect(state).toMatchObject({ alive: 1, created: 1, connects: 1 });
				state.failClose = false;
				state.failTool = false;
				await manager.reconnectFailed();
				expect(state).toMatchObject({
					alive: 1,
					maximum: 1,
					created: 2,
					connects: 2,
				});
				expect(manager.getServerStates()[0]?.state).toBe("ready");
			} finally {
				state.failClose = false;
				await manager.stop();
			}
			expect(state.alive).toBe(0);
		});
		it("retains ordinary stop failures for a second stop without creating another client", async () => {
			const { state, manager } = fixture(failure);
			await manager.start();
			await manager.stop();
			expect(manager.getServerStates()[0]?.state).toBe("failed");
			expect(state).toMatchObject({ alive: 1, created: 1 });
			state.failClose = false;
			await manager.stop();
			expect(state).toMatchObject({ alive: 0, created: 1, disconnects: 2 });
		});
	},
);
