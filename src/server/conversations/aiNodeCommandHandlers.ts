import { parseTransportConversationInput, conversationInputText, type TransportConversationInput } from "../../core";
import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import type {
	AppServerContext,
} from "../bootstrap/contextTypes";
import type {
	AINodeContinueServiceInput,
	AINodeInteractionRequestedBy,
	AINodeMessageServiceInput,
} from "./aiNodeInteractions";
import {
	optionalString,
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
} from "../http/routeBodyPrimitives";
import { reservedClientCommandIdRefusal } from "../http/routeBodyParsers";

export type AINodeRouteParams = {
	sessionId: string;
	nodeRunId: string;
};

export type AINodeMessageCommandInput = {
	nodeRunId: string;
	clientCommandId: string;
	messageText: string;
	inputContent?: TransportConversationInput;
	requestedBy: AINodeInteractionRequestedBy;
};

export type AINodeContinueCommandInput = {
	nodeRunId: string;
	clientCommandId: string;
	handoffText?: string;
	requestedBy: AINodeInteractionRequestedBy;
};

export type AINodeRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			node_run_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			node_run_id: string;
	  };

export type AINodeRouteResponse = {
	http_status: 200 | 400 | 404;
	body: AINodeRouteReadDTO;
};

type ParsedAINodeMessageRouteBody =
	| ({
			status: "ok";
	  } & AINodeMessageCommandInput)
	| Extract<AINodeRouteReadDTO, { status: "invalid_request" }>;

type ParsedAINodeContinueRouteBody =
	| ({
			status: "ok";
	  } & AINodeContinueCommandInput)
	| Extract<AINodeRouteReadDTO, { status: "invalid_request" }>;

export async function postAINodeMessageRoute(
	context: AppServerContext,
	params: AINodeRouteParams,
	body: unknown,
): Promise<AINodeRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return aiNodeRouteNotFound(params);
	}

	const parsed = parseAINodeMessageRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}

	return {
		http_status: 200,
		body: await submitAINodeMessageCommand(context, parsed),
	};
}

export async function postAINodeContinueRoute(
	context: AppServerContext,
	params: AINodeRouteParams,
	body: unknown,
): Promise<AINodeRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return aiNodeRouteNotFound(params);
	}

	const parsed = parseAINodeContinueRouteBody(context, params, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}

	return {
		http_status: 200,
		body: await continueAINodeAfterTurnCommand(context, parsed),
	};
}

export async function submitAINodeMessageCommand(
	context: AppServerContext,
	input: AINodeMessageCommandInput,
): Promise<CommandResultDTO> {
	if (!context.aiNodeInteractionService) {
		return missingAINodeServiceDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "ai_node.message",
			nodeRunId: input.nodeRunId,
		});
	}

	try {
		return commandResultDTOSchema.parse(
			await context.aiNodeInteractionService.submitMessage(
				aiNodeMessageServiceInput(context, input),
			),
		);
	} catch (error) {
		return failedAINodeCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "ai_node.message",
			nodeRunId: input.nodeRunId,
			code: "ai_node_message_failed",
			error,
		});
	}
}

export async function continueAINodeAfterTurnCommand(
	context: AppServerContext,
	input: AINodeContinueCommandInput,
): Promise<CommandResultDTO> {
	if (!context.aiNodeInteractionService) {
		return missingAINodeServiceDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "ai_node.continue",
			nodeRunId: input.nodeRunId,
		});
	}

	try {
		const result = await context.aiNodeInteractionService.continueAfterTurn(
			aiNodeContinueServiceInput(context, input),
		);
		return commandResultDTOSchema.parse(result);
	} catch (error) {
		return failedAINodeCommandDTO(context, {
			clientCommandId: input.clientCommandId,
			commandType: "ai_node.continue",
			nodeRunId: input.nodeRunId,
			code: "ai_node_continue_failed",
			error,
		});
	}
}

function parseAINodeMessageRouteBody(
	context: AppServerContext,
	params: AINodeRouteParams,
	body: unknown,
): ParsedAINodeMessageRouteBody {
	const label = "AINode message";
	const envelope = parseCommandRouteEnvelope(body, label);
	if (envelope.status === "invalid_request") {
		return invalidAINodeRouteRequest(context, params, envelope);
	}
	const reserved = reservedClientCommandIdRefusal(envelope.clientCommandId);
	if (reserved) return invalidAINodeRouteRequest(context, params, reserved);

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		label,
	);
	if (requestedBy.status === "invalid_request") {
		return invalidAINodeRouteRequest(context, params, requestedBy);
	}
	for (const removedField of ["mode", "expected_active_turn_id"] as const) {
		if (Object.hasOwn(envelope.payload, removedField)) {
			return invalidAINodeRouteRequest(context, params, {
				code: "unsupported_ai_node_message_field",
				message: `AINode message route payload.${removedField} was removed; ordinary guidance has one durable FIFO command.`,
			});
		}
	}

	let inputContent: TransportConversationInput | undefined;
	let messageText: string;
	try {
		if (envelope.payload.input_content !== undefined) {
			if (envelope.payload.message_text !== undefined) throw new Error("Supply either input_content or message_text, not both.");
			inputContent = parseTransportConversationInput(envelope.payload.input_content);
			messageText = conversationInputText(inputContent.parts);
		} else {
			messageText = typeof envelope.payload.message_text === "string" ? envelope.payload.message_text.trim() : "";
			parseTransportConversationInput({ parts: [{ type: "text", text: messageText }] });
		}
	} catch (error) {
		return invalidAINodeRouteRequest(context, params, { code: "invalid_message_text", message: error instanceof Error ? error.message : "Invalid input content." });
	}

	return {
		status: "ok",
		nodeRunId: params.nodeRunId,
		clientCommandId: envelope.clientCommandId,
		messageText,
		...(inputContent ? { inputContent } : {}),
		requestedBy: requestedBy.requestedBy,
	};
}

function parseAINodeContinueRouteBody(
	context: AppServerContext,
	params: AINodeRouteParams,
	body: unknown,
): ParsedAINodeContinueRouteBody {
	const label = "AINode continue";
	const envelope = parseCommandRouteEnvelope(body, label);
	if (envelope.status === "invalid_request") {
		return invalidAINodeRouteRequest(context, params, envelope);
	}

	const requestedBy = parseCommandRouteRequestedBy(
		envelope.payload.requested_by,
		label,
	);
	if (requestedBy.status === "invalid_request") {
		return invalidAINodeRouteRequest(context, params, requestedBy);
	}

	const handoffText = optionalString(envelope.payload.handoff_text);
	if (handoffText.status === "invalid_request") {
		return invalidAINodeRouteRequest(context, params, {
			code: "invalid_handoff_text",
			message: "AINode continue route payload.handoff_text must be a string.",
		});
	}

	return {
		status: "ok",
		nodeRunId: params.nodeRunId,
		clientCommandId: envelope.clientCommandId,
		handoffText: handoffText.value,
		requestedBy: requestedBy.requestedBy,
	};
}

function aiNodeMessageServiceInput(
	context: AppServerContext,
	input: AINodeMessageCommandInput,
): AINodeMessageServiceInput {
	return {
		sessionId: context.sessionId,
		projectRoot: appServerProjectRoot(context),
		commandId: input.clientCommandId,
		clientCommandId: input.clientCommandId,
		nodeRunId: input.nodeRunId,
		messageText: input.messageText,
		inputContent: input.inputContent,
		requestedBy: input.requestedBy,
	};
}

function aiNodeContinueServiceInput(
	context: AppServerContext,
	input: AINodeContinueCommandInput,
): AINodeContinueServiceInput {
	return {
		sessionId: context.sessionId,
		projectRoot: appServerProjectRoot(context),
		commandId: input.clientCommandId,
		clientCommandId: input.clientCommandId,
		nodeRunId: input.nodeRunId,
		handoffText: input.handoffText,
		requestedBy: input.requestedBy,
	};
}

function missingAINodeServiceDTO(
	context: AppServerContext,
	input: {
		clientCommandId: string;
		commandType: string;
		nodeRunId: string;
	},
): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: input.clientCommandId,
		command_type: input.commandType,
		error: {
			code: "ai_node_interaction_service_missing",
			message:
				"AINode interaction service is not configured for this AppServer.",
			details: { session_id: context.sessionId, node_run_id: input.nodeRunId },
		},
	});
}

function failedAINodeCommandDTO(
	context: AppServerContext,
	input: {
		clientCommandId: string;
		commandType: string;
		nodeRunId: string;
		code: string;
		error: unknown;
	},
): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: input.clientCommandId,
		command_type: input.commandType,
		error: {
			code: input.code,
			message:
				input.error instanceof Error
					? input.error.message
					: String(input.error),
			details: { session_id: context.sessionId, node_run_id: input.nodeRunId },
		},
	});
}

function invalidAINodeRouteRequest(
	context: AppServerContext,
	params: AINodeRouteParams,
	error: { code: string; message: string },
): Extract<AINodeRouteReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: context.sessionId,
		node_run_id: params.nodeRunId,
		code: error.code,
		message: error.message,
	};
}

function aiNodeRouteNotFound(
	params: AINodeRouteParams,
): AINodeRouteResponse {
	return {
		http_status: 404,
		body: {
			status: "not_found",
			session_id: params.sessionId,
			node_run_id: params.nodeRunId,
		},
	};
}

function appServerProjectRoot(context: AppServerContext): string | undefined {
	return context.projectRoot ?? context.db.session.project_root;
}
