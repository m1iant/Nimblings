import { type AppServerContext } from "../bootstrap/contextTypes";
import { type McpRuntimeReconnectRouteParams, type McpRuntimeRefreshRouteParams, type McpRuntimeStopRouteParams, postMcpRuntimeReconnectRoute, postMcpRuntimeRefreshRoute, postMcpRuntimeStopRoute } from "../runtime/mcpRuntime";
import { APP_SERVER_HTTP_MCP_RUNTIME_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { jsonCommandMutation, type MutationHandlers } from "./mutationHandlers";
import { type JsonCommandBody, type RouteFacadeResponse } from "./types";

export type AppServerMcpRuntimeMutationRouteResponse =
	RouteFacadeResponse<unknown>;

export type AppServerMcpRuntimeMutationRouteFacades = {
	postMcpRuntimeReconnectRoute: (
		context: AppServerContext,
		params: McpRuntimeReconnectRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerMcpRuntimeMutationRouteResponse>
		| AppServerMcpRuntimeMutationRouteResponse;
	postMcpRuntimeRefreshRoute: (
		context: AppServerContext,
		params: McpRuntimeRefreshRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerMcpRuntimeMutationRouteResponse>
		| AppServerMcpRuntimeMutationRouteResponse;
	postMcpRuntimeStopRoute: (
		context: AppServerContext,
		params: McpRuntimeStopRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerMcpRuntimeMutationRouteResponse>
		| AppServerMcpRuntimeMutationRouteResponse;
};

export const mcpRuntimeMutationHandlers = {
	mcp_runtime_reconnect: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.mcpRuntime?.postMcpRuntimeReconnectRoute ?? postMcpRuntimeReconnectRoute)(context, params, body)),
	mcp_runtime_refresh: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.mcpRuntime?.postMcpRuntimeRefreshRoute ?? postMcpRuntimeRefreshRoute)(context, params, body)),
	mcp_runtime_stop: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.mcpRuntime?.postMcpRuntimeStopRoute ?? postMcpRuntimeStopRoute)(context, params, body)),
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_MCP_RUNTIME_MUTATION_ROUTE_CATALOG>;
