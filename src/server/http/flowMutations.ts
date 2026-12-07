import { type AppServerContext } from "../bootstrap/contextTypes";
import { postConversationPauseRoute, postFlowRunCancelRoute, postFlowRunPauseRoute, postFlowRunRestartRoute, postFlowRunResumeRoute, postInputRequestAnswerRoute, postRecoveryCancelRoute, postRecoveryRestartRoute } from "../flowRuns/flowCommandHandlers";
import { APP_SERVER_HTTP_FLOW_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { jsonCommandMutation, type MutationHandlers } from "./mutationHandlers";
import { type RouteFacadeResponse } from "./types";

export type AppServerFlowRunMutationRouteResponse = RouteFacadeResponse<unknown>;

export type AppServerFlowRunMutationRouteFacades = {
	postFlowRunPauseRoute: FlowRunControlFacade;
	postFlowRunResumeRoute: FlowRunControlFacade;
	postFlowRunCancelRoute: FlowRunControlFacade;
	postFlowRunRestartRoute: FlowRunControlFacade;
	postConversationPauseRoute: ConversationPauseFacade;
	postInputRequestAnswerRoute: InputRequestAnswerFacade;
	postRecoveryRestartRoute: RecoveryFacade;
	postRecoveryCancelRoute: RecoveryFacade;
};

type FlowRunControlFacade = (
	context: AppServerContext,
	params: { sessionId: string; flowRunId: string },
	body: unknown,
) =>
	| Promise<AppServerFlowRunMutationRouteResponse>
	| AppServerFlowRunMutationRouteResponse;

type ConversationPauseFacade = (
	context: AppServerContext,
	params: { sessionId: string; conversationId: string },
	body: unknown,
) =>
	| Promise<AppServerFlowRunMutationRouteResponse>
	| AppServerFlowRunMutationRouteResponse;

type InputRequestAnswerFacade = (
	context: AppServerContext,
	params: { sessionId: string; inputRequestId: string },
	body: unknown,
) =>
	| Promise<AppServerFlowRunMutationRouteResponse>
	| AppServerFlowRunMutationRouteResponse;

type RecoveryFacade = (
	context: AppServerContext,
	params: { sessionId: string },
	body: unknown,
) =>
	| Promise<AppServerFlowRunMutationRouteResponse>
	| AppServerFlowRunMutationRouteResponse;

export const flowRunMutationHandlers = {
	flow_pause: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postFlowRunPauseRoute ?? postFlowRunPauseRoute)(context, params, body), { notFoundIds: { flow_run_id: "flowRunId" } }),
	flow_resume: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postFlowRunResumeRoute ?? postFlowRunResumeRoute)(context, params, body), { notFoundIds: { flow_run_id: "flowRunId" } }),
	flow_cancel: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postFlowRunCancelRoute ?? postFlowRunCancelRoute)(context, params, body), { notFoundIds: { flow_run_id: "flowRunId" } }),
	flow_restart: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postFlowRunRestartRoute ?? postFlowRunRestartRoute)(context, params, body), { notFoundIds: { flow_run_id: "flowRunId" } }),
	conversation_pause: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postConversationPauseRoute ?? postConversationPauseRoute)(context, params, body), { notFoundIds: { conversation_id: "conversationId" } }),
	input_request_answer: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postInputRequestAnswerRoute ?? postInputRequestAnswerRoute)(context, params, body), { notFoundIds: { input_request_id: "inputRequestId" } }),
	recovery_restart: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postRecoveryRestartRoute ?? postRecoveryRestartRoute)(context, params, body)),
	recovery_cancel: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.flow?.postRecoveryCancelRoute ?? postRecoveryCancelRoute)(context, params, body)),
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_FLOW_MUTATION_ROUTE_CATALOG>;
