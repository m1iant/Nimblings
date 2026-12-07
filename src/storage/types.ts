import type { JsonValue } from "../core";
import type { GraphSnapshotDocument } from "../graph";
import type { SqliteDatabase } from "./sqlite/driverTypes";

export type SessionDbRef = {
	session_id: string;
	project_root: string;
	db_path: string;
};

export type OpenSessionDbInput = {
	session_id: string;
	project_root: string;
	state_dir?: string;
	create_if_missing?: boolean;
};

export type OpenSessionDbResult = {
	db: SessionDbHandle;
	session: SessionDbRef;
};

export type StorageReader = {
	readonly sqlite: SqliteDatabase;
	readonly session: SessionDbRef;
};

export type StorageTransaction = {
	sqlite: SqliteDatabase;
	session: SessionDbRef;
	registerTransactionHooks?(hooks: StorageTransactionHooks): void;
};

export type StorageTransactionHooks = {
	before_commit?: () => void;
	after_commit?: () => void;
	after_rollback?: () => void;
};

export type SessionDbHandle = StorageTransaction & {
	close(): void;
	transaction<T>(fn: (tx: StorageTransaction) => T): T;
	transactionImmediate?<T>(fn: (tx: StorageTransaction) => T): T;
};

export type StoredEvent<TPayload = JsonValue> = {
	event_seq: number;
	event_type: string;
	payload_json: string;
	occurred_at: string;
	operation_id: string | null;
	caused_by_event_seq: number | null;
	subject_kind: string | null;
	subject_id: string | null;
	payload: TPayload;
};

export type PutArtifactInput = {
	artifact_id?: string;
	artifact_kind: string;
	mime: string;
	text?: string;
	bytes?: Uint8Array;
	storage_preference?: "inline" | "file";
	created_at?: string;
};

export type ArtifactRecord = {
	artifact_id: string;
	artifact_kind: string;
	mime: string;
	size_bytes: number;
	sha256: string;
	storage_kind: "inline" | "file";
	inline_bytes?: Uint8Array;
	storage_path?: string;
	created_at: string;
};

export type GraphSnapshotRecord = {
	graph_snapshot_id: string;
	graph_id: string;
	revision_no: number;
	document: GraphSnapshotDocument;
	created_at: string;
};

export type GraphVersionRow = {
	/** Temporary vocabulary: this is exactly the GraphSnapshot id. */
	graph_version_id: string;
	graph_id: string;
	revision_ordinal: number;
	name: string;
	execution_profile_json: GraphSnapshotDocument["execution_profile"];
	graph_payload_json: GraphSnapshotDocument["graph"];
	created_at: string;
};

export type GraphRow = {
	graph_id: string;
	/** Session ownership is supplied by the per-Session database handle. */
	session_id: string;
	selected_snapshot_id: string;
	created_at: string;
	updated_at: string;
};

export type FlowRunRow = {
	flow_run_id: string;
	graph_id: string;
	/** Temporary vocabulary: exactly the bound graph_snapshot_id. */
	graph_version_id: string;
	status: string;
	active: boolean;
	created_at: string;
	started_at?: string;
	updated_at: string;
	terminal_at?: string;
};

export type NodeRunRow = {
	node_run_id: string;
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
	status: string;
	result_node_result_id?: string;
	result_value_kind?: "text" | "json" | "artifact";
	result_text_body?: string;
	result_json_body?: JsonValue;
	error_json?: JsonValue;
	ready_event_seq?: number;
	conversation_id?: string;
	turn_id?: string;
	created_at: string;
	started_at?: string;
	updated_at: string;
	terminal_at?: string;
};

export type NodeResultRow = {
	node_result_id: string;
	node_run_id: string;
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
	value_kind: "text" | "json" | "artifact";
	text_body?: string;
	json_body?: JsonValue;
	result_text: string;
	artifact_id?: string;
	artifact_ids?: string[];
	created_at: string;
};

export type InputRequestRow = {
	input_request_id: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_node_id?: string;
	status: string;
	created_at: string;
	answered_at?: string;
};

export type OutputNodeEmissionRow = {
	/** Temporary DTO name: exactly output_node_run_id. */
	output_emission_id: string;
	flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
	source_node_result_id: string;
	output_text: string;
	artifact_ids?: string[];
	created_at: string;
};

export type OperationRow = {
	operation_id: string;
	operation_kind: "model" | "tool" | "typescript" | "shell";
	operation_status: "starting" | "running" | "finished" | "crashed";
	outcome?:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_snapshot_id?: string;
	graph_node_id?: string;
	attempt?: number;
	created_at: string;
	started_at?: string;
	updated_at: string;
	terminal_at?: string;
	starting_event_seq: number;
	latest_event_seq: number;
};

export type ModelCallRow = {
	model_call_id: string;
	operation_id: string;
	provider_id: string;
	model_id: string;
	operation_status: string;
	outcome?: string;
	response_first_item_id?: string;
	response_last_item_id?: string;
	usage_json?: JsonValue;
	stop_reason?: string;
	error_json?: JsonValue;
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_version_id?: string;
	graph_node_id?: string;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
	created_event_seq: number;
	last_event_seq: number;
};

export type ToolInvocationRow = {
	tool_invocation_id: string;
	operation_id: string;
	tool_kind?: string;
	tool_id: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	input_json?: JsonValue;
	result_json?: JsonValue;
	result_item_id?: string;
	detail_json?: JsonValue;
	artifact_ids?: string[];
	error_json?: JsonValue;
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_version_id?: string;
	graph_node_id?: string;
	source_model_call_id?: string;
	source_model_tool_call_id?: string;
	source_tool_call_item_id?: string;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
	created_event_seq?: number;
	last_event_seq?: number;
};

export type AgentActorRow = {
	actor_id: string;
	actor_kind: string;
	parent_actor_id?: string;
	primary_conversation_id?: string;
	teammate_id?: string;
	depth: number;
	child_count: number;
	lifecycle: string;
	active_turn_id?: string;
	active_node_run_id?: string;
	created_event_seq: number;
	created_at: string;
	updated_at: string;
	archived_at?: string;
};

export type AgentSpawnRow = {
	agent_spawn_id: string;
	parent_actor_id: string;
	parent_conversation_id: string;
	parent_turn_id: string;
	parent_model_call_id: string;
	source_tool_call_item_id: string;
	child_actor_id: string;
	child_actor_kind: string;
	/** The Teammate the child Actor runs as, when it is a Teammate. */
	child_teammate_id?: string | null;
	child_conversation_id: string;
	child_turn_id: string;
	child_turn_status: string;
	child_turn_ordinal: number;
	child_input_item_id: string;
	spawn_instruction?: string;
	created_event_seq: number;
	created_at: string;
	child_started_at?: string;
	child_terminal_at?: string;
};

export type TypeScriptExecutionRow = {
	typescript_execution_id: string;
	operation_id: string;
	operation_status: string;
	outcome?: string;
	input_json: JsonValue;
	result_json?: JsonValue;
	diagnostics_json?: JsonValue;
	flow_run_id: string;
	node_run_id: string;
	graph_version_id: string;
	graph_node_id: string;
	attempt: number;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type GuardCheckRow = {
	guard_check_id: string;
	flow_run_id: string;
	node_run_id: string;
	graph_version_id: string;
	graph_node_id: string;
	attempt: number;
	guard_id: string;
	outcome: "passed" | "failed";
	result_json?: JsonValue;
	created_at: string;
};

export type GuardPolicyDecisionRow = {
	policy_decision_id: string;
	flow_run_id: string;
	node_run_id: string;
	graph_version_id: string;
	graph_node_id: string;
	attempt: number;
	policy_id: string;
	outcome: "allowed" | "denied";
	reason_code: string;
	detail_json?: JsonValue;
	created_at: string;
};

export type FlowVariableRow = {
	flow_run_id: string;
	graph_version_id: string;
	variable_name: string;
	is_set: boolean;
	value_json?: JsonValue;
};
