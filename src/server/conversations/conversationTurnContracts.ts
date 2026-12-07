import type { ReadRouteResponse } from "../http/routeSharedContracts";
import type {
	ConversationInvalidRequestDTO,
	ConversationPageReadModelHintDTO,
	ConversationPageTargetRefDTO,
	ConversationTurnSummaryDTO,
} from "./conversationContracts";

export type ConversationTurnPageDTO = {
	status: "ok";
	kind: "conversation_turn";
	session_id: string;
	conversation_id: string;
	turn_id: string;
	title: string;
	turn_status: ConversationTurnSummaryDTO["status"];
	target_ref: ConversationPageTargetRefDTO;
	read_model_hints: ConversationPageReadModelHintDTO[];
	related_refs: ConversationPageTargetRefDTO[];
	turn: ConversationTurnSummaryDTO;
};

export type ConversationTurnPageReadDTO =
	| ConversationTurnPageDTO
	| ConversationInvalidRequestDTO;

export type ConversationTurnPageRouteParams = {
	sessionId: string;
	conversationId: string;
	turnId: string;
};

export type ConversationTurnPageRouteReadDTO =
	| ConversationTurnPageReadDTO
	| {
			status: "not_found";
			session_id: string;
			conversation_id: string;
			turn_id: string;
	  };

export type ConversationTurnPageRouteResponse = ReadRouteResponse<
	ConversationTurnPageRouteReadDTO,
	200 | 400 | 404
>;
