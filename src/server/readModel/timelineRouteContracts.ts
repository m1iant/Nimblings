import type { StoredEventType, TimelineSubjectKind } from "../../storage";
import type {
	ReadRouteResponse,
	TimelineRuntimeRefDTO,
} from "../http/routeSharedContracts";

export type TimelineTargetDTO =
	| { kind: "session"; session_id: string }
	| { kind: "flow_run"; session_id: string; flow_run_id: string };

export type TimelineReadOptions = {
	afterEventSeq?: number;
	beforeEventSeq?: number;
	snapshotEventSeq?: number;
	limit?: number;
};

export type TimelineSubjectDTO =
	| { kind: "operation"; operation_id: string }
	| { kind: TimelineSubjectKind; subject_id: string };

export type TimelineAncestryDTO = {
	session_id: string;
	graph_id?: string;
	graph_snapshot_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_node_id?: string;
	node_attempt?: number;
	node_result_id?: string;
	output_node_run_id?: string;
	artifact_link_id?: number;
	artifact_role?: string;
	guard_check_id?: string;
	policy_decision_id?: string;
	conversation_id?: string;
	item_id?: string;
	turn_id?: string;
	result_turn_id?: string;
	actor_id?: string;
	command_id?: string;
	input_request_id?: string;
	result_node_run_id?: string;
	result_flow_run_id?: string;
	operation_id?: string;
	operation_kind?: "model" | "tool" | "typescript" | "shell";
	artifact_id?: string;
};

/** Only compact lifecycle values may cross the timeline seam. */
export type TimelineCompactDetailDTO = {
	status?: string;
	outcome?: string;
	operation_status?: string;
	command_type?: string;
	attempt?: number;
	revision_no?: number;
	actor_kind?: string;
	lifecycle?: string;
};

export type TimelineItemDTO = {
	event_seq: number;
	event_type: StoredEventType;
	occurred_at: string;
	caused_by_event_seq?: number;
	title: string;
	summary: string;
	subject: TimelineSubjectDTO;
	ancestry: TimelineAncestryDTO;
	refs: TimelineRuntimeRefDTO[];
	detail?: TimelineCompactDetailDTO;
};

export type TimelineDTO = {
	status: "ok";
	session_id: string;
	target: TimelineTargetDTO;
	snapshot_event_seq: number;
	items: TimelineItemDTO[];
	limit: number;
	oldest_event_seq?: number;
	newest_event_seq?: number;
	has_older: boolean;
	has_newer: boolean;
};

export type TimelineRouteNotFoundDTO = {
	status: "not_found";
	session_id: string;
	flow_run_id?: string;
};

export type TimelineReadDTO =
	| TimelineDTO
	| {
			status: "invalid_request";
			session_id: string;
			code: string;
			message: string;
	  }
	| TimelineRouteNotFoundDTO;

export type TimelineRouteResponse = ReadRouteResponse<
	TimelineReadDTO,
	200 | 400 | 404
>;

export type SessionTimelineRouteParams = {
	sessionId: string;
	options?: TimelineReadOptions;
};

export type FlowRunTimelineRouteParams = {
	sessionId: string;
	flowRunId: string;
	options?: TimelineReadOptions;
};
