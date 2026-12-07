import { deleteTeammateRoute, patchTeammateUpdateRoute, postTeammateCreateRoute, postTeammatesRefreshRoute } from "../settings/teammateCommands";
import { postAgentSpawnStopRoute } from "../runtime/backgroundAgentStop";
import { postToolCallMoveToBackgroundRoute } from "../operations/toolCallBackground";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { postShellProcessConfirmEndedRoute, postShellProcessStopRoute } from "../operations/operationShell";
import { type TeammateCreateRouteParams, type TeammateDeleteRouteParams, type TeammateRefreshRouteParams, type TeammateUpdateRouteParams } from "../settings/teammateRouteContracts";
import { type AgentSpawnStopRouteParams, type ShellProcessStopRouteParams } from "../operations/operationRouteContracts";
import { APP_SERVER_HTTP_TEAMMATE_SHELL_MUTATION_ROUTE_CATALOG } from "./publicRouteCatalog";
import { jsonCommandMutation, type MutationHandlers } from "./mutationHandlers";
import { type JsonCommandBody, type RouteFacadeResponse } from "./types";

export type AppServerTeammateShellMutationRouteResponse =
	RouteFacadeResponse<unknown>;

export type AppServerTeammateShellMutationRouteFacades = {
	postTeammateCreateRoute: (
		context: AppServerContext,
		params: TeammateCreateRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
	patchTeammateUpdateRoute: (
		context: AppServerContext,
		params: TeammateUpdateRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
	deleteTeammateRoute: (
		context: AppServerContext,
		params: TeammateDeleteRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
	postTeammatesRefreshRoute: (
		context: AppServerContext,
		params: TeammateRefreshRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
	postShellProcessStopRoute: (
		context: AppServerContext,
		params: ShellProcessStopRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
	postShellProcessConfirmEndedRoute: (
		context: AppServerContext,
		params: ShellProcessStopRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
	postAgentSpawnStopRoute: (
		context: AppServerContext,
		params: AgentSpawnStopRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
	postToolCallMoveToBackgroundRoute: (
		context: AppServerContext,
		params: ShellProcessStopRouteParams,
		body: JsonCommandBody,
	) =>
		| Promise<AppServerTeammateShellMutationRouteResponse>
		| AppServerTeammateShellMutationRouteResponse;
};

export const teammateShellMutationHandlers = {
	teammate_create: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.postTeammateCreateRoute ?? postTeammateCreateRoute)(context, params, body)),
	teammate_update: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.patchTeammateUpdateRoute ?? patchTeammateUpdateRoute)(context, params, body), { notFoundIds: { teammate_id: "teammateId" } }),
	teammate_delete: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.deleteTeammateRoute ?? deleteTeammateRoute)(context, params, body), { notFoundIds: { teammate_id: "teammateId" } }),
	teammates_refresh: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.postTeammatesRefreshRoute ?? postTeammatesRefreshRoute)(context, params, body)),
	shell_process_stop: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.postShellProcessStopRoute ?? postShellProcessStopRoute)(context, params, body), { notFoundIds: { operation_id: "operationId" } }),
	shell_process_confirm_ended: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.postShellProcessConfirmEndedRoute ?? postShellProcessConfirmEndedRoute)(context, params, body), { notFoundIds: { operation_id: "operationId" } }),
	agent_spawn_stop: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.postAgentSpawnStopRoute ?? postAgentSpawnStopRoute)(context, params, body), { notFoundIds: { agent_spawn_id: "agentSpawnId" } }),
	tool_call_move_to_background: jsonCommandMutation((context, params, body, request) =>
		(request.facades?.teammateShell?.postToolCallMoveToBackgroundRoute ?? postToolCallMoveToBackgroundRoute)(context, params, body), { notFoundIds: { operation_id: "operationId" } }),
} satisfies MutationHandlers<typeof APP_SERVER_HTTP_TEAMMATE_SHELL_MUTATION_ROUTE_CATALOG>;
