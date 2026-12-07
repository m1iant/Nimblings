import type { AppServerContext } from "../../../../server";
import {
	applyQueuedCommand,
	completeModelCall,
	completeTurnWithAssistantOutput,
	ensureCaptainActorConversation,
	startModelCall,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../storage";
import { openTempSessionDb } from "../../storage/tempSessionDbHooks";

export async function freshConversationContext(input: {
	actorId?: string;
	conversationId?: string;
	title?: string;
	createdAt?: string;
} = {}): Promise<{ db: SessionDbHandle; context: AppServerContext }> {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db, {
		actor_id: input.actorId ?? "actor_captain",
		conversation_id: input.conversationId ?? "conversation_captain",
		title: input.title ?? "Captain transcript",
		created_at: input.createdAt ?? "2026-09-02T02:00:00.000Z",
	});
	return {
		db,
		context: {
			sessionId: db.session.session_id,
			db,
		} as AppServerContext,
	};
}

export function admitConversationTurn(
	db: SessionDbHandle,
	input: {
		conversationId?: string;
		commandId: string;
		itemId: string;
		turnId: string;
		text: string;
		at: string;
	},
): string {
	const conversationId = input.conversationId ?? "conversation_captain";
	const accepted = submitCommand(db, {
		client_command_id: `client_${input.commandId}`,
		command_type: "captain.send_message",
		conversation_id: conversationId,
		input: { text: input.text },
		server_ids: {
			command_id: input.commandId,
			input_item_id: input.itemId,
		},
		now: input.at,
	});
	if (accepted.kind !== "accepted") {
		throw new Error(`Conversation fixture admission failed: ${accepted.kind}`);
	}
	const applied = applyQueuedCommand(
		db,
		input.commandId,
		{ turn_id: input.turnId },
		input.at,
	);
	if (applied.status !== "applied") {
		throw new Error(`Conversation fixture apply failed: ${applied.status}`);
	}
	return input.turnId;
}

export function completeAssistantTurn(
	db: SessionDbHandle,
	input: {
		conversationId?: string;
		turnId: string;
		modelCallId: string;
		itemId: string;
		text: string;
		startedAt: string;
		completedAt: string;
	},
): void {
	const conversationId = input.conversationId ?? "conversation_captain";
	startTurn(db, input.turnId, input.startedAt);
	startModelCall(db, {
		model_call_id: input.modelCallId,
		turn_id: input.turnId,
		provider_id: "fixture",
		model_id: "deterministic",
		created_at: input.startedAt,
	});
	completeModelCall(db, {
		model_call_id: input.modelCallId,
		responses: [
			{
				item_id: input.itemId,
				item_kind: "assistant_output",
				text_body: input.text,
			},
		],
		terminal_at: input.completedAt,
	});
	completeTurnWithAssistantOutput(db, {
		turn_id: input.turnId,
		status: "completed",
		assistant: {
			conversation_id: conversationId,
			text: input.text,
			model_call_id: input.modelCallId,
		},
		terminal_at: input.completedAt,
	});
}
