import { describe, expect, it } from "vitest";

import { createLifecycleMcpManager, createSdkMcpClientFactory } from "../../../../../../mcp/index";

describe("SDK MCP client factory", () => {
	it("dispatches real transports", () => {
		const factory = createSdkMcpClientFactory();

		expect(
			factory.createClient({
				server_id: "stdio",
				transport: { kind: "stdio", command: process.execPath },
			}).transportKind,
		).toBe("stdio");
		expect(
			factory.createClient({
				server_id: "http",
				transport: { kind: "streamable_http", url: "http://127.0.0.1/mcp" },
			}).transportKind,
		).toBe("streamable_http");
	});

	it("does not create clients for disabled servers during lifecycle start", async () => {
		const manager = createLifecycleMcpManager({
			clientFactory: createSdkMcpClientFactory(),
			servers: [
				{
					server_id: "disabled",
					enabled: false,
					transport: { kind: "stdio", command: "never-executed" },
				},
			],
		});

		await expect(manager.start()).resolves.toMatchObject({
			states: [{ server_id: "disabled", state: "disabled" }],
			catalog: { tools: [] },
		});
	});
});
