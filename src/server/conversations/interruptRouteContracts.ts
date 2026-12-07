import type { CommandResultDTO } from "../../core";
import type { TurnInterruptSummary } from "../../storage";
import type { ReadRouteResponse } from "../http/routeSharedContracts";

/** Captured cancellation resources and retry progress remain runtime details. */
export type TurnInterruptSummaryDTO = Omit<TurnInterruptSummary, "cleanup"> & {
	cleanup: Pick<
		TurnInterruptSummary["cleanup"],
		"status" | "required_event_seq" | "prepared_event_seq" | "failure_codes"
	>;
};

export type InterruptExecutionTargetDTO =
	| { available: false; reason: string }
	| {
			available: true;
			kind: "captain" | "ainode";
			conversation_id: string;
			expected_turn_id: string | null;
			expected_node_run_id?: string;
			flow_run_id?: string;
			graph_snapshot_id?: string;
			graph_node_id?: string;
			attempt?: number;
	  };

export type TurnInterruptRouteParams = {
	sessionId: string;
	conversationId: string;
};
export type QueueRunNowRouteParams = { sessionId: string };
export type InterruptCleanupRetryRouteParams = {
	sessionId: string;
	commandId: string;
};
export type TurnInterruptErrorDTO = {
	status: "invalid_request" | "not_found" | "stored_fact_error";
	session_id: string;
	error: { code: string; message: string };
};
export type TurnInterruptRouteResponse = ReadRouteResponse<
	CommandResultDTO | TurnInterruptErrorDTO,
	200 | 400 | 404 | 500
>;
