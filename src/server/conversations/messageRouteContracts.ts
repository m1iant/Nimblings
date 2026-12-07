import type { FactViewBoundary, RuntimeRef } from "../../core";
import type { ConversationInputDisplayPart } from "./conversationInputDtos";
import type { CommandDetailDTO } from "../runtime/commandRouteContracts";
import type { TurnInterruptSummaryDTO } from "./interruptRouteContracts";
import type { ReadRouteResponse } from "../http/routeSharedContracts";

export type AcceptedMessageBodyDTO =
	| {
			kind: "text";
			parts?: ConversationInputDisplayPart[];
			text: string;
			truncated: boolean;
			source_chars: number;
			max_chars: number;
	  }
	| {
			kind: "json";
			preview: string;
			truncated: boolean;
			source_chars: number;
			max_chars: number;
	  }
	| { kind: "none" };

export type MessageDetailDTO = {
	status: "ok";
	kind: "accepted_message";
	session_id: string;
	message_id: string;
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	body: AcceptedMessageBodyDTO;
	artifacts: Array<{ artifact_id: string; role: string; ordinal: number }>;
	artifacts_truncated: boolean;
	publication_event_seq: number;
	command: Omit<CommandDetailDTO, "status" | "kind" | "session_id">;
	interrupt?: TurnInterruptSummaryDTO;
	turn?: {
		turn_id: string;
		turn_ordinal: number;
		status: string;
		created_at: string;
		started_at?: string;
		terminal_at?: string;
	};
	created_at: string;
	view_boundary: FactViewBoundary;
	target_ref: RuntimeRef;
	related_refs: RuntimeRef[];
};

export type MessageDetailReadDTO =
	| MessageDetailDTO
	| { status: "not_found"; session_id: string; message_id: string }
	| {
			status: "invalid_request";
			session_id: string;
			message_id: string;
			error: { code: "message_identity_invalid"; message: string };
	  }
	| {
			status: "stored_fact_error";
			session_id: string;
			message_id: string;
			error: { code: "message_stored_fact_invalid"; message: string };
	  };

export type MessageDetailRouteParams = {
	sessionId: string;
	messageId: string;
	snapshotEventSeq?: number;
};

export type MessageDetailRouteResponse = ReadRouteResponse<
	MessageDetailReadDTO,
	200 | 400 | 404 | 500
>;
