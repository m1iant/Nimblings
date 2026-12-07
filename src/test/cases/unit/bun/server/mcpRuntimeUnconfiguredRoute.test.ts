import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	cleanupSessionMcpRuntime,
	getMcpRuntimeCatalogRoute,
	postMcpRuntimeReconnectRoute,
	postMcpRuntimeRefreshRoute,
} from "../../../../../server";

describe("server MCP runtime routes without configured MCP", () => {
	it("returns 503 for current-session MCP runtime routes without configured MCP", async () => {
		const context = { sessionId: "session_app_server" } as AppServerContext;

		await expect(cleanupSessionMcpRuntime(context)).resolves.toMatchObject({
			status: "unavailable",
			session_id: "session_app_server",
			reason: "session_close",
			error: { code: "mcp_runtime_not_configured" },
		});
		await expect(
			getMcpRuntimeCatalogRoute(context, { sessionId: "session_app_server" }),
		).resolves.toMatchObject({
			http_status: 503,
			body: {
				status: "unavailable",
				session_id: "session_app_server",
				code: "mcp_runtime_not_configured",
			},
		});
		await expect(
			postMcpRuntimeRefreshRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_mcp_unconfigured",
					payload: {},
				},
			),
		).resolves.toMatchObject({
			http_status: 503,
			body: {
				status: "unavailable",
				session_id: "session_app_server",
				code: "mcp_runtime_not_configured",
			},
		});
		await expect(
			postMcpRuntimeReconnectRoute(
				context,
				{ sessionId: "session_app_server" },
				{
					client_command_id: "client_command_mcp_reconnect_unconfigured",
					payload: {},
				},
			),
		).resolves.toMatchObject({
			http_status: 503,
			body: {
				status: "unavailable",
				session_id: "session_app_server",
				code: "mcp_runtime_not_configured",
			},
		});
	});
});
