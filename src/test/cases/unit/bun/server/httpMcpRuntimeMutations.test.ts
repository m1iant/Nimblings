import { handleAppServerHttpMutationRequest, createAppServerHttpMutationRouter } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { type AppServerContext } from "../../../../../server";
import { type AppServerMcpRuntimeMutationRouteFacades } from "../../../../../server/http/mcpRuntimeMutations";

describe("server HTTP MCP runtime mutation adapter", () => {
	it("dispatches MCP runtime reconnect to the framework-free facade", async () => {
		const calls: Array<{ route: string; params: unknown; body: unknown }> = [];
		const routerContext = createContext();
		const routerInput = {
				facades: createRecordingFacades(calls),
			};
		const body = commandBody({
			server_id: "docs",
			allow_while_active_flow_runs: true,
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_mcp_reconnect",
				turn_id: "turn_mcp_reconnect",
			},
		});

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/reconnect",
				body: JSON.stringify(body),
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_reconnect",
					params: { sessionId: "session_app_server" },
					body,
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "mcp_runtime_reconnect",
				params: { sessionId: "session_app_server" },
				body,
			},
		]);
	});

	it("dispatches MCP runtime refresh to the framework-free facade", async () => {
		const calls: Array<{ route: string; params: unknown; body: unknown }> = [];
		const routerContext = createContext();
		const routerInput = {
				facades: createRecordingFacades(calls),
			};
		const body = commandBody({
			server_id: "docs",
			allow_while_active_flow_runs: true,
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_mcp",
				turn_id: "turn_mcp",
			},
		});

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/refresh",
				body: JSON.stringify(body),
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_refresh",
					params: { sessionId: "session_app_server" },
					body,
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "mcp_runtime_refresh",
				params: { sessionId: "session_app_server" },
				body,
			},
		]);
	});

	it("dispatches MCP runtime stop to the framework-free facade", async () => {
		const calls: Array<{ route: string; params: unknown; body: unknown }> = [];
		const routerContext = createContext();
		const routerInput = {
				facades: createRecordingFacades(calls),
			};
		const body = commandBody({
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_mcp_stop",
				turn_id: "turn_mcp_stop",
			},
		});

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/stop",
				body: JSON.stringify(body),
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_stop",
					params: { sessionId: "session_app_server" },
					body,
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "mcp_runtime_stop",
				params: { sessionId: "session_app_server" },
				body,
			},
		]);
	});

	it("returns MCP runtime invalid JSON responses before facade dispatch", async () => {
		const routerContext = createContext();
		const routerInput = {
				facades: createThrowingFacades(),
			};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/refresh",
				body: "{not json",
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "malformed_json",
				},
			},
		);

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/refresh",
				body: JSON.stringify({ client_command_id: "client_command_mcp" }),
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 400,
				body: {
					status: "invalid_request",
					code: "invalid_command_envelope",
				},
			},
		);
	});

	it("returns MCP runtime JSON 405 for matched routes with unsupported methods", async () => {
		const routerContext = createContext();
		const routerInput = {
				facades: createThrowingFacades(),
			};

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "GET",
				path: "/sessions/session_app_server/mcp-runtime/reconnect",
				body: "{not parsed",
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["POST"],
				},
			},
		);

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "GET",
				path: "/sessions/session_app_server/mcp-runtime/refresh",
				body: "{not parsed",
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["POST"],
				},
			},
		);

		expectJsonResponse(
			await handleAppServerHttpMutationRequest(routerContext, {
				method: "GET",
				path: "/sessions/session_app_server/mcp-runtime/stop",
				body: "{not parsed",
			}, { facades: { mcpRuntime: routerInput.facades } }),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["POST"],
				},
			},
		);
	});

	it("returns JSON 404 for unknown MCP runtime mutation routes", async () => {
		expectJsonResponse(
			await handleAppServerHttpMutationRequest(
				createContext(),
				{
					method: "POST",
					path: "/sessions/session_app_server/mcp-runtime",
					body: JSON.stringify(commandBody()),
				},
				{ facades: { mcpRuntime: createThrowingFacades() } },
			),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					path: "/sessions/session_app_server/mcp-runtime",
				},
			},
		);
	});

	it("dispatches MCP runtime routes through the top-level mutation router", async () => {
		const calls: Array<{ route: string; params: unknown; body: unknown }> = [];
		const router = createAppServerHttpMutationRouter(createContext(), {
			facades: {
				mcpRuntime: createRecordingFacades(calls),
			},
		});
		const body = commandBody({ server_id: "docs" });

		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/reconnect",
				body: JSON.stringify(body),
			}),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_reconnect",
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "mcp_runtime_reconnect",
				params: { sessionId: "session_app_server" },
				body,
			},
		]);

		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/refresh",
				body: JSON.stringify(body),
			}),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_refresh",
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "mcp_runtime_reconnect",
				params: { sessionId: "session_app_server" },
				body,
			},
			{
				route: "mcp_runtime_refresh",
				params: { sessionId: "session_app_server" },
				body,
			},
		]);

		const stopBody = commandBody();
		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/mcp-runtime/stop",
				body: JSON.stringify(stopBody),
			}),
			{
				statusCode: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_stop",
				},
			},
		);
		expect(calls.at(-1)).toEqual({
			route: "mcp_runtime_stop",
			params: { sessionId: "session_app_server" },
			body: stopBody,
		});
	});
});

function expectJsonResponse(
	response: {
		statusCode: number;
		headers: Record<string, string>;
		body: string;
	},
	expected: { statusCode: number; body: Record<string, unknown> },
): void {
	expect(response).toMatchObject({
		statusCode: expected.statusCode,
		headers: { "content-type": "application/json" },
	});
	expect(JSON.parse(response.body)).toMatchObject(expected.body);
}

function createContext(): AppServerContext {
	return {
		sessionId: "session_app_server",
	} as AppServerContext;
}

function commandBody(payload: Record<string, unknown> = {}) {
	return {
		client_command_id: "client_command_mcp_http",
		payload,
	};
}

function createRecordingFacades(
	calls: Array<{ route: string; params: unknown; body: unknown }>,
): AppServerMcpRuntimeMutationRouteFacades {
	return {
		postMcpRuntimeReconnectRoute: (ignoredContext, params, body) => {
			calls.push({ route: "mcp_runtime_reconnect", params, body });
			return {
				http_status: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_reconnect",
					params,
					body,
				},
			};
		},
		postMcpRuntimeRefreshRoute: (ignoredContext, params, body) => {
			calls.push({ route: "mcp_runtime_refresh", params, body });
			return {
				http_status: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_refresh",
					params,
					body,
				},
			};
		},
		postMcpRuntimeStopRoute: (ignoredContext, params, body) => {
			calls.push({ route: "mcp_runtime_stop", params, body });
			return {
				http_status: 200,
				body: {
					status: "ok",
					route: "mcp_runtime_stop",
					params,
					body,
				},
			};
		},
	};
}

function createThrowingFacades(): AppServerMcpRuntimeMutationRouteFacades {
	return {
		postMcpRuntimeReconnectRoute: () => {
			throw new Error("unexpected facade dispatch");
		},
		postMcpRuntimeRefreshRoute: () => {
			throw new Error("unexpected facade dispatch");
		},
		postMcpRuntimeStopRoute: () => {
			throw new Error("unexpected facade dispatch");
		},
	};
}
