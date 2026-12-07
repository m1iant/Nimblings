import type { ActionRequester } from "./batch1ActionRequest";
import type { AppServerRequest } from "./runtime";

export type QueuedGuide = Readonly<{
	queue_scope: string;
	target_command_id: string;
	expected_input_item_id: string;
	expected_snapshot_event_seq: number;
	expected_turn_id: string;
}>;

export function buildQueueGuideRequest(state: Readonly<{
	session_id: string; client_command_id: string;
	requested_by: ActionRequester; queued: QueuedGuide;
}>): AppServerRequest {
	return { method: "POST", path: `/sessions/${encodeURIComponent(state.session_id)}/queue/guide`, body: {
		client_command_id: state.client_command_id,
		payload: { ...state.queued, requested_by: state.requested_by },
	} };
}

export type ReportPendingState = Readonly<{
	turn_id: string;
	retryable_event_seq: number;
	choice: "resume_with_report" | "abandon_and_send";
}>;

/** Resolved native identities only. Empty draft text slots are omitted by the real client. */
export function buildReportSendRequest(state: Readonly<{
	session_id: string; client_command_id: string; conversation_id: string;
	requested_by: ActionRequester; report_id: number;
	note?: string; analysis_only?: boolean; pending?: ReportPendingState;
}>): AppServerRequest {
	return { method: "POST", path: `/sessions/${encodeURIComponent(state.session_id)}/captain-turns`, body: {
		client_command_id: state.client_command_id,
		payload: {
			conversation_id: state.conversation_id, requested_by: state.requested_by,
			input_content: { parts: [
				...(state.note?.length ? [{ type: "text", text: state.note }] : []),
				{ type: "restart_report", report_ids: [state.report_id], analysis_only: state.analysis_only ?? false },
			] },
			...(state.pending ? { captain_pending_turn: {
				turn_id: state.pending.turn_id, expected_retryable_event_seq: state.pending.retryable_event_seq,
				choice: state.pending.choice,
			} } : {}),
		},
	} };
}
