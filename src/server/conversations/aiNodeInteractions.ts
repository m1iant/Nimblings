import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import type { ExecutionControlCommandResult } from "../../execution";
import type {
	AppServerContext,
} from "../bootstrap/contextTypes";
import { publishTargetUpdatedFromFlowRunControlResult } from "../live";
import { flowRunControlResultToCommandDTO } from "../flowRuns/flowControlCommandResults";
import { kickFlowRunRuntimeAfterDurableCommand } from "../runtime/runtimeKick";
import { routeConversationMessage, routedCommandResultDTO } from "./conversationMessageRouting";
import type { TransportConversationInput } from "../../core";

export type AINodeInteractionRequestedBy = {
	actorId: string;
	conversationId?: string;
	turnId?: string;
};

export type AINodeMessageServiceInput = {
	sessionId: string;
	projectRoot?: string;
	commandId: string;
	clientCommandId: string;
	nodeRunId: string;
	messageText: string;
	inputContent?: TransportConversationInput;
	requestedBy: AINodeInteractionRequestedBy;
};

export type AINodeContinueServiceInput = {
	sessionId: string;
	projectRoot?: string;
	commandId: string;
	clientCommandId: string;
	nodeRunId: string;
	handoffText?: string;
	requestedBy: AINodeInteractionRequestedBy;
};

export type AINodeInteractionService = {
	submitMessage(
		input: AINodeMessageServiceInput,
	): Promise<CommandResultDTO> | CommandResultDTO;
	continueAfterTurn(
		input: AINodeContinueServiceInput,
	): Promise<CommandResultDTO> | CommandResultDTO;
};

export function createFlowRunAINodeInteractionService(
	context: AppServerContext,
): AINodeInteractionService {
	return {
		async submitMessage(input) {
			const service = context.executionControlService?.submitAINodeUserMessage;
			if (!service) {
				return missingAINodeMessageServiceDTO(input);
			}
			// The message follows the room of the node's agent, as it does from the
			// Teammate page: Guide while it works, Send now while a questionnaire waits.
			const conversation = context.db.sqlite
				.prepare("SELECT conversation_id FROM turns WHERE node_run_id=? ORDER BY turn_ordinal DESC LIMIT 1")
				.get(input.nodeRunId) as { conversation_id: string } | null | undefined;
			if (conversation) {
				const routed = routeConversationMessage(context, {
					conversationId: conversation.conversation_id,
					clientCommandId: input.clientCommandId,
					inputContent: input.inputContent ?? { parts: [{ type: "text", text: input.messageText }] },
				});
				if (routed.route === "guide" || routed.route === "send_now" || routed.route === "blocked")
					return routedCommandResultDTO(context, routed, input.clientCommandId);
			}

			const result = await service({
				nodeRunId: input.nodeRunId,
				messageText: input.messageText,
				inputContent: input.inputContent,
				clientCommandId: input.clientCommandId,
				requestedBy: input.requestedBy,
			});
			await kickAINodeMessageRuntimeOnce(context, result);
			publishTargetUpdatedFromFlowRunControlResult(context, result);
			return flowRunControlResultToCommandDTO(context, result);
		},
		async continueAfterTurn(input) {
			const service = context.executionControlService?.continueAINodeAfterTurn;
			if (!service) {
				return missingAINodeContinueServiceDTO(input);
			}

			const result = await service({
				nodeRunId: input.nodeRunId,
				handoffText: input.handoffText,
				clientCommandId: input.clientCommandId,
				requestedBy: input.requestedBy,
			});
			await kickAINodeContinueRuntimeOnce(context, result);
			publishTargetUpdatedFromFlowRunControlResult(context, result);
			return flowRunControlResultToCommandDTO(context, result);
		},
	};
}

function missingAINodeMessageServiceDTO(
	input: AINodeMessageServiceInput,
): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: input.commandId,
		command_type: "ai_node.message",
		error: {
			code: "ai_node_message_service_missing",
			message:
				"Flow control service does not support AINode messages for this AppServer.",
			details: {
				session_id: input.sessionId,
				node_run_id: input.nodeRunId,
			},
		},
	});
}

function missingAINodeContinueServiceDTO(
	input: AINodeContinueServiceInput,
): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: input.commandId,
		command_type: "ai_node.continue",
		error: {
			code: "ai_node_continue_service_missing",
			message:
				"Flow control service does not support AINode continue for this AppServer.",
			details: {
				session_id: input.sessionId,
				node_run_id: input.nodeRunId,
			},
		},
	});
}

async function kickAINodeMessageRuntimeOnce(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
): Promise<void> {
	if (result.commandType !== "ai_node.message") return;
	if (result.status === "retry_same") {
		// The message waits in the Conversation queue; the agent runtime turns it
		// into a direct chat Turn once the Conversation is idle.
		await context.agentRuntime?.drainReadyTurns();
		if (result.runtimeWakeFlowRunId && context.flowRuntimeService) {
			await kickFlowRunRuntimeAfterDurableCommand(context, {
				flowRunId: result.runtimeWakeFlowRunId,
				reason: "after_ai_node_message",
			});
		}
		return;
	}
	if (!context.flowRuntimeService) return;
	if (!isAppliedControlResult(result)) return;
	if (!isAutoRunnableFlowRunStatus(result.targetStatus) || !result.flowRunId)
		return;

	await kickFlowRunRuntimeAfterDurableCommand(context, {
		flowRunId: result.flowRunId,
		reason: "after_ai_node_message",
	});
}

async function kickAINodeContinueRuntimeOnce(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
): Promise<void> {
	if (!context.flowRuntimeService) return;
	if (result.commandType !== "ai_node.continue") return;
	if (result.status === "retry_same" && result.runtimeWakeFlowRunId) {
		await kickFlowRunRuntimeAfterDurableCommand(context, {
			flowRunId: result.runtimeWakeFlowRunId,
			reason: "after_interaction_continue",
		});
		return;
	}
	if (!isAppliedControlResult(result)) return;
	if (!isAutoRunnableFlowRunStatus(result.targetStatus) || !result.flowRunId)
		return;

	await kickFlowRunRuntimeAfterDurableCommand(context, {
		flowRunId: result.flowRunId,
		reason: "after_interaction_continue",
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
