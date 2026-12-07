
import type { CaptainPendingTurnChoice, QueueManagementCommandType, JsonValue, FlowTeammatesBusyDetails } from "../../core";

export type CommandType =
	| import("../../core").TurnInterruptCommandType
	| import("../../core").TurnSteerCommandType
	| QueueManagementCommandType
	| "session.pause"
	| "session.continue"
	| "captain.send_message"
	| "ainode.send_message"
	| "graph.run"
	| "input.answer"
	| "turn.pause"
	| "turn.continue"
	| "turn.abandon_interrupted"
	| "turn.retry_interrupted"
	| "flow.pause"
	| "flow.continue"
	| "flow.stop"
	| "flow.restart"
	| "reminder.cancel"
	| "conversation.interrupt";

export type AcceptedInput = {
	text?: string;
	json?: JsonValue;
};

export type CommandRequest =
	| {
			client_command_id: string;
			command_type: "turn.abandon_interrupted";
			conversation_id: string;
			turn_id: string;
			expected_retryable_event_seq: number;
			server_ids?: { command_id?: string };
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type: "session.pause" | "session.continue";
			expected_control_sequence: number;
			server_ids?: { command_id?: string };
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type: "captain.send_message";
			captain_pending_turn?: CaptainPendingTurnChoice;
			conversation_id: string;
			input: AcceptedInput;
			server_ids?: {
				command_id?: string;
				input_item_id?: string;
				turn_id?: string;
			};
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type: "ainode.send_message";
			conversation_id: string;
			input: AcceptedInput;
			server_ids?: {
				command_id?: string;
				input_item_id?: string;
				turn_id?: string;
				node_run_id?: string;
			};
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type: "graph.run";
			graph_id: string;
			graph_snapshot_id?: string;
			/** Declared-variable overrides for the new Run; validated against the bound Snapshot when the Command is applied. */
			initial_variables?: Record<string, JsonValue>;
			/** The attempt of an ended Run of this Graph that the new Run continues from. */
			continue_from_node_run_id?: string;
			server_ids?: { command_id?: string; flow_run_id?: string };
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type: "input.answer";
			input_request_id: string;
			answer: JsonValue;
			server_ids?: { command_id?: string; result_item_id?: string };
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type:
				| "turn.pause"
				| "turn.continue"
				| "turn.retry_interrupted";
			conversation_id: string;
			turn_id: string;
			server_ids?: { command_id?: string; turn_id?: string };
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type: "flow.pause" | "flow.continue" | "flow.stop";
			flow_run_id: string;
			server_ids?: { command_id?: string };
			now?: string;
	  }
	| {
			/**
			 * Interrupt the Conversation's current execution without ending it: an
			 * AINode Turn pauses its node and Flow, any other Turn pauses itself.
			 */
			client_command_id: string;
			command_type: "conversation.interrupt";
			conversation_id: string;
			/** The Turn the caller saw running; a different current Turn rejects the Command. */
			expected_turn_id?: string;
			server_ids?: { command_id?: string };
			now?: string;
	  }
	| {
			client_command_id: string;
			command_type: "flow.restart";
			flow_run_id: string;
			/** Declared-variable overrides for the fresh Run; validated against the source Flow's Snapshot. */
			initial_variables?: Record<string, JsonValue>;
			server_ids?: { command_id?: string; flow_run_id?: string };
			now?: string;
	  };

export type CommandRecord = {
	command_id: string;
	client_command_id: string;
	request_hash: string;
	command_type: CommandType;
	queue_scope: string;
	queue_seq: number;
	input_item_id: string | null;
	answer_json: string | null;
	target_graph_id: string | null;
	target_graph_snapshot_id: string | null;
	target_conversation_id: string | null;
	target_turn_id: string | null;
	expected_retryable_event_seq?: number | null;
	captain_pending_choice?: CaptainPendingTurnChoice["choice"] | null;
	target_flow_run_id: string | null;
	target_reminder_id: string | null;
	target_input_request_id: string | null;
	/** Stable JSON object of declared-variable overrides; only `graph.run` and `flow.restart` carry it. */
	initial_variables_json: string | null;
	/** `graph.run` only: the ended Run's attempt the new Run continues from. */
	continue_from_node_run_id: string | null;
	status: "queued" | "applied" | "cancelled" | "failed";
	applied_turn_id: string | null;
	applied_flow_run_id: string | null;
	failure_code: string | null;
	failure_json: string | null;
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
};

export type SubmitCommandResult =
	| {
			kind: "accepted";
			command: CommandRecord;
			/** The Turns this command itself ended (a Stop, an Interrupt, a Flow's cancellation). Not stored; an idempotent retry has none. */
			ended_turn_ids?: string[];
	  }
	| { kind: "idempotent"; command: CommandRecord }
	| {
			kind: "conflict";
			existing_command_id: string;
			existing_request_hash: string;
	  }
	| { kind: "rejected"; code: string; message: string; details?: FlowTeammatesBusyDetails };

export type AcceptedUserInputArtifactAdmission = {
	artifact_id: string;
	role: "body" | "attachment";
	ordinal: number;
};
