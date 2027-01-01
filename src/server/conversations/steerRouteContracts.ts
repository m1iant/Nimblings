import type { CommandResultDTO } from "../../core";
import type { TurnSteerSummary } from "../../storage";
import type { ConversationInputDisplayPart } from "./conversationInputDtos";
import type { ReadRouteResponse } from "../http/routeSharedContracts";

export type TurnSteerSummaryDTO = TurnSteerSummary;
export type TurnSteerRouteParams = {
	sessionId: string;
	conversationId: string;
};
export type TurnSteerActionRouteParams = TurnSteerRouteParams & {
	commandId: string;
	action: "cancel" | "retarget";
};
export type TurnSteersRouteParams = TurnSteerRouteParams & {
	turnId?: string;
	snapshotEventSeq?: number;
	limit?: number;
	cursor?: string;
};
export type TurnSteerErrorDTO = {
	status: "invalid_request" | "not_found" | "stored_fact_error";
	session_id: string;
	error: { code: string; message: string };
};
export type TurnSteerRouteResponse = ReadRouteResponse<
	CommandResultDTO | TurnSteerErrorDTO,
	200 | 400 | 404
>;
export type TurnSteerDTO = TurnSteerSummaryDTO & {
	capabilities?: import("../../storage").QueueActionCapabilities;
	client_command_id: string;
	conversation_id: string;
	created_at: string;
	parts: ConversationInputDisplayPart[];
	images: {
		filename?: string;
		source_item_id: string;
		part_ordinal: number;
		artifact_id: string;
		sha256: string;
		size_bytes: number;
	}[];
};
export type SteerExecutionTargetDTO =
	| {
			available: false;
			reason:
				| "historical_view"
				| "session_paused"
				| "no_active_turn"
				| "target_unavailable"
				| "runtime_unsupported";
	  }
	| {
			available: true;
			kind: "captain" | "ainode" | "agent";
			conversation_id: string;
			expected_turn_id: string;
			expected_node_run_id?: string;
	  };
export type TurnSteersDTO = {
	status: "ok";
	kind: "turn_steers";
	session_id: string;
	conversation_id: string;
	turn_id?: string;
	snapshot_event_seq: number;
	total_count: number;
	/** Non-cancelled guidance count across the complete snapshot, before pagination. */
	visible_count?: number;
	execution_target?: SteerExecutionTargetDTO;
	items: TurnSteerDTO[];
	page: { limit: number; has_more: boolean; next_cursor?: string };
};
export type TurnSteersRouteResponse = ReadRouteResponse<
	TurnSteersDTO | TurnSteerErrorDTO,
	200 | 400 | 404 | 500
>;
