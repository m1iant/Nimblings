import { driveTurn } from "./turnDriver";
import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import { readExactRetryChildTurnIdSync, settleTurnPaused, submitCommand } from "../../storage";
import { captainConversationRuntimeRef } from "../readModel/sharedReadHelpers";
import type {
	AppServerContext,
	CaptainUserMessageServiceInput,
	CaptainUserMessageServiceResult,
} from "../bootstrap/contextTypes";
import { publishConversationTargetUpdated } from "../live";
import type { CaptainExecutionControlRegistry } from "./captainExecutionControl";
import type { CaptainQueueAuthorityConfig } from "./captainQueueAuthority";

export type ActiveCaptainTurn = {
	messageInput: CaptainUserMessageServiceInput;
	persisted: CaptainUserMessageServiceResult;
};

export async function executeCaptainTurnControl(input: {
	context: AppServerContext;
	authorityConfig: CaptainQueueAuthorityConfig;
	executionControl: CaptainExecutionControlRegistry;
	activeCaptainTurns: ReadonlyMap<string, ActiveCaptainTurn>;
	resumeTurn?: (input: {
		conversationId: string;
		turnId: string;
	}) => Promise<void>;
	/** Runs an already-applied queued Turn that no live execution owns, then the messages queued behind it. */
	runUnownedTurn?: (turnId: string) => void;
	input: {
		conversationId: string;
		turnId: string;
		clientCommandId: string;
		action: string;
		requestedBy: { actorId: string; conversationId?: string; turnId?: string };
	};
}): Promise<CommandResultDTO> {
	const publicCommandType = `captain_turn.${input.input.action}`;
	if (!["pause", "continue", "resume"].includes(input.input.action)) return commandResultDTOSchema.parse({
		status:"failed",command_id:input.input.clientCommandId,command_type:publicCommandType,
		error:{code:"captain_turn_action_unsupported",message:"Unsupported Captain Turn action."},
	});
	const action = input.input.action as "pause" | "continue" | "resume";
	const targetRef = captainConversationRuntimeRef(
		input.context,
		input.input.conversationId,
	);
	const authorization = readCaptainTurnAuthorization(input);
	if (
		// Resume of a Turn that is not Captain's (a Teammate's has its own route and executor) is never run here.
		(!authorization && action === "resume") ||
		(authorization &&
			(authorization.actor_id !== input.input.requestedBy.actorId ||
				(input.input.requestedBy.conversationId !== undefined &&
					input.input.requestedBy.conversationId !== input.input.conversationId)))
	) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.input.clientCommandId,
			command_type: publicCommandType,
			error: {
				code: "captain_turn_not_authorized",
				message: "Captain Turn control requester does not own the target Captain Conversation.",
			},
		});
	}
	const decision = submitCommand(input.context.db, {
		client_command_id: input.input.clientCommandId,
		command_type:
			action === "resume"
				? "turn.retry_interrupted"
				: `turn.${action}`,
		conversation_id: input.input.conversationId,
		turn_id: input.input.turnId,
		now: input.authorityConfig.now?.(),
	});
	if (decision.kind === "conflict") {
		return commandResultDTOSchema.parse({
			status: "command_conflict",
			existing_command_id: decision.existing_command_id,
			reason: "request_hash_mismatch",
		});
	}
	if (decision.kind === "idempotent") {
		if (
			action === "resume" &&
			!readExactRetryChildTurnIdSync(
				input.context.db,
				decision.command.command_id,
				input.input.turnId,
			)
		) {
			return commandResultDTOSchema.parse({
				status: "failed",
				command_id: decision.command.command_id,
				command_type: publicCommandType,
				error: {
					code: "captain_retry_child_missing",
					message: "Applied Captain Resume is missing its exact retry Turn.",
				},
			});
		}
		return commandResultDTOSchema.parse({
			status: "already_applied",
			current_ref: targetRef,
			read_model_hint: conversationHint(
				input.context,
				input.input.conversationId,
			),
		});
	}
	if (decision.kind === "rejected") {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.input.clientCommandId,
			command_type: publicCommandType,
			error: { code: decision.code, message: decision.message },
		});
	}

	const commandId = decision.command.command_id;
	if (action === "resume") {
		const retryTurnId = readExactRetryChildTurnIdSync(
			input.context.db,
			commandId,
			input.input.turnId,
		);
		if (!retryTurnId) {
			return commandResultDTOSchema.parse({
				status: "failed",
				command_id: commandId,
				command_type: publicCommandType,
				error: {
					code: "captain_retry_child_missing",
					message: "Captain Resume did not create its exact retry Turn.",
				},
			});
		}
		if (!input.resumeTurn) {
			return commandResultDTOSchema.parse({
				status: "failed",
				command_id: commandId,
				command_type: publicCommandType,
				error: {
					code: "captain_resume_runtime_unavailable",
					message: "Captain Resume runtime is unavailable.",
				},
			});
		}
		try {
			await input.resumeTurn({
				conversationId: input.input.conversationId,
				turnId: retryTurnId,
			});
		} catch (error) {
			return commandResultDTOSchema.parse({
				status: "failed",
				command_id: commandId,
				command_type: publicCommandType,
				error: {
					code: "captain_resume_execution_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	}
	driveTurn(input.context, { kind: "captain-control", control: input });
	publishConversationTargetUpdated(input.context, {
		conversationId: input.input.conversationId,
		serverMessageId: `server_push_captain_control_${action}_${commandId}`,
	});
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: commandId,
		command_type: publicCommandType,
		result_ref: targetRef,
		read_model_hint: conversationHint(
			input.context,
			input.input.conversationId,
		),
	});
}

function readCaptainTurnAuthorization(input: {
	context: AppServerContext;
	input: { conversationId: string; turnId: string };
}): { actor_id: string } | undefined {
	return input.context.db.sqlite
		.prepare(`
			SELECT actor.actor_id
			FROM turns turn_row
			JOIN conversations conversation
			  ON conversation.conversation_id=turn_row.conversation_id
			JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE turn_row.turn_id=? AND turn_row.conversation_id=?
			  AND actor.actor_kind='captain'
		`)
		.get(input.input.turnId, input.input.conversationId) as
		| { actor_id: string }
		| undefined;
}

/** Settle a Captain Turn that reached a safe boundary after a Pause request. */
export function settleCaptainTurnPaused(
	context: AppServerContext,
	turnId: string,
): void {
	settleTurnPaused(context.db, turnId);
}

function conversationHint(context: AppServerContext, conversationId: string) {
	return {
		kind: "conversation_page" as const,
		session_id: context.sessionId,
		conversation_id: conversationId,
	};
}
