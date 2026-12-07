import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	TeammateCreateRouteParams,
	TeammateDeleteRouteParams,
	TeammateMutationRouteReadDTO,
	TeammateMutationRouteResponse,
	TeammateRefreshRouteParams,
	TeammateUpdateRouteParams,
} from "../settings/teammateRouteContracts";
import type {
	FlowRunControlRouteParams,
	FlowRunControlRouteReadDTO,
	FlowRunRouteReadDTO,
	GraphVersionRunRouteParams,
	GraphVersionRunRouteReadDTO,
	InputRequestAnswerRouteParams,
	InputRequestAnswerRouteReadDTO,
	RecoveryRouteParams,
	RecoveryRouteReadDTO,
} from "../flowRuns/flowCommandRouteContracts";
import type {
	GraphPreviewRouteReadDTO,
} from "../graphs/graphPreviewRouteContracts";
import type {
	CaptainUserMessageRouteReadDTO,
} from "../captain/captainMessageRouteContracts";
import type {
	ShellProcessStopRouteParams,
	ShellProcessStopRouteReadDTO,
} from "../operations/operationRouteContracts";

export function invalidFlowRunRouteRequest(
	context: AppServerContext,
	error: { code: string; message: string },
): Extract<FlowRunRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		code: error.code,
		message: error.message,
	};
}

export function invalidGraphVersionRunRouteRequest(
	context: AppServerContext,
	params: GraphVersionRunRouteParams,
	error: { code: string; message: string },
): Extract<GraphVersionRunRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		graph_version_id: params.graphVersionId,
		code: error.code,
		message: error.message,
	};
}

export function invalidGraphPreviewRouteRequest(
	context: AppServerContext,
	error: { code: string; message: string },
): Extract<GraphPreviewRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		code: error.code,
		message: error.message,
	};
}

export function invalidCaptainUserMessageRouteRequest(
	context: Pick<AppServerContext, "sessionId">,
	error: { code: string; message: string },
): Extract<CaptainUserMessageRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		code: error.code,
		message: error.message,
	};
}

export function invalidFlowRunControlRouteRequest(
	context: AppServerContext,
	params: FlowRunControlRouteParams,
	error: { code: string; message: string },
): Extract<FlowRunControlRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		flow_run_id: params.flowRunId,
		code: error.code,
		message: error.message,
	};
}

export function invalidInputRequestAnswerRouteRequest(
	context: AppServerContext,
	params: InputRequestAnswerRouteParams,
	error: { code: string; message: string },
): Extract<InputRequestAnswerRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		input_request_id: params.inputRequestId,
		code: error.code,
		message: error.message,
	};
}

export function invalidRecoveryRouteRequest(
	context: AppServerContext,
	ignoredParams: RecoveryRouteParams,
	error: {
		code: string;
		message: string;
		flowRunId?: string;
		recoveryId?: string;
	},
): Extract<RecoveryRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		flow_run_id: error.flowRunId,
		recovery_id: error.recoveryId,
		code: error.code,
		message: error.message,
	};
}

export function invalidShellProcessStopRouteRequest(
	context: AppServerContext,
	params: ShellProcessStopRouteParams,
	error: { code: string; message: string },
): Extract<ShellProcessStopRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		operation_id: params.operationId,
		code: error.code,
		message: error.message,
	};
}

export function invalidTeammateMutationRouteRequest(
	context: AppServerContext,
	params:
		| TeammateCreateRouteParams
		| TeammateUpdateRouteParams
		| TeammateDeleteRouteParams
		| TeammateRefreshRouteParams,
	error: { code: string; message: string; teammateId?: string },
): Extract<TeammateMutationRouteReadDTO, { status: "invalid_request" }> {
	const teammateId =
		error.teammateId ??
		("teammateId" in params ? params.teammateId : undefined);
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		teammate_id: teammateId,
		code: error.code,
		message: error.message,
	};
}

export function teammateMutationRouteNotFound(params: {
	sessionId: string;
	teammateId?: string;
}): TeammateMutationRouteResponse {
	return {
		http_status: 404,
		body: {
			status: "not_found",
			session_id: params.sessionId,
			teammate_id: params.teammateId,
		},
	};
}
