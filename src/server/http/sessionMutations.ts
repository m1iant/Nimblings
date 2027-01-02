import { z } from "zod";
import { postArchivedItemsRoute, type ArchiveChange } from "../sessions/archivedItems";
import { jsonResponse, jsonResponseFromRoute } from "./jsonResponse";
import { postSessionCreateRoute, type SessionCreateRouteParams } from "../sessions/sessionCommands";
import { postReopenHandBackRoute, postReopenHandBackRetryRoute } from "../sessions/reopenHandbackCommands";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { postSessionExecutionControlRoute, type SessionExecutionControlRouteParams } from "../sessions/sessionExecutionCommands";
import { postSessionKillRetryRoute, postSessionStopRoute } from "../sessions/sessionStopCommands";
import { type SessionKillRetryRouteParams, type SessionStopRouteParams } from "../sessions/sessionStopRouteContracts";
import { APP_SERVER_HTTP_SESSION_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { jsonCommandMutation, type MutationHandlers } from "./mutationHandlers";
import { type JsonCommandBody, type RouteFacadeResponse } from "./types";

export type AppServerSessionMutationRouteResponse =
	RouteFacadeResponse<unknown>;

export type AppServerSessionMutationRouteFacades = {
	postArchivedItemsRoute: (context: AppServerContext, params: { sessionId: string }, body: ArchiveChange) => AppServerSessionMutationRouteResponse | Promise<AppServerSessionMutationRouteResponse>;
	postReopenHandBackRoute: (context: AppServerContext, params: {sessionId: string}, body: JsonCommandBody) => Promise<AppServerSessionMutationRouteResponse> | AppServerSessionMutationRouteResponse;
	postReopenHandBackRetryRoute: (context: AppServerContext, params: {sessionId: string; actionId: string}, body: JsonCommandBody) => Promise<AppServerSessionMutationRouteResponse> | AppServerSessionMutationRouteResponse;
	postSessionExecutionControlRoute: (
		context: AppServerContext,
		params: SessionExecutionControlRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerSessionMutationRouteResponse>
		| AppServerSessionMutationRouteResponse;
	postSessionCreateRoute: (
		context: AppServerContext,
		params: SessionCreateRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerSessionMutationRouteResponse>
		| AppServerSessionMutationRouteResponse;
	postSessionStopRoute: (
		context: AppServerContext,
		params: SessionStopRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerSessionMutationRouteResponse>
		| AppServerSessionMutationRouteResponse;
	postSessionKillRetryRoute: (
		context: AppServerContext,
		params: SessionKillRetryRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerSessionMutationRouteResponse>
		| AppServerSessionMutationRouteResponse;
};

const archiveChangeSchema = z.object({
	kind: z.enum(["nimbling", "conversation", "graph"]),
	id: z.string().refine(id => id.trim().length > 0),
	archived: z.boolean(),
}).strict();

export const sessionMutationHandlers = {
	set_archived_item: async (context, params, request) => {
		if (params.sessionId !== context.sessionId) return jsonResponse(404, { status: "not_found", session_id: params.sessionId });
		let body: unknown;
		try { body = JSON.parse(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body ?? undefined)); }
		catch { return jsonResponse(400, { status: "invalid_request", code: "malformed_json", message: "Request body must be valid JSON." }); }
		const change = archiveChangeSchema.safeParse(body);
		if (!change.success)
			return jsonResponse(400, { status: "invalid_request", code: "archive_change_invalid" });
		return jsonResponseFromRoute(await (request.facades?.session?.postArchivedItemsRoute ?? postArchivedItemsRoute)(context, params, change.data));
	},
	reopen_handback: jsonCommandMutation((context, params, body, request) => (request.facades?.session?.postReopenHandBackRoute ?? postReopenHandBackRoute)(context, params, body)),
	reopen_handback_retry: jsonCommandMutation((context, params, body, request) => (request.facades?.session?.postReopenHandBackRetryRoute ?? postReopenHandBackRetryRoute)(context, params, body)),
	session_create: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.session?.postSessionCreateRoute ?? postSessionCreateRoute)(context, params, body), { hostedSession: false }),
	session_pause: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.session?.postSessionExecutionControlRoute ?? postSessionExecutionControlRoute)(context, { ...params, action: "pause" }, body)),
	session_continue: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.session?.postSessionExecutionControlRoute ?? postSessionExecutionControlRoute)(context, { ...params, action: "continue" }, body)),
	session_stop: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.session?.postSessionStopRoute ?? postSessionStopRoute)(context, { ...params, action: "stop" }, body)),
	session_kill: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.session?.postSessionStopRoute ?? postSessionStopRoute)(context, { ...params, action: "kill" }, body)),
	session_kill_retry: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.session?.postSessionKillRetryRoute ?? postSessionKillRetryRoute)(context, params, body)),
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_SESSION_MUTATION_ROUTE_CATALOG>;
