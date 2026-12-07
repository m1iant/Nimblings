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

export const sessionMutationHandlers = {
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
