import { type AppServerContext } from "../bootstrap/contextTypes";
import { postQueueManagementRoute } from "../conversations/queueCommandHandlers";
import { postQueueGuideRoute } from "../conversations/steerCommandHandlers";
import { queueRouteError } from "../conversations/queuePages";
import { type QueueEditRouteParams, type QueueManagementRouteParams, type QueuePageRouteParams } from "../conversations/queueRouteContracts";
import { jsonResponse, jsonResponseFromRoute, parseJsonCommandBody } from "./jsonResponse";
import { APP_SERVER_HTTP_QUEUE_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { type AppHttpJsonResponse, type JsonCommandBody, type RouteFacadeResponse } from "./types";
import { type MutationHandlers, type MutationRequest } from "./mutationHandlers";

export type AppServerQueueMutationRouteFacades = {
	postQueueGuideRoute: (
		context: AppServerContext,
		params: { sessionId: string },
		body: JsonCommandBody,
	) => Promise<RouteFacadeResponse<unknown>> | RouteFacadeResponse<unknown>;
	postQueueManagementRoute: (
		context: AppServerContext,
		params: QueueManagementRouteParams,
		body: JsonCommandBody,
	) => Promise<RouteFacadeResponse<unknown>> | RouteFacadeResponse<unknown>;
};

export const queueMutationHandlers = {
	queue_guide: async (context, params, request) => {
		const invalid = queueMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.queue?.postQueueGuideRoute ?? postQueueGuideRoute)(context, { sessionId: params.sessionId }, body.body));
	},
	queue_cancel: async (context, params, request) => {
		const invalid = queueMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.queue?.postQueueManagementRoute ?? postQueueManagementRoute)(context, { sessionId: params.sessionId, action: "cancel" }, body.body));
	},
	queue_clear: async (context, params, request) => {
		const invalid = queueMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.queue?.postQueueManagementRoute ?? postQueueManagementRoute)(context, { sessionId: params.sessionId, action: "clear" }, body.body));
	},
	queue_edit: async (context, params, request) => {
		const invalid = queueMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.queue?.postQueueManagementRoute ?? postQueueManagementRoute)(context, { sessionId: params.sessionId, action: "edit" }, body.body));
	},
	queue_move: async (context, params, request) => {
		const invalid = queueMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.queue?.postQueueManagementRoute ?? postQueueManagementRoute)(context, { sessionId: params.sessionId, action: "move" }, body.body));
	},
	queue_hold: async (context, params, request) => {
		const invalid = queueMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.queue?.postQueueManagementRoute ?? postQueueManagementRoute)(context, { sessionId: params.sessionId, action: "hold" }, body.body));
	},
	queue_release: async (context, params, request) => {
		const invalid = queueMutationPrecondition(context, params.sessionId, request);
		if (invalid) return invalid;
		const body = parseJsonCommandBody(request);
		if (body.status === "invalid_request") return body.response;
		return jsonResponseFromRoute(await (request.facades?.queue?.postQueueManagementRoute ?? postQueueManagementRoute)(context, { sessionId: params.sessionId, action: "release" }, body.body));
	},
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_QUEUE_MUTATION_ROUTE_CATALOG>;

function queueMutationPrecondition(context: AppServerContext, sessionId: string, request: MutationRequest): AppHttpJsonResponse | undefined {
	if (sessionId !== context.sessionId)
		return jsonResponse(404, queueRouteError(sessionId, "not_found", "session_not_found", "Session is not hosted by this context."));
	if (request.query.size > 0)
		return jsonResponse(400, queueRouteError(sessionId, "invalid_request", "queue_query_invalid", "Queue management does not accept query fields."));
}

export function queueReadParams(
	sessionId: string,
	query: URLSearchParams,
): QueuePageRouteParams | null {
	if (!exactQuery(query, ["queue_scope"], ["limit", "cursor"])) return null;
	const limit = query.has("limit")
		? exactInteger(query.get("limit"))
		: undefined;
	if (limit === null) return null;
	return {
		sessionId,
		queueScope: query.get("queue_scope") ?? "",
		...(limit !== undefined ? { limit } : {}),
		...(query.has("cursor") ? { cursor: query.get("cursor") ?? "" } : {}),
	};
}
export function queueEditReadParams(
	sessionId: string,
	commandId: string,
	query: URLSearchParams,
): QueueEditRouteParams | null {
	if (!exactQuery(query, ["queue_scope", "expected_snapshot_event_seq"], []))
		return null;
	const seq = exactInteger(query.get("expected_snapshot_event_seq"));
	return seq === null
		? null
		: {
			sessionId,
			commandId,
			queueScope: query.get("queue_scope") ?? "",
			expectedSnapshotEventSeq: seq,
		};
}
function exactQuery(
	query: URLSearchParams,
	required: string[],
	optional: string[],
): boolean {
	return (
		required.every((key) => query.getAll(key).length === 1) &&
		[...query.keys()].every(
			(key) =>
				(required.includes(key) || optional.includes(key)) &&
				query.getAll(key).length === 1,
		)
	);
}
function exactInteger(value: string | null): number | null {
	if (value === null || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
	const result = Number(value);
	return Number.isSafeInteger(result) ? result : null;
}
