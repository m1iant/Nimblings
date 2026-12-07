import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import type { ExecutionControlCommandResult } from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";

export function flowRunControlResultToCommandDTO(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
): CommandResultDTO {
	const hint = result.flowRunId
		? {
				kind: "flow_run_page",
				session_id: context.sessionId,
				flow_run_id: result.flowRunId,
			}
		: undefined;
	const resultRef = commandResultRuntimeRef(context, result);

	if (result.status === "already_applied") {
		return commandResultDTOSchema.parse({
			status: "already_applied",
			current_ref: resultRef,
			read_model_hint: hint,
		});
	}

	if (result.status === "failed") {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: result.commandId,
			command_type: result.commandType,
			error: {
				code: result.diagnostics?.[0]?.code ?? "FLOW_CONTROL_FAILED",
				message:
					result.diagnostics?.[0]?.message ?? "Flow control command failed",
				...(result.diagnostics?.[0]?.details ? {details:result.diagnostics[0].details} : {}),
			},
			read_model_hint: hint,
		});
	}

	if (result.status === "retry_same") {
		return commandResultDTOSchema.parse({
			status: "accepted",
			command_id: result.commandId,
			command_type: result.commandType,
			target_ref: resultRef,
			read_model_hint: hint,
		});
	}

	if (result.status === "command_conflict") {
		return commandResultDTOSchema.parse({
			status: "command_conflict",
			existing_command_id: result.commandId,
			reason: "request_hash_mismatch",
		});
	}

	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: result.commandId,
		command_type: result.commandType,
		result_ref: resultRef,
		read_model_hint: hint,
	});
}

function commandResultRuntimeRef(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
) {
	if (result.commandType === "input_request.answer" && result.inputRequestId) {
		return {
			kind: "input_request",
			session_id: context.sessionId,
			input_request_id: result.inputRequestId,
		};
	}
	if (result.commandType === "ai_node.message" && result.messageId) {
		return {
			kind: "message",
			session_id: context.sessionId,
			message_id: result.messageId,
			conversation_id: result.conversationId,
		};
	}
	const nodeRunId = commandResultNodeRunId(result);
	if (
		(result.commandType === "ai_node.continue" ||
			result.commandType === "ai_node.message") &&
		result.flowRunId &&
		nodeRunId
	) {
		return {
			kind: "node_run",
			session_id: context.sessionId,
			flow_run_id: result.flowRunId,
			node_run_id: nodeRunId,
		};
	}
	if (result.commandType === "conversation.interrupt" && !result.flowRunId && result.conversationId) {
		// Interrupting direct chat touches no FlowRun: the interrupted Turn is the result.
		return result.turnId
			? { kind: "conversation_turn", session_id: context.sessionId, conversation_id: result.conversationId, turn_id: result.turnId }
			: { kind: "conversation", session_id: context.sessionId, conversation_id: result.conversationId };
	}
	if (!result.flowRunId) return undefined;
	return {
		kind: "flow_run",
		session_id: context.sessionId,
		flow_run_id: result.flowRunId,
	};
}

function commandResultNodeRunId(
	result: ExecutionControlCommandResult,
): string | undefined {
	const nodeRunId = (result as { nodeRunId?: unknown }).nodeRunId;
	return typeof nodeRunId === "string" && nodeRunId.length > 0
		? nodeRunId
		: undefined;
}
