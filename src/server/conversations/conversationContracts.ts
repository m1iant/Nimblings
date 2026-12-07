import type { BlockedAINodeDTO, ConversationRoomDTO, InputRequestAskerDTO } from "../flowRuns/flowRunPresentationContracts";
import type {TurnSteerSummaryDTO} from "./steerRouteContracts";
import type { ModelSelectionDTO } from "../settings/modelSelectionContracts";
import type { TurnInterruptSummaryDTO } from "./interruptRouteContracts";
import type { QuestionnaireQuestion, ReadModelHint, RuntimeRef } from "../../core";
import type { HostedSearchActivity, JsonValue } from "../../core";
import type { ModelRequestProgress } from "../../core";
import type {
	ConversationItemKind,
	ConversationTurnStatus,
} from "../../storage";
import type { ReadRouteResponse } from "../http/routeSharedContracts";
import type { OperationDTO } from "../operations/operationRouteContracts";
import type { TextPreviewDTO } from "../http/routeSharedContracts";
import type { NodeFailureKind } from "../flowRuns/nodeFailure";
import type { ConversationInputDisplayPart } from "./conversationInputDtos";

export type ConversationPageTargetRefDTO = RuntimeRef;
export type ConversationPageReadModelHintDTO = ReadModelHint;

export type ConversationOwnerDTO =
	| {
			kind: "actor";
			actor_id: string;
			actor_kind: "captain" | "ordinary" | "teammate" | "nimbling";
			parent_actor_id?: string;
			teammate_id?: string;
			lifecycle: "active" | "closed" | "archived";
	  }
	| { kind: "default_ai_node"; discriminator: "actor_default_ai_node" };

export type ConversationIdentityDTO = {
	model_selection?: ModelSelectionDTO;
	conversation_id: string;
	owner: ConversationOwnerDTO;
	/** Runtime AINode Conversation hosted by an ordinary Actor. */
	graph_ai_node_target?: {
		graph_id: string; graph_version_id: string; graph_node_id: string;
		flow_run_id: string; node_run_id: string;
	};
	title: string;
	status: "open" | "closed";
	/** False when the composer must not be offered: the Conversation is closed, or a spawned
	 * ordinary Agent has finished its delegated Turn and returned its result. */
	accepts_messages?: boolean;
	message_refusal?: "closed" | "task_finished";
	created_at: string;
	closed_at?: string;
	target_ref: ConversationPageTargetRefDTO;
};

export type ConversationItemBodyDTO =
	| {
			kind: "text";
			parts?: ConversationInputDisplayPart[];
			text: string;
			truncated: boolean;
			omitted_chars: number;
			max_chars: number;
	  }
	| {
			kind: "json";
			preview: string;
			truncated: boolean;
			omitted_chars: number;
			max_chars: number;
	  }
	| { kind: "none" };

export type ConversationArtifactRefDTO = {
	artifact_id: string;
	role: string;
	ordinal: number;
};

/** Content-free navigation and live status for one exact delegated execution. */
export type ConversationAgentSummaryDTO = {
 task_label: string;
 prompt_available: boolean;
 spawn_state: "created" | "not_created";
 parent_actor_id?: string;
 parent_conversation_id: string;
 parent_turn_id: string;
 child_actor_id?: string;
 child_actor_kind?: string;
 /** Set when the child runs as a Teammate; the row shows the Teammate and opens its page. */
 child_teammate_id?: string;
 child_conversation_id?: string;
 child_turn_id?: string;
 child_turn_status?: string;
 child_started_at?: string;
 child_terminal_at?: string;
 /** background: the call ended at admission; the result reaches the parent later as a runtime notice. */
 mode?: "background";
 /** A background result has reached the parent: a delivery of it still counts (the Item that carried it reaches the model). */
 result_delivered?: true;
 /** The result was sent three times and none of them reached the model: nothing more is sent. */
 result_delivery_exhausted?: true;
};

/** One event of a Flow that Captain was told about while it waited on the Flow. */
export type FlowRunAttentionEventDTO = {
	event_seq: number;
	kind: "node_failed" | "user_question";
	graph_node_id: string;
	node_label: string;
	node_run_id: string;
	question_style?: "questionnaire" | "text";
	/** The Conversation in which an AINode asks. */
	conversation_id?: string;
	detail: string;
};

/**
 * An answered questionnaire on the result item: every question with its options and which
 * of them the person chose. `answer_form` is "choices" when each question was answered on
 * the card (an option label, or text under Other), and "text" when the person replied to the
 * whole questionnaire in their own words, so no option is marked. An option is marked only
 * when the answer names exactly one option with that label.
 */
export type ConversationAnsweredQuestionnaireDTO = {
	answer_form: "choices" | "text";
	questions: Array<{
		id: string;
		header: string;
		question: string;
		options: Array<{ label: string; description: string; chosen: boolean }>;
		/** Answers that match no option label: the person's own text under Other. */
		other_answers: string[];
		/** Answers that match several options sharing one label, so none of them is marked. */
		ambiguous_answers: string[];
	}>;
};

export type ConversationItemToolDTO = {
	tool_invocation_id: string;
	tool_id: string;
	operation_status: "starting" | "running" | "finished" | "crashed";
	outcome?: string;
	/** Successful search with a confirmed zero-result set, not a separate runtime outcome. */
	empty_result?: true;
	/** Small runtime result projection, independent of the redacted tool payload. */
	graph_run?: {
		graph_id: string; status: string; flow_run_id?: string; execution_phase?: string;
		/** graph.run: the Run version, so an event's node opens on the right canvas. */
		graph_version_id?: string;
		/** Events of the Flow Captain was told about (execution_phase "attention", or unreported ones listed with the end). */
		attention?: FlowRunAttentionEventDTO[];
	};
	/** The lines a file.read actually returned (1-based, inclusive), for the compact row. */
	file_read?: { start_line: number; end_line: number; line_count: number; total_lines?: number; start_byte?: number; end_byte?: number; size_bytes?: number; truncated: boolean };
	/** Search counts for the compact row; bodies stay on the operation route. */
	search?: { search_kind: "grep" | "glob"; match_count?: number; file_count?: number; truncated?: boolean };
	/** What a Teammate or Graph tool acted on, for the compact row: the Teammate, the Graph
	 * name and the revision the call produced or read, or how many Teammates a list returned. */
	target?: { teammate_id?: string; graph_name?: string; graph_revision?: number; count?: number; avatar_catalog?: true };
	/** A question asked with tool:user.input_request and its answer, so the exchange stays readable
	 * in the transcript after the answer box is gone: the call item carries the whole question, the
	 * result item carries the person's answer text. */
	input_request?: { prompt?: string; answer_label?: string; answer?: string; questionnaire?: ConversationAnsweredQuestionnaireDTO };
	/** reminder_set: the reminder this call made and where it stands. Absent when the call was refused. */
	reminder?: {
		reminder_id: string;
		note: string;
		delay_seconds: number;
		created_at: string;
		due_at: string;
		state: "pending" | "fired" | "delivered" | "cancelled";
		fired_at?: string;
		cancelled_at?: string;
		/** Who cancelled it (the Captain or Teammate that asked, or a Kill); absent when not recorded. */
		cancelled_by?: { kind: "captain" } | { kind: "teammate"; teammate_id: string } | { kind: "kill" } | { kind: "user" };
		/** The Item that handed it to Captain, for jumping to that line. */
		delivered_item_id?: string;
		delivered_at?: string;
	};
	/**
	 * Captain's shell.exec and graph.run calls only: `can_move` while the call runs in the foreground and
	 * the user may move it to the background (the row's one button); `moved_at` once the user did. Absent for every other call, for a call
	 * of a Teammate or a graph node, and for a call that ended without being moved.
	 */
	background?: { can_move: boolean; moved_at?: string; /** The user's button, or the handback time the caller asked for. */ moved_by?: "user" | "handback" };
	/** A successful initially-background Shell result names its durable process and launching call. */
	background_process?: { process_ref: string; operation_id: string };
	terminal_at?: string;
	/** Compact exact operation facts; expanded detail stays on the operation route. */
	operation?: OperationDTO;
	agent?: ConversationAgentSummaryDTO;
	/** Presence only; full admitted Tool payload is read on expansion. */
	detail_availability?: "available" | "none";
	detail?:
		| {
				kind: "json";
				value: JsonValue;
				omitted: boolean;
				omitted_chars: number;
				omitted_records: number;
		  }
		| {
				kind: "text";
				text: string;
				omitted: boolean;
				omitted_chars: number;
				omitted_records: 0;
		  }
		| {
				kind: "none";
				omitted: false;
				omitted_chars: 0;
				omitted_records: 0;
		  };
	operation_ref: ConversationPageTargetRefDTO;
};

export type AgentSpawnNoticeSourceDTO = {
	agent_spawn_id: string;
	child_actor_id: string;
	child_conversation_id: string;
	child_turn_id: string;
	child_status: string;
	/** Preview of this exact delegated Turn's input, for its task name. */
	task_text?: string;
	child_teammate_id?: string;
};

export type ConversationItemDTO = {
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	item_kind: ConversationItemKind;
	message_phase?: "commentary" | "final_answer";
	/** The provider declined to answer; the body is its refusal text. */
	refusal?: true;
	/** Readable summary of one provider reasoning item. The encrypted part never reaches the page. */
	reasoning?: { summary: string[] };
	accepted_command_id?: string;
	accepted_client_command_id?: string;
	runtime_notice?:
		/** The end of a Flow (any end), handed to Captain as a system Item of its Turn or as the input of a notice Turn; the body is the notice Captain read. */
		| { kind: "flow_terminal"; flow_run_id: string; graph_id: string; status: string }
		/** A background spawn's ended round handed to its caller; the body is the notice the model read. */
		| ({ kind: "agent_spawn_result" } & AgentSpawnNoticeSourceDTO)
		/**
		 * What a Session-wide Stop or Kill left for this Conversation, handed to the next real input's
		 * Turn as a system Item. `title` is "Killed by you" when any of its actions is a Kill, else "Stopped by you"; the body is the
		 * report the model read. A notice Turn reads only a Reminder of the same action: `reminder` is true and the title is "Kill reminder" /
		 * "Stop reminder", so one action does not look like two.
		 */
		| {
				kind: "session_stop_summary";
				title: "Stopped by you" | "Killed by you" | "Stop reminder" | "Kill reminder";
				reminder?: true;
				stop_action_ids: string[];
				actions: Array<{ stop_action_id: string; kind: "stop" | "kill" }>;
		  }
		/**
		 * Background command endings, due reminders and Agent results delivered to Captain or Teammate. A queued input may
		 * combine several sources; at least one list is nonempty. A single Agent keeps agent_spawn_result above.
		 * Running-Turn system Items retain their existing per-source shape. The body is the notice the model read.
		 */
		| {
				kind: "runtime_notice";
				/** Background Agent results carried by this same input; omitted when there are none. */
				agents?: AgentSpawnNoticeSourceDTO[];
				commands: Array<{ notice_id: string; process_ref: string; /** The Tool call that started it: what the process page is opened by. */ launching_operation_id: string; command?: string; outcome?: OperationDTO["outcome"] }>;
				reminders: Array<{
					notice_id: string;
					/** The reminder_set call that set it (its ToolInvocation id), for jumping to that call. */
					reminder_id: string;
					note: string;
					created_at: string;
					due_at: string;
					fired_at: string;
					/** When it was handed to Captain. */
					delivered_at: string;
					/** Only when it arrived at least a minute after it was due and the reason is known. */
					late_reason?: string;
					/** True when it arrived at least a minute after it was due, whether or not the reason is known. */
					late?: boolean;
				}>;
		  };
	/**
	 * A context checkpoint: earlier history was summarised here for later requests. Only the sizes are public,
	 * never the summary text: `source_tokens` is the estimated size of the history it replaces, `checkpoint_tokens`
	 * the estimated size of the summary, `input_tokens` what the compaction call read in all (instructions and
	 * tools included; provider count, absent when the provider reported none).
	 */
	compaction?: { model_call_id: string; source_tokens?: number; checkpoint_tokens: number; input_tokens?: number };
 steer?: TurnSteerSummaryDTO;
	/** Same-Turn output boundary at actual delivery, independent of earlier queue admission. */
	applied_after_item_ordinal?: number;
	interrupt?: TurnInterruptSummaryDTO;
	producer_turn_id?: string;
	body: ConversationItemBodyDTO;
	artifact_refs: ConversationArtifactRefDTO[];
	tool?: ConversationItemToolDTO;
	/** Authored request before it has a linked ToolInvocation. */
	tool_request?: {
		tool_id: string;
		input?: JsonValue;
		omitted: boolean;
		omitted_chars: number;
		omitted_records: number;
	};
	created_at: string;
};

export type ConversationTurnDependencyDTO =
	| {
			kind: "input_request";
			input_request_id: string;
			tool_invocation_id: string;
			status: "pending" | "answered" | "cancelled";
	  }
	| {
			kind: "agent_spawn";
			agent_spawn_id: string;
			child_turn_id: string;
			child_turn_status: ConversationTurnStatus;
			operation_status: "starting" | "running" | "finished" | "crashed";
	  }
	| {
			kind: "tool_operation";
			tool_invocation_id: string;
			tool_id: string;
			operation_status: "starting" | "running" | "finished" | "crashed";
			outcome?: string;
	  };

export type ConversationTurnFailureDTO = {
	/** Captain Turns carry their terminal diagnostic or ModelCall error; node-owned (AINode) Turns
	 * carry the normalized `node_runs.error_json` kind. */
	category:
		| "provider_unavailable" | "provider_timeout" | "provider_auth_failed"
		| "provider_rate_limited" | "provider_context_length" | "provider_content_filter"
		| "provider_bad_request" | "adapter_configuration_error" | "provider_stream_protocol_error"
		| "cancelled" | "interrupted" | "unknown"
		| "runtime_limit" | "work_protection" | "runtime_error"
		| NodeFailureKind;
	message: string;
	recovery_hint: string;
};

/** Why a Guard-repair or re-check Turn exists. Every label and reason is
 * resolved and redacted by the server; the client renders it verbatim. */
export type ConversationTurnRepairContextDTO = {
	guard_id: string;
	/** Node whose Guard rejected the value. */
	target_label: string;
	/** Node whose output was rejected and is being repaired. */
	source_label: string;
	reason?: string;
	expected?: string;
	actual?: string;
	repair_attempt?: number;
	max_repair_attempts?: number;
};

export type ConversationTurnSummaryDTO = {
	/** Earlier produced items of this Turn that the page left out, and the cursor to read them. */
	earlier_items?: { count: number; before_item_ordinal: number };
	/** Exact current internal checkpoint call. Only its content-free progress is
	 * public; active_model_call_id stays absent to keep summary streams hidden. */
	context_compaction?: { model_call_id: string };
	model_progress?: {
		model_call_id: string;
		progress: ModelRequestProgress;
		phase_since: string;
		last_observed_at: string;
		event_seq: number;
	};
	model_retry?: {
		episode_id: string;
		attempts_started: number;
		first_failed_at: string;
		retry_at?: string;
		not_before?: string;
		phase: "waiting" | "retrying";
	};
	turn_id: string;
	conversation_id: string;
	turn_ordinal: number;
	status: ConversationTurnStatus;
	actor: ConversationOwnerDTO;
	failure?: ConversationTurnFailureDTO;
	/** Redacted final result of the owning NodeRun; present only on the
	 * completed Turn that owns that result. */
	final_result_preview?: TextPreviewDTO;
	/** The NodeResult behind `final_result_preview`, for opening it whole. */
	final_result_ref?: { flow_run_id: string; node_result_id: string };
	repair_context?: ConversationTurnRepairContextDTO;
	input_item_id: string;
	input_item?: ConversationItemDTO;
 applied_inputs?: ConversationItemDTO[];
	retry_captain_turn_id: string;
	retry_of_turn_id?: string;
	retry_ordinal: number;
	parent_turn_id?: string;
	node_run_id?: string;
	/** The Graph node this Turn executed; a direct chat Turn has none. */
	node_ref?: { flow_run_id: string; graph_node_id: string; node_label: string; graph_name?: string };
	execution_teammate_id?: string;
	/**
	 * Present only on the Turn an `agent.spawn` created (agent_spawns.child_turn_id): who
	 * delegated the task and whether the spawn Tool already carried the result back. A
	 * direct-chat Turn in the same Conversation has no delegation.
	 */
	delegation?: {
		parent_turn_id: string;
		parent_conversation_id: string;
		parent_actor_kind: "captain" | "ordinary" | "teammate" | "nimbling";
		parent_teammate_id?: string;
		/** The AINode whose Turn delegated, when the parent Turn ran inside a Graph. */
		parent_node?: { node_run_id: string; graph_node_id?: string; node_label?: string };
		/** Node label when delegated from a Graph node, else "Captain agent", the Teammate/Agent title. */
		parent_label: string;
		/** The `agent.spawn` Tool invocation (Operation) that created this Turn. */
		spawn_operation_id: string;
		/** Actual spawn mode; older saved DTOs may not contain it. */
		mode?: "foreground" | "background";
		/** Actual agent.spawn task order in this Nimbling's Conversation; chat, retries and notices do not count. */
		task_number?: number;
		previous_task_turn_id?: string;
		/** Time the result was first delivered to the parent: the first notice delivery for
		 * background work, or the spawn Tool result for foreground work. Absent until delivered. */
		result_returned_at?: string;
	};
	ready_event_seq: number;
	items: ConversationItemDTO[];
	hosted_searches?: ConversationHostedSearchDTO[];
	dependencies: ConversationTurnDependencyDTO[];
	active_model_call_id?: string;
	target_ref: ConversationPageTargetRefDTO;
	created_at: string;
	started_at?: string;
	terminal_at?: string;
};

export type ConversationHostedSearchDTO = {
	turn_id: string;
	model_call_id: string;
	model_call_ordinal: number;
	first_event_seq: number;
	latest_event_seq: number;
	response_first_item_ordinal?: number;
	next_response_first_item_ordinal?: number;
	activity: HostedSearchActivity;
	model_status: "starting" | "running" | "finished" | "crashed";
	model_outcome?: string;
};

export type ConversationPendingInputRequestDTO = {
	input_request_id: string;
	source_kind: string;
	/** Set for a FlowRun question: which node waits, and for an AINode the Conversation to ask back in. */
	asked_by?: InputRequestAskerDTO;
	status: "pending";
	has_prompt: boolean;
	prompt_preview?: TextPreviewDTO;
	/** A multiple-choice questionnaire; the card offers its options plus "Other". */
	questions?: QuestionnaireQuestion[];
	/** Captain asked it: a message sent from the Captain page's box is its plain-text answer instead of skipping it. */
	message_answers?: true;
	answer_label?: string;
	answer_label_truncated?: boolean;
	answer_label_omitted_chars?: number;
	answer_label_max_chars?: number;
	has_answer: false;
	created_at: string;
};

export type ConversationQueuedInputDTO = {
	command_id: string;
	command_type: "captain.send_message" | "ainode.send_message" | "steer.retarget_as_queue";
	queue_scope: string;
	queue_seq: number;
	queue_position: number;
	status: "queued";
	item: ConversationItemDTO;
	created_at: string;
	updated_at: string;
};

export type ConversationPageLimitsDTO = {
	turns: number;
	queued_inputs: number;
	item_preview_chars: number;
};

export type ConversationPageDTO = {
	input_capabilities?: import("../../storage").QueueActionCapabilities["actions"];
	pending_resume?: ReturnType<typeof import("../../storage").readConversationRecoveryFactsSync>["pending_resume"];
	reopen_state?: ReturnType<typeof import("../../storage").readConversationReopenStateSync>;
	status: "ok";
	kind: "conversation";
	session_id: string;
	conversation_id: string;
	title: string;
	conversation_status: "open" | "closed";
	target_ref: ConversationPageTargetRefDTO;
	read_model_hints: ConversationPageReadModelHintDTO[];
	related_refs: ConversationPageTargetRefDTO[];
	conversation: ConversationIdentityDTO;
	recent_turns: ConversationTurnSummaryDTO[];
	queued_inputs: ConversationQueuedInputDTO[];
	/** Accepted direct Agent messages waiting for their owning Conversation's next Turn. */
	/** queued_command means the input is already represented by the manageable command queue. */
	pending_agent_messages?: Array<{ item_id: string; text: string; created_at: string; queued_command: boolean }>;
	retryable_interrupted_turn_id?: string;
	/**
	 * Set with `retryable_interrupted_turn_id` when inputs (messages and runtime notices) wait in the Conversation's queue: they do not
	 * start before the interrupted reply is resumed, then run in order.
	 */
	queued_behind_resume_count?: number;
	/**
	 * Whether the Interrupt beside this Conversation's Send box can be pressed, by the same rule the interrupt command applies.
	 * Captain: it ends the Captain reply and what the reply waits for in the foreground; background commands, background Agents, reminders
	 * and Flows keep running. A Teammate, direct chat or node room: it ends (or, in a node, pauses) the reply working there.
	 * A round a caller waits for in the foreground, a node of a paused Session and a cleanup still under way are unavailable and
	 * name why.
	 */
	turn_interrupt?: { available: true; expected_turn_id: string } | { available: false; reason: string };
	pending_input_requests: ConversationPendingInputRequestDTO[];
	/** Captain only: the AINodes of active Runs that wait for the user. */
	blocked_ai_nodes?: BlockedAINodeDTO[];
	/** An agent's Conversation: the node room it is in right now, if any. */
	room?: ConversationRoomDTO;
	has_older_turns: boolean;
	next_before_turn_ordinal?: number;
	has_more_queued_inputs: boolean;
	limits: ConversationPageLimitsDTO;
};

export type ConversationPageReadOptions = {
	turnPagingMode?: "actual";
	turnLimit?: number;
	queueLimit?: number;
	beforeTurnOrdinal?: number;
	/** Only Turns at or after this ordinal (a live refresh of the Turns that can still change). */
	fromTurnOrdinal?: number;
	/** At most this many produced items per Turn, the newest. */
	itemLimit?: number;
	/** Only produced items before this ordinal: the next earlier slice of a large Turn. */
	beforeItemOrdinal?: number;
	/** Only produced items at or after this ordinal (a refresh from the earliest step the page holds). */
	fromItemOrdinal?: number;
	transcriptScope?:
		| Readonly<{ kind: "turn"; turnId: string }>
		| Readonly<{
				kind: "node_run";
				nodeRunId: string;
		  }>;
};

export type ConversationInvalidRequestDTO = {
	status: "invalid_request";
	code:
		| "invalid_turn_limit"
		| "invalid_queue_limit"
		| "invalid_turn_cursor"
		| "retry_chain_too_long";
	message: string;
};

export type ConversationPageReadDTO =
	| ConversationPageDTO
	| ConversationInvalidRequestDTO;

export type ConversationPageRouteParams = {
	sessionId: string;
	conversationId: string;
	options?: ConversationPageReadOptions;
};

export type ConversationPageRouteReadDTO =
	| ConversationPageReadDTO
	| {
			status: "not_found";
			session_id: string;
			conversation_id: string;
	  };

export type ConversationPageRouteResponse = ReadRouteResponse<
	ConversationPageRouteReadDTO,
	200 | 400 | 404
>;
