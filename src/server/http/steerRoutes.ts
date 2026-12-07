import { type AppServerContext } from "../bootstrap/contextTypes";
import { postTurnSteerActionRoute, postTurnSteerRoute } from "../conversations/steerCommandHandlers";
import { steerRouteError } from "../conversations/steerPages";
import { type TurnSteerActionRouteParams, type TurnSteerRouteParams, type TurnSteersRouteParams } from "../conversations/steerRouteContracts";
import { jsonResponse, jsonResponseFromRoute, parseJsonCommandBody } from "./jsonResponse";
import { APP_SERVER_HTTP_STEER_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { type AppHttpJsonResponse, type JsonCommandBody, type RouteFacadeResponse } from "./types";
import { type MutationHandlers, type MutationRequest } from "./mutationHandlers";

export type AppServerSteerMutationRouteFacades = {
	postTurnSteerRoute: (
		context: AppServerContext,
		params: TurnSteerRouteParams,
		body: JsonCommandBody,
	) => Promise<RouteFacadeResponse<unknown>> | RouteFacadeResponse<unknown>;
	postTurnSteerActionRoute: (
		context: AppServerContext,
		params: TurnSteerActionRouteParams,
		body: JsonCommandBody,
	) => Promise<RouteFacadeResponse<unknown>> | RouteFacadeResponse<unknown>;
};

export const steerMutationHandlers = {
	turn_steer: async (context, params, request) => {
		const invalid = steerMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.steer?.postTurnSteerRoute ?? postTurnSteerRoute)(context, params, body.body));
	},
	steer_cancel: async (context, params, request) => {
		const invalid = steerMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.steer?.postTurnSteerActionRoute ?? postTurnSteerActionRoute)(context, { ...params, action: "cancel" }, body.body));
	},
	steer_retarget: async (context, params, request) => {
		const invalid = steerMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.steer?.postTurnSteerActionRoute ?? postTurnSteerActionRoute)(context, { ...params, action: "retarget" }, body.body));
	},
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_STEER_MUTATION_ROUTE_CATALOG>;

function steerMutationPrecondition(context: AppServerContext, sessionId: string, request: MutationRequest): AppHttpJsonResponse | undefined {
	if (sessionId !== context.sessionId)
		return jsonResponse(404, steerRouteError(sessionId, "not_found", "session_not_found", "Session is not hosted by this context."));
	if (request.query.size > 0)
		return jsonResponse(400, steerRouteError(sessionId, "invalid_request", "steer_query_invalid", "Steer mutations do not accept query fields."));
}

export function turnSteersReadParams(
	sessionId: string,
	conversationId: string,
	query: URLSearchParams,
): TurnSteersRouteParams | null {
	if (
		[...query.keys()].some(
			(key) =>
				!["turn_id", "snapshot_event_seq", "limit", "cursor"].includes(key) ||
				query.getAll(key).length !== 1,
		)
	)
		return null;
	const values: TurnSteersRouteParams = { sessionId, conversationId };
	if (query.has("turn_id")) values.turnId = query.get("turn_id") ?? "";
	if (query.has("cursor")) values.cursor = query.get("cursor") ?? "";
	for (const [key, name] of [
		["snapshot_event_seq", "snapshotEventSeq"],
		["limit", "limit"],
	] as const) {
		if (!query.has(key)) continue;
		const raw = query.get(key) ?? "";
		if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))
			return null;
		values[name] = Number(raw);
	}
	return values;
}
