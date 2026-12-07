import type { CaptainPendingTurnChoice, TransportConversationInput } from "../../core";
import type { CommandResultDTO } from "../../core";
import type { CaptainUserMessageRequestedBy } from "../bootstrap/contextTypes";
import type {
	CommandRouteResponse,
} from "../http/routeSharedContracts";

export type CaptainUserMessageCommandInput = {
	clientCommandId: string;
	messageText: string;
	inputContent?: TransportConversationInput;
	captainPendingTurn?: CaptainPendingTurnChoice;
	conversationId: string;
	requestedBy: CaptainUserMessageRequestedBy;
};

export type CaptainTurnControlCommandInput = {
	clientCommandId: string;
	conversationId: string;
	turnId: string;
	action: "pause" | "continue" | "stop" | "resume";
	requestedBy: CaptainUserMessageRequestedBy;
};

export type CaptainUserMessageRouteParams = {
	sessionId: string;
};

export type CaptainTurnControlRouteParams = CaptainUserMessageRouteParams & {
	turnId: string;
};

export type CaptainUserMessageRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
	  };

export type CaptainUserMessageRouteResponse = CommandRouteResponse<
	CaptainUserMessageRouteReadDTO,
	200 | 400 | 404
>;

export type CaptainTurnControlRouteResponse = CaptainUserMessageRouteResponse;
