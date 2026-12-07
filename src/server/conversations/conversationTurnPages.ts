import {
	ConversationReadInputError,
	readConversationTurnTranscript,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readRouteHttpStatus } from "../readModel/readRouteResponse";
import {
	conversationRuntimeRef,
	conversationTurnRuntimeRef,
} from "../readModel/readRuntimeRefs";
import { buildConversationTurnDTO } from "./conversationPages";
import type {
	ConversationTurnPageReadDTO,
	ConversationTurnPageRouteParams,
	ConversationTurnPageRouteResponse,
} from "./conversationTurnContracts";

export async function readConversationTurnPage(
	context: AppServerContext,
	conversationId: string,
	turnId: string,
): Promise<ConversationTurnPageReadDTO | null> {
	try {
		const row = await readConversationTurnTranscript(
			context.db,
			conversationId,
			turnId,
		);
		if (!row) return null;
		const turn = buildConversationTurnDTO(context, row);
		const targetRef = conversationTurnRuntimeRef(context.sessionId, conversationId, turnId);
		return {
			status: "ok",
			kind: "conversation_turn",
			session_id: context.sessionId,
			conversation_id: conversationId,
			turn_id: turnId,
			title: `Turn ${turn.turn_ordinal}`,
			turn_status: turn.status,
			target_ref: targetRef,
			read_model_hints: [
				{
					kind: "conversation_page",
					session_id: context.sessionId,
					conversation_id: conversationId,
				},
				{
					kind: "conversation_turn",
					session_id: context.sessionId,
					conversation_id: conversationId,
					turn_id: turnId,
				},
			],
			related_refs: [conversationRuntimeRef(context.sessionId, conversationId)],
			turn,
		};
	} catch (error) {
		if (error instanceof ConversationReadInputError) {
			return {
				status: "invalid_request",
				code: error.code,
				message: error.message,
			};
		}
		throw error;
	}
}

export async function getConversationTurnPageRoute(
	context: AppServerContext,
	params: ConversationTurnPageRouteParams,
): Promise<ConversationTurnPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				conversation_id: params.conversationId,
				turn_id: params.turnId,
			},
		};
	}
	const body = await readConversationTurnPage(
		context,
		params.conversationId,
		params.turnId,
	);
	if (!body) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				conversation_id: params.conversationId,
				turn_id: params.turnId,
			},
		};
	}
	return { http_status: readRouteHttpStatus(body.status), body };
}

