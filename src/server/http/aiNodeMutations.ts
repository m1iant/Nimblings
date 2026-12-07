import { type AINodeRouteParams, postAINodeContinueRoute, postAINodeMessageRoute } from "../conversations/aiNodeCommandHandlers";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { jsonCommandMutation, type MutationHandlers } from "./mutationHandlers";
import { type JsonCommandBody, type RouteFacadeResponse } from "./types";

export type AppServerAINodeMutationRouteResponse =
	RouteFacadeResponse<unknown>;

export type AppServerAINodeMutationRouteFacades = {
	postAINodeMessageRoute: AINodeMutationFacade;
	postAINodeContinueRoute: AINodeMutationFacade;
};

type AINodeMutationFacade = (
	context: AppServerContext,
	params: AINodeRouteParams,
	body: JsonCommandBody,
) =>
	| Promise<AppServerAINodeMutationRouteResponse>
	| AppServerAINodeMutationRouteResponse;

export const aiNodeMutationHandlers = {
	ai_node_message: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.aiNode?.postAINodeMessageRoute ?? postAINodeMessageRoute)(context, params, body), { notFoundIds: { node_run_id: "nodeRunId" } }),
	ai_node_continue: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.aiNode?.postAINodeContinueRoute ?? postAINodeContinueRoute)(context, params, body), { notFoundIds: { node_run_id: "nodeRunId" } }),
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_AI_NODE_MUTATION_ROUTE_CATALOG>;
