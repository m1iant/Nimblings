import { type AppServerContext } from "../bootstrap/contextTypes";
import { postQueueRunNowRoute, postInterruptCleanupRetryRoute, postTurnInterruptRoute } from "../conversations/interruptCommandHandlers";
import { interruptRouteError } from "../conversations/interruptPages";
import { type QueueRunNowRouteParams, type InterruptCleanupRetryRouteParams, type TurnInterruptRouteParams } from "../conversations/interruptRouteContracts";
import { jsonResponse, jsonResponseFromRoute, parseJsonCommandBody } from "./jsonResponse";
import { APP_SERVER_HTTP_INTERRUPT_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { type AppHttpJsonResponse, type JsonCommandBody, type RouteFacadeResponse } from "./types";
import { type MutationHandlers, type MutationRequest } from "./mutationHandlers";

export type AppServerInterruptMutationRouteFacades = {
	postInterruptCleanupRetryRoute: (
		context: AppServerContext,
		params: InterruptCleanupRetryRouteParams,
		body: unknown,
	) => Promise<RouteFacadeResponse<unknown>> | RouteFacadeResponse<unknown>;
	postTurnInterruptRoute: (
		context: AppServerContext,
		params: TurnInterruptRouteParams,
		body: JsonCommandBody,
	) => Promise<RouteFacadeResponse<unknown>> | RouteFacadeResponse<unknown>;
	postQueueRunNowRoute: (
		context: AppServerContext,
		params: QueueRunNowRouteParams,
		body: JsonCommandBody,
	) => Promise<RouteFacadeResponse<unknown>> | RouteFacadeResponse<unknown>;
};

export const interruptMutationHandlers = {
	interrupt_cleanup_retry: async (context, params, request) => {
		const invalid = interruptMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		let body: unknown;
		try {
			body = JSON.parse(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body ?? new Uint8Array()));
		} catch {
			return jsonResponse(400, interruptRouteError(params.sessionId, "invalid_request", "cleanup_retry_request_invalid", "Provide a JSON requester for this exact admitted Command."));
		}
		return jsonResponseFromRoute(await (request.facades?.interrupt?.postInterruptCleanupRetryRoute ?? postInterruptCleanupRetryRoute)(context, params, body));
	},
	turn_interrupt: async (context, params, request) => {
		const invalid = interruptMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.interrupt?.postTurnInterruptRoute ?? postTurnInterruptRoute)(context, params, body.body));
	},
	queue_run_now: async (context, params, request) => {
		const invalid = interruptMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.interrupt?.postQueueRunNowRoute ?? postQueueRunNowRoute)(context, params, body.body));
	},
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_INTERRUPT_MUTATION_ROUTE_CATALOG>;

function interruptMutationPrecondition(context: AppServerContext, sessionId: string, request: MutationRequest): AppHttpJsonResponse | undefined {
	if (sessionId !== context.sessionId)
		return jsonResponse(404, interruptRouteError(sessionId, "not_found", "session_not_found", "Session is not hosted by this context."));
	if (request.query.size > 0)
		return jsonResponse(400, interruptRouteError(sessionId, "invalid_request", "interrupt_query_invalid", "Execution mutations do not accept query fields."));
}
