import type { FlowRunNodeExecutionState } from "../../graphCanvas";
import type { NodeRunSummaryDTO } from "./flowRunPageContracts";
import type { NodeFailureDTO } from "./nodeFailure";

export type { NodeFailureDTO, NodeFailureKind } from "./nodeFailure";

/** Display facts for one immutable FlowRun; identities are never inferred by WebUI. */
export type FlowRunPresentationDTO = {
	graph_name: string;
	graph_revision_no: number;
	run_index: number;
	visits: FlowRunNodeVisitDTO[];
	/** InputNode questions, and AINode questionnaires once settled; pending AINodes are in blocked_ai_nodes. */
	input_requests: FlowRunInputPresentationDTO[];
	/** AINodes waiting for the user (present only when one waits); the answer is given in their Conversation. */
	blocked_ai_nodes?: BlockedAINodeDTO[];
	outputs: FlowRunOutputPresentationDTO[];
	/** The EndNode the run ended at, once one has run. */
	reached_end?: { graph_node_id: string; label: string; of_several: boolean };
};

/**
 * The node room a Conversation's agent is in right now: messages to it go into
 * that node (Guide while it works, a reply or Send now while it waits).
 */
export type ConversationRoomDTO = {
	flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
	node_label: string;
	graph_id: string;
	graph_version_id: string;
	state: "working" | "questionnaire" | "waiting_reply" | "interrupting";
	waiting_reason?: "user_interrupt";
	interrupt_cleanup?: { state: "pending" | "blocked"; command_id: string; client_command_id: string; old_turn_id: string; error_codes: string[] };
};

/**
 * An AINode that waits for the user, either on its questionnaire or after
 * ending its reply in plain text. Parallel branches may list several at once.
 */
export type BlockedAINodeDTO = {
	flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
	node_label: string;
	/** The Teammate in the node's room, when the node is bound to one. */
	teammate_id?: string;
	teammate_name?: string;
	conversation_id: string;
	graph_id: string;
	graph_version_id: string;
	reason: "questionnaire" | "waiting_reply" | "interrupting";
	waiting_reason?: "user_interrupt";
	interrupt_cleanup?: ConversationRoomDTO["interrupt_cleanup"];
	/** The start of the questionnaire or of the agent's last message. */
	preview: string;
	since: string;
};

export type FlowRunNodeVisitDTO = {
	visit_id: string;
	graph_node_id: string;
	visit_no: number;
	label: string;
	node_kind: string;
	status: string;
	execution_state: FlowRunNodeExecutionState;
	started_at?: string;
	/** terminal_at of the last attempt; absent while that attempt is open. */
	ended_at?: string;
	attempts: FlowRunNodeAttemptDTO[];
	summary: string;
	/** The latest attempt waits for the user (questionnaire, input or a plain-text reply); shown in yellow. */
	needs_user_input?: true;
};

export type FlowRunNodeAttemptSymbol =
	| "queued"
	| "running"
	| "waiting"
	| "done"
	| "ran"
	| "failed"
	| "stopped";

export type FlowRunNodeAttemptGuardOutcome = "passed" | "failed";

export type FlowRunNodeAttemptGuardDTO = {
	incoming_contract?: FlowRunNodeAttemptGuardOutcome;
	input_guard?: FlowRunNodeAttemptGuardOutcome;
	output_guard?: FlowRunNodeAttemptGuardOutcome;
	/** Bounded prose describing the failed check. */
	reason?: string;
	/** guard_checks.result_json.repair.repair_attempt of the failed check. */
	repair_attempt?: number;
	/** Configured maxRepairAttemptsPerNode. */
	max_repair_attempts?: number;
};

/** Exact persisted lifecycle facts, ordered by their normalized event sequence. */
export type FlowRunNodeLifecycleStepDTO = {
	id: string;
	kind: "status" | "guard" | "branch" | "input";
	status: string;
	label: string;
	occurred_at?: string;
	event_seq?: number;
	guard_id?: string;
};

export type FlowRunNodeAttemptOutputDTO = {
	node_result_id: string;
	content_url?: string;
	value_kind: "text" | "json" | "artifact";
	/** Published business output, materialized before the display limit. */
	text: string;
	truncated: boolean;
	/** Characters omitted from bounded display prose. */
	omitted_chars: number;
};

/** Every judgement is made here; WebUI renders these fields verbatim. */
export type FlowRunNodeAttemptDTO = NodeRunSummaryDTO & {
	cause: "arrival" | "guard_repair" | "recovery" | "guard_recheck" | "host_reopen";
	summary: string;
	error?: NodeFailureDTO;
	/** terminal_at - started_at; absent while running. */
	duration_ms?: number;
	symbol: FlowRunNodeAttemptSymbol;
	/** Short label on the attempt dot; absent for a plain successful arrival. */
	label?: string;
	/** One sentence for the expanded attempt. */
	detail_line: string;
	/** No inferred stages: attempts without event history expose only known state. */
	lifecycle?: FlowRunNodeLifecycleStepDTO[];
	/** Exact attempt's published NodeResult; absent before publication. */
	output?: FlowRunNodeAttemptOutputDTO;
	/** The shell.exec call of a ShellNode or Shell ToolNode attempt; its console output is read by this id. */
	shell_tool_invocation_id?: string;
	guard?: FlowRunNodeAttemptGuardDTO;
	/** Downstream node whose failed guard requested this repair attempt. */
	repair_requested_by_label?: string;
	/** The Flow is paused right after this attempt. */
	paused_after?: boolean;
};

/**
 * Who is waiting for this answer. An InputNode asks its fixed question; an
 * AINode asks a question it composed through tool:user.input_request and waits
 * in its own Conversation, where the person can also ask back.
 */
export type InputRequestAskerDTO = {
	kind: "input_node" | "ai_node";
	graph_node_id: string;
	node_label: string;
	node_run_id: string;
	flow_run_id: string;
	graph_id: string;
	graph_version_id: string;
	conversation_id?: string;
};

export type FlowRunInputPresentationDTO = {
	input_request_id: string;
	node_run_id: string;
	graph_node_id: string;
	asked_by: InputRequestAskerDTO;
	status: "pending" | "answered" | "cancelled";
	question: string;
	answer_label?: string;
	/** Bounded readable answer; the exact Input detail owns the detailed value. */
	answer_preview?: { text: string; truncated: boolean };
	created_at: string;
	answered_at?: string;
};

export type FlowRunOutputPresentationDTO = {
	value_kind?: "text" | "json" | "artifact";
	output_emission_id: string;
	/** Exact OutputNode attempt, including emissions outside the recent-output list. */
	node_run_id?: string;
	source_node_result_id?: string;
	graph_node_id: string;
	label: string;
	text: string;
	truncated: boolean;
	content_url?: string;
	artifacts: FlowRunOutputArtifactDTO[];
};

export type FlowRunOutputArtifactDTO = {
	artifact_id: string;
	kind: "image" | "file";
	mime: string;
	content_url: string;
	label: string;
};
