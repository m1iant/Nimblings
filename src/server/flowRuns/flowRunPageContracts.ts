import type { ErrorSummary } from "../../core";
import type { GraphVariableType } from "../../graph";
import type {
	FlowRunNodeExecutionState,
	GraphCanvasDTO,
} from "../../graphCanvas";
import type {
	OperationRuntimeRefDTO,
	PageActionDTO,
	ReadRouteResponse,
	TextPreviewDTO,
} from "../http/routeSharedContracts";
import type { OperationDTO } from "../operations/operationRouteContracts";
import type { FlowRunPresentationDTO } from "./flowRunPresentationContracts";
export type * from "./flowRunPresentationContracts";

export type PendingAINodeUserMessageDTO = {
	input_item_id: string;
	command_id: string;
	status: "queued";
	flow_run_id: string;
	node_run_id: string;
	conversation_id: string;
	queue_position: number;
	message_preview: TextPreviewDTO;
	created_at: string;
	updated_at: string;
};

export type NodeRunDecisionValueDTO =
	| { value_kind: "string"; value: string }
	| { value_kind: "number"; value: number }
	| { value_kind: "boolean"; value: boolean }
	| { value_kind: "null"; value: null }
	| {
			value_kind: "array";
			item_count: number;
			primitive_item_count: number;
			nested_item_count: number;
	  }
	| {
			value_kind: "object";
			key_count: number;
			keys: string[];
			truncated_keys: boolean;
			primitive_value_count: number;
			nested_value_count: number;
	  };

export type NodeRunAINodeInteractionDTO = {
	state: "waiting_interaction";
	can_send_message: boolean;
	can_continue: boolean;
	continue_selection_order: [
		"user_text",
		"latest_assistant_output",
		"fixed_fallback",
	];
	blocked_reason?: "queued_guidance";
	conversation_id?: string;
	turn_id?: string;
	latest_assistant_output_item_id?: string;
	latest_assistant_output_preview?: TextPreviewDTO;
	actions: PageActionDTO[];
};

export type NodeRunAINodeRuntimeDTO = {
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	/** The Teammate whose Turn is active in this node right now (the node's "room" occupant). */
	occupant_teammate_id?: string;
	occupant_name?: string;
};

export type NodeRunSummaryDTO = {
	node_run_id: string;
	execution_operation_ref?: Extract<
		OperationRuntimeRefDTO,
		{ kind: "operation" }
	>;
	graph_node_id: string;
	attempt: number;
	status: string;
	execution_state: FlowRunNodeExecutionState;
	ready_event_seq?: number;
	selected_edge_id?: string;
	decision_value?: NodeRunDecisionValueDTO;
	result_node_result_id?: string;
	has_error: boolean;
	error_kind?: string;
	created_at: string;
	started_at?: string;
	terminal_at?: string;
	pending_ai_node_user_message_count: number;
	ai_node_runtime?: NodeRunAINodeRuntimeDTO;
	ai_node_interaction?: NodeRunAINodeInteractionDTO;
};

export type FlowVariableValueShapeDTO =
	| {
			value_kind: "array";
			item_count: number;
			primitive_item_count: number;
			nested_item_count: number;
	  }
	| {
			value_kind: "object";
			key_count: number;
			keys: string[];
			truncated_keys: boolean;
			primitive_value_count: number;
			nested_value_count: number;
	  };

export type FlowVariableDTO = {
	flow_run_id: string;
	/** The FlowRun's immutable GraphSnapshot id. */
	graph_version_id: string;
	variable_name: string;
	variable_type: GraphVariableType;
	description?: string;
	has_initial: boolean;
	is_set: boolean;
	has_value: boolean;
	value_kind?: string;
	value_preview?: TextPreviewDTO;
	/** Exact recorded FlowRun value, served by the AppServer content route. */
	value_content_url?: string;
	value_shape?: FlowVariableValueShapeDTO;
};

export type NodeResultSummaryDTO = {
	node_result_id: string;
	content_url?: string;
	node_run_id: string;
	graph_node_id: string;
	attempt: number;
	value_kind: "text" | "json" | "artifact";
	result_preview: TextPreviewDTO;
	created_at: string;
};

export type OutputNodeEmissionDTO = {
	/** Exactly the recorded output_node_run_id. */
	output_emission_id: string;
	node_run_id: string;
	graph_node_id: string;
	source_node_result_id: string;
	value_kind?: "text" | "json" | "artifact";
	content_url?: string;
	output_preview: TextPreviewDTO;
	created_at: string;
};

export type FlowRunRecoveryDTO = {
	needed: true;
	status: "interrupted" | string;
	description?: string;
	target?: {
		kind: "ainode_failure" | "upstream_guard";
		producer_node_run_id: string;
		producer_graph_node_id: string;
		producer_label: string;
		conversation_id: string;
		failed_graph_node_id: string;
		failed_label: string;
	};
	can_resume: boolean;
	can_restart: boolean;
	can_cancel: boolean;
	recommended_actions: Array<
		"recovery.resume" | "recovery.restart" | "recovery.cancel"
	>;
};

export type FlowRunGuardPolicyDecisionDTO = {
	policy_decision_id: string;
	policy_id: string;
	outcome: "allowed" | "denied";
	reason_code: string;
	flow_run_id: string;
	node_run_id: string;
	graph_version_id: string;
	graph_node_id: string;
	attempt: number;
	has_detail: boolean;
	created_at: string;
};

export type FlowRunGuardCheckDTO = {
	guard_check_id: string;
	guard_id: string;
	outcome: "passed" | "failed";
	flow_run_id: string;
	node_run_id: string;
	graph_version_id: string;
	graph_node_id: string;
	attempt: number;
	has_result: boolean;
	result_ok?: boolean;
	created_at: string;
};

/** Coordinates of the recorded input request. */
export type FlowRunInputRequestDTO = {
	input_request_id: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_node_id?: string;
	status: string;
	created_at: string;
	answered_at?: string;
};

export type FlowRunPageDTO = {
	presentation?: FlowRunPresentationDTO;
	status: "ok";
	kind: "flow_run";
	session_id: string;
	flow_run_id: string;
	graph_id: string;
	/** The bound immutable GraphSnapshot id. */
	graph_version_id: string;
	flow_status: string;
	control_state?: "pausing";
	pause_facts?: ReturnType<typeof import("../../storage").readFlowRunPauseFactsSync>;
	reopen_retry_facts?: Array<ReturnType<typeof import("../../storage").readFlowRunReopenRetryFactsSync>[number] & { label: string }>;
	interrupted_reply_nodes?: Array<ReturnType<typeof import("../../storage").readWaitingReplyNodeRunsSync>[number] & { label: string }>;
	created_at: string;
	started_at?: string;
	/** flow_runs.updated_at; moves with every durable FlowRun change. */
	updated_at: string;
	terminal_at?: string;
	graph: GraphCanvasDTO;
	nodes: NodeRunSummaryDTO[];
	outputs: OutputNodeEmissionDTO[];
	pending_ai_node_user_messages: PendingAINodeUserMessageDTO[];
	latest_error?: ErrorSummary;
	work_protection?: {
		graph_node_id: string;
		node_run_id: string;
		node_label: string;
		reason: "node_execution_limit" | "flow_execution_limit" | "node_failure_limit";
		count: number;
		limit: number;
		message: string;
		can_resume: boolean;
	};
	recovery?: FlowRunRecoveryDTO;
	/** Captain was told of this Run's end three times and none of the notices reached its model: nothing more is sent. */
	captain_notice_delivery_exhausted?: true;
	/** Set when this Run continues an ended Run of the same Graph. */
	continued_from?: FlowRunContinuationDTO;
	actions: PageActionDTO[];
	variables: FlowVariableDTO[];
	guard_checks: FlowRunGuardCheckDTO[];
	guard_policy_decisions: FlowRunGuardPolicyDecisionDTO[];
	active_operations: OperationDTO[];
	recent_operations: OperationDTO[];
	active_search_exhausted: boolean;
	active_next_before_event_seq?: number;
	recent_search_exhausted: boolean;
	recent_next_before_event_seq?: number;
	node_results: NodeResultSummaryDTO[];
	output_node_emissions: OutputNodeEmissionDTO[];
};

/**
 * Where a continued Run picked up: the ended Run, the attempt it starts again,
 * and the earlier attempts it kept instead of running them again.
 */
export type FlowRunContinuationDTO = {
	flow_run_id: string;
	/** 1-based position of that Run among the Graph's Runs. */
	run_index: number;
	node_run_id: string;
	graph_node_id: string;
	node_label: string;
	attempt: number;
	/** How the start variables were obtained; `recomputation` reran the earlier Run's TypeScript. */
	variables_restored_from?: "records" | "final_values" | "recomputation";
	kept: Array<{
		node_run_id: string;
		flow_run_id: string;
		graph_node_id: string;
		node_label: string;
		attempt: number;
	}>;
};

export type FlowRunPageRouteParams = {
	sessionId: string;
	flowRunId: string;
};

export type FlowRunPageRouteReadDTO =
	| FlowRunPageDTO
	| {
			status: "not_found";
			session_id: string;
			flow_run_id: string;
	  };

export type FlowRunPageRouteResponse = ReadRouteResponse<
	FlowRunPageRouteReadDTO,
	200 | 404
>;

/** Parent conversation cards have an independent read/cache contract. */
export type FlowRunSummaryDTO = Pick<FlowRunPageDTO,
	"status" | "session_id" | "flow_run_id" | "graph_id" | "graph_version_id" |
	"flow_status" | "control_state" | "created_at" |
	"started_at" | "updated_at" | "terminal_at" | "latest_error" |
	"work_protection" | "recovery" | "actions" | "captain_notice_delivery_exhausted" |
	"pause_facts" | "reopen_retry_facts" | "interrupted_reply_nodes"
> & {
	kind: "flow_run_summary";
	presentation: Pick<FlowRunPresentationDTO,
		"graph_name" | "graph_revision_no" | "run_index" | "input_requests" | "blocked_ai_nodes" | "outputs">;
	current_work: FlowRunCurrentWorkDTO[];
	latest_ai_node_result?: { label: string; summary: string };
};

export type FlowRunCurrentWorkDTO = {
	visit_id: string;
	label: string;
	summary: string;
	symbol: import("./flowRunPresentationContracts").FlowRunNodeAttemptSymbol;
};

export type FlowRunSummaryRouteReadDTO = FlowRunSummaryDTO | {
	status: "not_found";
	session_id: string;
	flow_run_id: string;
};
export type FlowRunSummaryRouteResponse = ReadRouteResponse<FlowRunSummaryRouteReadDTO, 200 | 404>;
