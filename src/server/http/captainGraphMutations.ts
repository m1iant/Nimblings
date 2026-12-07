import { postGraphPreviewConfirmRoute, postCaptainTurnControlRoute, postCaptainUserMessageRoute } from "../runtime/commandHandlers";
import { postGraphPreviewRestoreRoute } from "../graphs/graphPreviewRestoreCommand";
import { postGraphAINodeUpdateRoute } from "../graphs/graphAINodeUpdateCommand";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { postFlowRunRoute, postGraphVersionRunRoute } from "../flowRuns/flowCommandHandlers";
import { APP_SERVER_HTTP_CAPTAIN_GRAPH_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { jsonCommandMutation, type MutationHandlers } from "./mutationHandlers";
import { type JsonCommandBody, type RouteFacadeResponse } from "./types";

export type AppServerCaptainGraphMutationRouteResponse =
	RouteFacadeResponse<unknown>;

export type AppServerCaptainGraphMutationRouteFacades = {
	postCaptainUserMessageRoute: (
		context: AppServerContext,
		params: { sessionId: string },
		body: JsonCommandBody,
	) =>
		| Promise<AppServerCaptainGraphMutationRouteResponse>
		| AppServerCaptainGraphMutationRouteResponse;
	postCaptainTurnControlRoute?: (
		context: AppServerContext,
		params: { sessionId: string; turnId: string },
		body: JsonCommandBody,
		action: "pause" | "continue" | "resume",
	) =>
		| Promise<AppServerCaptainGraphMutationRouteResponse>
		| AppServerCaptainGraphMutationRouteResponse;
	postGraphPreviewConfirmRoute: (
		context: AppServerContext,
		params: { sessionId: string },
		body: JsonCommandBody,
	) =>
		| Promise<AppServerCaptainGraphMutationRouteResponse>
		| AppServerCaptainGraphMutationRouteResponse;
	postGraphPreviewRestoreRoute: (
		context: AppServerContext,
		params: { sessionId: string },
		body: JsonCommandBody,
	) =>
		| Promise<AppServerCaptainGraphMutationRouteResponse>
		| AppServerCaptainGraphMutationRouteResponse;
	postGraphAINodeUpdateRoute?: (
		context: AppServerContext,
		params: { sessionId: string },
		body: JsonCommandBody,
	) => Promise<AppServerCaptainGraphMutationRouteResponse> | AppServerCaptainGraphMutationRouteResponse;
	postGraphVersionRunRoute: (
		context: AppServerContext,
		params: { sessionId: string; graphVersionId: string },
		body: JsonCommandBody,
	) =>
		| Promise<AppServerCaptainGraphMutationRouteResponse>
		| AppServerCaptainGraphMutationRouteResponse;
	postFlowRunRoute: (
		context: AppServerContext,
		params: { sessionId: string },
		body: JsonCommandBody,
	) =>
		| Promise<AppServerCaptainGraphMutationRouteResponse>
		| AppServerCaptainGraphMutationRouteResponse;
};

export const captainGraphMutationHandlers = {
	captain_user_message: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postCaptainUserMessageRoute ?? defaultCaptainUserMessage)(context, params, body)),
	captain_turn_pause: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postCaptainTurnControlRoute ?? postCaptainTurnControlRoute)(context, params, body, "pause")),
	captain_turn_continue: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postCaptainTurnControlRoute ?? postCaptainTurnControlRoute)(context, params, body, "continue")),
	captain_turn_resume: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postCaptainTurnControlRoute ?? postCaptainTurnControlRoute)(context, params, body, "resume")),
	graph_preview_confirm: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postGraphPreviewConfirmRoute ?? postGraphPreviewConfirmRoute)(context, params, body)),
	graph_preview_restore: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postGraphPreviewRestoreRoute ?? postGraphPreviewRestoreRoute)(context, params, body)),
	graph_ai_node_update: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postGraphAINodeUpdateRoute ?? postGraphAINodeUpdateRoute)(context, params, body)),
	graph_run: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postFlowRunRoute ?? postFlowRunRoute)(context, params, body)),
	graph_version_run: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.captainGraph?.postGraphVersionRunRoute ?? postGraphVersionRunRoute)(context, params, body), { notFoundIds: { graph_version_id: "graphVersionId" } }),
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_CAPTAIN_GRAPH_MUTATION_ROUTE_CATALOG>;

const defaultCaptainUserMessage: AppServerCaptainGraphMutationRouteFacades["postCaptainUserMessageRoute"] =
	(context, params, body) => postCaptainUserMessageRoute(context, params, body, { completion: "admitted" });
