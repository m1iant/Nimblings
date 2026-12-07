import { driveTurn } from "../captain/turnDriver";
import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import type {
	ExecutionControlCommandResult,
	ExecutionControlService,
	StartGraphVersionRunResult,
} from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { publishTargetUpdatedFromFlowRunControlResult } from "../live";
import {
	parseConversationPauseRouteBody,
	parseFlowRunControlRouteBody,
	parseFlowRunRouteBody,
	parseGraphVersionRunRouteBody,
	parseInputRequestAnswerRouteBody,
	parseRecoveryRouteBody,
} from "../http/routeBodyParsers";
import type { RouteFacadeResponse } from "../http/types";
import type {
	ConversationPauseCommandInput,
	ConversationPauseRouteParams,
	ConversationPauseRouteReadDTO,
	FlowRunControlCommandInput,
	FlowRunControlRouteParams,
	FlowRunControlRouteResponse,
	FlowRunRestartCommandInput,
	FlowRunRouteParams,
	FlowRunRouteResponse,
	GraphVersionRunRouteParams,
	GraphVersionRunRouteResponse,
	InputAnswerCommandInput,
	InputRequestAnswerRouteParams,
	InputRequestAnswerRouteResponse,
	RecoveryCommandInput,
	RecoveryRouteParams,
	RecoveryRouteResponse,
	RunGraphVersionCommandInput,
} from "./flowCommandRouteContracts";
import { flowRunControlResultToCommandDTO } from "./flowControlCommandResults";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../captain/captainFlowTerminalNotices";
import { kickFlowRunRuntimeAfterDurableCommand } from "../runtime/runtimeKick";

export async function runGraphVersionCommand(
	context: AppServerContext,
	input: RunGraphVersionCommandInput,
): Promise<CommandResultDTO> {
	const result = await context.flowRunService.startGraphVersionRun({
		graphId: input.graphId,
		graphVersionId: input.graphVersionId,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
	});

	if (result.status === "already_applied") {
		return commandResultDTOSchema.parse({
			status: "already_applied",
			current_ref: {
				kind: "flow_run",
				session_id: context.sessionId,
				flow_run_id: result.flowRunId,
			},
			read_model_hint: {
				kind: "flow_run_page",
				session_id: context.sessionId,
				flow_run_id: result.flowRunId,
			},
		});
	}

	if (result.status === "command_conflict") {
		return commandResultDTOSchema.parse({
			status: "command_conflict",
			existing_command_id: result.commandId,
			reason: "request_hash_mismatch",
		});
	}

	if (result.status === "retry_same") {
		return commandResultDTOSchema.parse({
			status: "accepted",
			command_id: result.commandId,
			command_type: "graph.run",
			target_ref: {
				kind: "graph_version",
				session_id: context.sessionId,
				graph_version_id: input.graphVersionId,
			},
			read_model_hint: {
				kind: "graph_version_page",
				session_id: context.sessionId,
				graph_version_id: input.graphVersionId,
			},
		});
	}

	if (result.status === "rejected") {
		const rejectionDetails =
			result.rejection?.code === "active_flow_run_exists"
				? {
						active_flow_run_id: result.rejection.activeFlowRunId,
						active_graph_version_id: result.rejection.activeGraphVersionId,
					}
				: result.rejection?.code === "teammate_refs_missing"
					? {
							teammate_ref_issues: result.rejection?.issues ?? [],
						}
						: result.rejection?.code === "flow_teammates_busy" ? result.rejection.details ?? {} : {};
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: result.commandId,
			command_type: "graph.run",
			error: {
				code: result.rejection?.code ?? "graph_version_run_rejected",
				message:
					result.rejection?.message ??
					"GraphVersion run was rejected before FlowRun start.",
				details: {
					graph_version_id: input.graphVersionId,
					...rejectionDetails,
				},
			},
			read_model_hint: {
				kind: "graph_version_page",
				session_id: context.sessionId,
				graph_version_id: input.graphVersionId,
			},
		});
	}

	await kickRunStartRuntimeOnce(context, result);

	return commandResultDTOSchema.parse({
		status: "accepted",
		command_id: result.commandId,
		command_type: "graph.run",
		target_ref: {
			kind: "flow_run",
			session_id: context.sessionId,
			flow_run_id: result.flowRunId,
		},
		read_model_hint: {
			kind: "flow_run_page",
			session_id: context.sessionId,
			flow_run_id: result.flowRunId,
		},
	});
}

async function kickRunStartRuntimeOnce(
	context: AppServerContext,
	result: StartGraphVersionRunResult,
): Promise<void> {
	if (!context.flowRuntimeService) return;
	if (result.status !== "accepted" || !result.flowRunId) return;

	await kickFlowRunRuntimeAfterDurableCommand(context, {
		flowRunId: result.flowRunId,
		reason: "after_start",
	});
}

export async function postGraphVersionRunRoute(
	context: AppServerContext,
	params: GraphVersionRunRouteParams,
	body: unknown,
): Promise<GraphVersionRunRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				graph_version_id: params.graphVersionId,
			},
		};
	}

	const parsed = parseGraphVersionRunRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	return {
		http_status: 200,
		body: await runGraphVersionCommand(context, {
			graphId: parsed.graphId,
			graphVersionId: params.graphVersionId,
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
		}),
	};
}

export async function postFlowRunRoute(
	context: AppServerContext,
	params: FlowRunRouteParams,
	body: unknown,
): Promise<FlowRunRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	const parsed = parseFlowRunRouteBody(context, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}
	if (!context.flowRunService.startSelectedFlowRun) {
		throw new Error("Normalized selected FlowRun service is unavailable.");
	}
	const result = await context.flowRunService.startSelectedFlowRun({
		graphId: parsed.graphId,
		clientCommandId: parsed.clientCommandId,
		requestedBy: parsed.requestedBy,
		...(parsed.continueFromNodeRunId ? { continueFromNodeRunId: parsed.continueFromNodeRunId } : {}),
		...(parsed.initialVariables ? { initialVariables: parsed.initialVariables } : {}),
	});
	if (result.status === "command_conflict") {
		return {
			http_status: 200,
			body: commandResultDTOSchema.parse({
				status: "command_conflict",
				existing_command_id: result.commandId,
				reason: "request_hash_mismatch",
			}),
		};
	}
	if (result.status === "rejected") {
		return {
			http_status: 200,
			body: commandResultDTOSchema.parse({
				status: "failed",
				command_id: result.commandId,
				command_type: "graph.run",
				error: {
					code: result.rejection?.code ?? "graph_run_rejected",
					message: result.rejection?.message ?? "FlowRun was rejected.",
					...(result.rejection?.code === "flow_teammates_busy" && result.rejection.details ? {details:result.rejection.details} : {}),
				},
				read_model_hint: {
					kind: "conversation_page",
					session_id: context.sessionId,
					conversation_id: parsed.conversationId,
				},
			}),
		};
	}
	if (result.status === "already_applied" && result.flowRunId) {
		return {
			http_status: 200,
			body: commandResultDTOSchema.parse({
				status: "already_applied",
				current_ref: {
					kind: "flow_run",
					session_id: context.sessionId,
					flow_run_id: result.flowRunId,
				},
				read_model_hint: {
					kind: "flow_run_page",
					session_id: context.sessionId,
					flow_run_id: result.flowRunId,
				},
			}),
		};
	}
	if (result.flowRunId) {
		await kickFlowRunRuntimeAfterDurableCommand(context, {
			flowRunId: result.flowRunId,
			reason: "after_start",
		});
	}
	return {
		http_status: 200,
		body: commandResultDTOSchema.parse({
			status: "accepted",
			command_id: result.commandId,
			command_type: "graph.run",
			...(result.flowRunId
				? {
						target_ref: {
							kind: "flow_run",
							session_id: context.sessionId,
							flow_run_id: result.flowRunId,
						},
					}
				: {}),
			read_model_hint: result.flowRunId
				? {
						kind: "flow_run_page",
						session_id: context.sessionId,
						flow_run_id: result.flowRunId,
					}
				: {
						kind: "conversation_page",
						session_id: context.sessionId,
						conversation_id: parsed.conversationId,
					},
		}),
	};
}

export async function postFlowRunPauseRoute(
	context: AppServerContext,
	params: FlowRunControlRouteParams,
	body: unknown,
): Promise<FlowRunControlRouteResponse> {
	return postFlowRunControlRoute(context, params, body, "pause");
}

export async function postFlowRunResumeRoute(
	context: AppServerContext,
	params: FlowRunControlRouteParams,
	body: unknown,
): Promise<FlowRunControlRouteResponse> {
	return postFlowRunControlRoute(context, params, body, "resume");
}

export async function postFlowRunCancelRoute(
	context: AppServerContext,
	params: FlowRunControlRouteParams,
	body: unknown,
): Promise<FlowRunControlRouteResponse> {
	return postFlowRunControlRoute(context, params, body, "cancel");
}

/** Restart a failed or interrupted Flow as a fresh FlowRun; the body may carry initial_variables. */
export async function postFlowRunRestartRoute(
	context: AppServerContext,
	params: FlowRunControlRouteParams,
	body: unknown,
): Promise<FlowRunControlRouteResponse> {
	return postFlowRunControlRoute(context, params, body, "restart");
}

/** "Interrupt the conversation": pause what the Conversation is doing now without ending it. */
export async function postConversationPauseRoute(
	context: AppServerContext,
	params: ConversationPauseRouteParams,
	body: unknown,
): Promise<RouteFacadeResponse<ConversationPauseRouteReadDTO>> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId, conversation_id: params.conversationId },
		};
	}
	const parsed = parseConversationPauseRouteBody(context, params, body);
	if (parsed.status === "invalid_request") return { http_status: 400, body: parsed };
	const result = await interruptConversationCommand(context, {
		conversationId: params.conversationId,
		clientCommandId: parsed.clientCommandId,
		requestedBy: parsed.requestedBy,
		...(parsed.expectedTurnId ? { expectedTurnId: parsed.expectedTurnId } : {}),
	});
	return { http_status: 200, body: result };
}

export async function postInputRequestAnswerRoute(
	context: AppServerContext,
	params: InputRequestAnswerRouteParams,
	body: unknown,
): Promise<InputRequestAnswerRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				input_request_id: params.inputRequestId,
			},
		};
	}

	const parsed = parseInputRequestAnswerRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	return {
		http_status: 200,
		body: await answerInputRequestCommand(context, {
			inputRequestId: params.inputRequestId,
			answer: parsed.answer,
			clientCommandId: parsed.clientCommandId,
			requestedBy: parsed.requestedBy,
		}),
	};
}

export async function postRecoveryCancelRoute(
	context: AppServerContext,
	params: RecoveryRouteParams,
	body: unknown,
): Promise<RecoveryRouteResponse> {
	return postRecoveryRoute(context, params, body, "cancel");
}

export async function postRecoveryRestartRoute(
	context: AppServerContext,
	params: RecoveryRouteParams,
	body: unknown,
): Promise<RecoveryRouteResponse> {
	return postRecoveryRoute(context, params, body, "restart");
}

async function postFlowRunControlRoute(
	context: AppServerContext,
	params: FlowRunControlRouteParams,
	body: unknown,
	action: "pause" | "resume" | "cancel" | "restart",
): Promise<FlowRunControlRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				flow_run_id: params.flowRunId,
			},
		};
	}

	const parsed = parseFlowRunControlRouteBody(context, params, body, action);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	const input = {
		flowRunId: params.flowRunId,
		clientCommandId: parsed.clientCommandId,
		requestedBy: parsed.requestedBy,
	};
	const result =
		action === "pause"
			? await pauseFlowRunCommand(context, input)
			: action === "resume"
				? await resumeFlowRunCommand(context, input)
				: action === "restart"
					? await restartFlowRunCommand(context, {
							...input,
							...(parsed.initialVariables !== undefined
								? { initialVariables: parsed.initialVariables }
								: {}),
						})
					: await cancelFlowRunCommand(context, input);
	return {
		http_status: 200,
		body: result,
	};
}

async function postRecoveryRoute(
	context: AppServerContext,
	params: RecoveryRouteParams,
	body: unknown,
	action: "restart" | "cancel",
): Promise<RecoveryRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}

	const parsed = parseRecoveryRouteBody(context, params, body, action);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: parsed,
		};
	}

	const input = {
		flowRunId: parsed.flowRunId,
		recoveryId: parsed.recoveryId,
		clientCommandId: parsed.clientCommandId,
		requestedBy: parsed.requestedBy,
		...(action === "restart" && parsed.initialVariables !== undefined
			? { initialVariables: parsed.initialVariables }
			: {}),
	};
	const result =
		action === "restart"
				? await recoveryRestartCommand(context, input)
				: await recoveryCancelCommand(context, input);
	return {
		http_status: 200,
		body: result,
	};
}

export async function pauseFlowRunCommand(
	context: AppServerContext,
	input: FlowRunControlCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	const result = await service.pauseFlowRun({
		flowRunId: input.flowRunId,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
	});
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

export async function resumeFlowRunCommand(
	context: AppServerContext,
	input: FlowRunControlCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	const result = await service.resumeFlowRun({
		flowRunId: input.flowRunId,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
	});
	await kickResumeRuntimeOnce(context, result);
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

export async function cancelFlowRunCommand(
	context: AppServerContext,
	input: FlowRunControlCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	let result: Awaited<ReturnType<typeof service.cancelFlowRun>>;
	try {
		result = await service.cancelFlowRun({
			flowRunId: input.flowRunId,
			clientCommandId: input.clientCommandId,
			requestedBy: input.requestedBy,
		});
	} finally {
		// A stopped Flow ended: Captain is told like for any other end, even when the live cleanup after the commit threw. Named by the
		// Flow, the scan runs only once its end is stored, and logs its own failure instead of hiding the cleanup's error.
		deliverCaptainFlowRunTerminalNoticesAndKick(context, input.flowRunId);
	}
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

export async function answerInputRequestCommand(
	context: AppServerContext,
	input: InputAnswerCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	const result = await service.answerInputRequest({
		inputRequestId: input.inputRequestId,
		answer: input.answer,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
	});
	await driveTurn(context, { kind: "input-answer", result });
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

export async function restartFlowRunCommand(
	context: AppServerContext,
	input: FlowRunRestartCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	const result = await service.restartFlowRun({
		flowRunId: input.flowRunId,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
		...(input.initialVariables !== undefined ? { initialVariables: input.initialVariables } : {}),
	});
	await kickRecoveryRestartRuntimeOnce(context, result);
	// Flow ends still owed to Captain go out now; a failed or interrupted source whose end is still owed is told it was replaced.
	deliverCaptainFlowRunTerminalNoticesAndKick(context);
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

export async function interruptConversationCommand(
	context: AppServerContext,
	input: ConversationPauseCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	const result = await service.interruptConversation({
		conversationId: input.conversationId,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
		...(input.expectedTurnId ? { expectedTurnId: input.expectedTurnId } : {}),
	});
	if (isAppliedControlResult(result) && result.turnId && !result.nodeRunId) {
		// A direct chat reply has already ended `interrupted` and its live model call was aborted by the flow service.
		// A Captain Turn ended the same way in the database, but its live execution belongs to the Captain runtime: abort it
		// here, so the blocked model call, foreground command or waiting spawn lets go now (the durable stop came first).
		const turn = context.db.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(result.turnId) as { status: string } | undefined;
		if (turn?.status === "interrupted") context.captainInteractionService?.abortFencedTurn?.(result.turnId);
	}
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

export async function recoveryRestartCommand(
	context: AppServerContext,
	input: RecoveryCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	const result = await service.recoveryRestart(input);
	await kickRecoveryRestartRuntimeOnce(context, result);
	deliverCaptainFlowRunTerminalNoticesAndKick(context);
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

async function kickRecoveryRestartRuntimeOnce(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
): Promise<void> {
	if (
		!context.flowRuntimeService ||
		(result.commandType !== "recovery.restart" && result.commandType !== "flow_run.restart") ||
		!isAppliedControlResult(result) ||
		!isAutoRunnableFlowRunStatus(result.targetStatus) ||
		!result.flowRunId
	) {
		return;
	}
	await kickFlowRunRuntimeAfterDurableCommand(context, {
		flowRunId: result.flowRunId,
		reason: "after_resume",
	});
}

async function kickResumeRuntimeOnce(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
): Promise<void> {
	if (!context.flowRuntimeService) return;
	if (
		result.commandType !== "flow_run.resume"
	) {
		return;
	}
	if (!isAppliedControlResult(result)) return;
	if (!isAutoRunnableFlowRunStatus(result.targetStatus)) return;
	if (!result.flowRunId) return;

	await kickFlowRunRuntimeAfterDurableCommand(context, {
		flowRunId: result.flowRunId,
		reason: "after_resume",
	});
}

function isAppliedControlResult(result: ExecutionControlCommandResult): boolean {
	return result.status === "completed" || result.status === "already_applied";
}

function isAutoRunnableFlowRunStatus(
	status: ExecutionControlCommandResult["targetStatus"],
): boolean {
	return (
		status === "queued" || status === "running" || status === "waiting_agent"
	);
}

export async function recoveryCancelCommand(
	context: AppServerContext,
	input: RecoveryCommandInput,
): Promise<CommandResultDTO> {
	const service = requireExecutionControlService(context);
	const result = await service.recoveryCancel({
		flowRunId: input.flowRunId,
		recoveryId: input.recoveryId,
		clientCommandId: input.clientCommandId,
		requestedBy: input.requestedBy,
	});
	deliverCaptainFlowRunTerminalNoticesAndKick(context);
	publishTargetUpdatedFromFlowRunControlResult(context, result);
	return flowRunControlResultToCommandDTO(context, result);
}

function requireExecutionControlService(
	context: AppServerContext,
): ExecutionControlService {
	if (!context.executionControlService) {
		throw new Error("Flow control service is not configured");
	}
	return context.executionControlService;
}
