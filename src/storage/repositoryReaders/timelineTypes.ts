import type {
	StoredEventSubject,
	StoredEventType,
} from "../eventWriter";
import type { JsonObject } from "../../core";

export type TimelineEventTarget =
	| { kind: "session" }
	| { kind: "flow_run"; flow_run_id: string };

/** Derived from the normalized registry subject union: no second kind list. */
export type TimelineSubjectKind = Exclude<
	StoredEventSubject["subject_kind"],
	undefined
>;

export type TimelineEventSubject =
	| { kind: "operation"; operation_id: string }
	| { kind: TimelineSubjectKind; subject_id: string };

/**
 * Compact identities discovered through immutable relational ownership.
 * Bodies and mutable lifecycle columns deliberately do not belong here.
 */
export type TimelineEventAncestry = {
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
	/** Fresh owner produced by a Command/retry boundary; distinct from its target. */
	result_turn_id?: string;
	actor_id?: string;
	command_id?: string;
	input_request_id?: string;
	/** Fresh owner produced by a Command; distinct from its target ancestry. */
	result_node_run_id?: string;
	/** Fresh FlowRun produced by Run or Restart; distinct from an old target. */
	result_flow_run_id?: string;
	operation_id?: string;
	operation_kind?: "model" | "tool" | "typescript" | "shell";
	artifact_id?: string;
};

export type StoredTimelineEvent = {
	event_seq: number;
	event_type: StoredEventType;
	occurred_at: string;
	caused_by_event_seq?: number;
	subject: TimelineEventSubject;
	/** Strict, compact normalized payload. It never crosses the public DTO seam. */
	payload: JsonObject;
	ancestry: TimelineEventAncestry;
};

export type TimelineEventPage = {
	session_id: string;
	target: TimelineEventTarget;
	snapshot_event_seq: number;
	events: StoredTimelineEvent[];
	limit: number;
	oldest_event_seq?: number;
	newest_event_seq?: number;
	has_older: boolean;
	has_newer: boolean;
};

export type ReadTimelineEventsInput = {
	target?: TimelineEventTarget;
	after_event_seq?: number;
	before_event_seq?: number;
	/** Inclusive durable upper boundary shared by every page in one snapshot. */
	through_event_seq?: number;
	limit?: number;
};

export type TimelineReadErrorCode =
	| "timeline_boundary_conflict"
	| "timeline_invalid_boundary"
	| "timeline_invalid_limit"
	| "timeline_future_snapshot"
	| "timeline_flow_run_not_found"
	| "timeline_event_contract_invalid"
	| "timeline_event_owner_missing"
	| "timeline_event_owner_mismatch";

export class TimelineReadError extends Error {
	constructor(
		readonly code: TimelineReadErrorCode,
		message: string,
	) {
		super(message);
		this.name = "TimelineReadError";
	}
}
