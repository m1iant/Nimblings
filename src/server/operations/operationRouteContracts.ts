import type {
	CommandResultDTO,
	ErrorSummary,
	FactViewBoundary,
	JsonValue,
	ShellConsoleOutputState,
	ShellConsoleOutputText,
} from "../../core";
import type {
	ServerPushReadModelHint,
	ShellOutputSnapshotDTO,
} from "../bootstrap/contextTypes";
import type { SessionBackgroundAgentDTO, ShellProcessRuntimeDTO } from "./processRouteContracts";
import type { ModelSelectionDTO } from "../settings/modelSelectionContracts";
import type {
	CommandRouteResponse,
	ContentRefDTO,
	OperationRuntimeRefDTO,
	PageActionDTO,
	ReadRouteResponse,
	TextPreviewDTO,
	TimelineRuntimeRefDTO,
} from "../http/routeSharedContracts";

export type FlowRunOperationDTO = {
	graph_id: string;
	graph_name?: string;
	/** Revision number of the Graph version the FlowRun ran. */
	graph_revision?: number;
	flow_run_id?: string;
	status: string;
	execution_phase: "admission" | "execution";
};

export type OperationDTO = {
	view_boundary: FactViewBoundary;
	operation_id: string;
	operation_kind: string;
	/** Exact durable Tool identity when this Operation owns a ToolInvocation. */
	tool_id?: string;
	/** Exact current Flow/command state; does not change the tool's durable status. */
	graph_run?: FlowRunOperationDTO;
	operation_status: string;
	outcome?: string;
	title: string;
	summary: string;
	compact_target?: string;
	target_ref: OperationRuntimeRefDTO;
	provenance_refs: OperationRuntimeRefDTO[];
	created_at: string;
	started_at?: string;
	updated_at: string;
	terminal_at?: string;
};

export type FlowRunOperationsDTO = {
	active_operations: OperationDTO[];
	recent_operations: OperationDTO[];
	active_search_exhausted: boolean;
	active_next_before_event_seq?: number;
	recent_search_exhausted: boolean;
	recent_next_before_event_seq?: number;
};

export type OperationCancellationDetailDTO = {
	outcome: "cancelled" | "interrupted";
	code?: string;
	message?: string;
	message_omitted?: boolean;
	message_omitted_chars?: number;
	retryable?: boolean;
	reason?: string;
	reason_omitted?: boolean;
	reason_omitted_chars?: number;
};

export type ToolInvocationEvidenceFieldsDTO = {
	cancellation?: OperationCancellationDetailDTO;
};

export type ShellOperationDetailView = ToolInvocationEvidenceFieldsDTO & {
	empty_result?: true;
	kind: "shell";
	tool_invocation_id: string;
	tool_id: string;
	tool_kind?: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	command?: string;
	command_omitted?: boolean;
	command_omitted_chars?: number;
	cwd_summary?: OperationPathSummaryDTO;
	shell?: string;
	shell_omitted?: boolean;
	shell_omitted_chars?: number;
	mode?: string;
	process_ref?: string;
	process?: ShellProcessDetailDTO;
	foreground_result?: ShellForegroundResultDTO;
	/** Saved stdout and stderr in arrival order with color codes; older records have only the separate streams. */
	console_output?: ShellConsoleOutputText;
	/** While the command runs: the content_delta stream of its console output. */
	live_stream_id?: string;
	input_ref?: string;
	result_ref?: string;
	error?: ShellOperationErrorSummaryDTO;
};

/** A foreground Shell completes in its ToolInvocation; it has no ShellProcess identity. */
export type ShellForegroundResultDTO = {
	terminal?: ShellProcessTerminalDTO;
	duration_ms?: number;
	stdout?: ShellForegroundOutputDTO;
	stderr?: ShellForegroundOutputDTO;
};

export type ShellForegroundOutputDTO = {
	text: string;
	bytes?: number;
	truncated: boolean;
	omitted?: boolean;
	omitted_chars?: number;
};

export type ShellOperationErrorSummaryDTO = {
	code?: string;
	message?: string;
	message_omitted?: boolean;
	message_omitted_chars?: number;
	retryable?: boolean;
	reason?: string;
	reason_omitted?: boolean;
	reason_omitted_chars?: number;
	has_detail_body?: boolean;
	detail?: ShellProcessDiagnosticSummaryDTO;
};

export type ShellProcessDiagnosticSummaryDTO = {
	json_kind: "object" | "array" | "string" | "number" | "boolean" | "null";
	field_count?: number;
	item_count?: number;
	has_code: boolean;
	has_message: boolean;
	has_retryable: boolean;
	has_nested_values: boolean;
	has_string_values: boolean;
	has_number_values: boolean;
	has_boolean_values: boolean;
};

export type ShellProcessDetailDTO = {
	process_ref: string;
	origin_tool_invocation_id: string;
	operation_status: "starting" | "running" | "finished" | "crashed";
	outcome?: string;
	command?: string;
	command_omitted?: boolean;
	command_omitted_chars?: number;
	cwd_summary?: OperationPathSummaryDTO;
	shell?: string;
	shell_omitted?: boolean;
	shell_omitted_chars?: number;
	readiness_value?: JsonValue;
	readiness_value_omitted?: boolean;
	readiness_value_omitted_chars?: number;
	readiness_value_omitted_records?: number;
	terminal?: ShellProcessTerminalDTO;
	stdout?: ShellStoredOutputDTO;
	stderr?: ShellStoredOutputDTO;
	diagnostic?: ShellProcessDiagnosticSummaryDTO;
	created_at: string;
	started_at?: string;
	updated_at: string;
	terminal_at?: string;
	/** Durable ending, host ownership and Stop availability; the Processes list uses the same block. */
	runtime?: ShellProcessRuntimeDTO;
};

export type ShellProcessTerminalDTO =
	| { kind: "exit"; exit_code: number; timed_out: false }
	| { kind: "signal"; signal: string; timed_out: false }
	| {
			kind: "timeout";
			timed_out: true;
			exit_code?: number;
			signal?: string;
	  }
	| { kind: "cancelled" }
	| { kind: "interrupted" }
	| { kind: "unknown" }
	| { kind: "crashed" };

export type ShellStoredOutputDTO = {
	bytes: number;
	truncated: boolean;
	tail?: string;
	tail_omitted?: boolean;
	tail_omitted_chars?: number;
	max_tail_bytes: number;
};

export type ShellLiveOutputSnapshotDTO = {
	status: "ok";
	session_id: string;
	operation_id: string;
	process_ref: string;
	storage_operation_status: "starting" | "running" | "finished" | "crashed";
	storage_outcome?: string;
	runtime_snapshot_status: string;
	command?: string;
	command_omitted?: boolean;
	command_omitted_chars?: number;
	cwd_summary?: OperationPathSummaryDTO;
	shell?: string;
	shell_omitted?: boolean;
	shell_omitted_chars?: number;
	runtime_duration_ms?: number;
	/** Separate plain streams of a background process; a foreground command has only the console. */
	stdout?: ShellLiveOutputStreamDTO;
	stderr?: ShellLiveOutputStreamDTO;
	/** stdout and stderr in arrival order with color codes; later chunks continue at `next_sequence`. */
	console?: ShellConsoleOutputState;
	/** The content_delta stream that carries this command's later chunks. */
	stream_id: string;
	/** The ending is already stored but this host still holds the process, so output keeps coming. */
	durable_terminal?: true;
	read_model_hints: ServerPushReadModelHint[];
};

export type ShellLiveOutputStreamDTO = ShellOutputSnapshotDTO & {
	text_omitted?: boolean;
	text_omitted_chars?: number;
};

export type ShellLiveOutputSnapshotReadDTO =
	| ShellLiveOutputSnapshotDTO
	| {
			status: "not_found";
			session_id: string;
			operation_id: string;
	  }
	| {
			status: "not_active";
			session_id: string;
			operation_id: string;
			process_ref: string;
			operation_status: "finished" | "crashed";
			outcome: string;
			/** Absent for a foreground command, which has no managed process. */
			process?: ShellProcessDetailDTO;
	  }
	| {
			status: "unavailable";
			session_id: string;
			operation_id: string;
			process_ref?: string;
			error: ErrorSummary;
	  };

export type ToolOperationDetailView = ToolInvocationEvidenceFieldsDTO & {
	kind: "tool";
	tool_invocation_id: string;
	tool_id: string;
	tool_kind?: string;
	renderer_hint?: "generic" | "skill" | "mcp";
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	has_input?: boolean;
	input?: ToolInvocationJsonSummaryDTO;
	/** Complete authored input of this exact graph.create invocation. */
	graph_create_input?: JsonValue;
	input_value?: JsonValue;
	input_value_omitted?: boolean;
	input_value_omitted_chars?: number;
	input_value_omitted_records?: number;
	input_ref?: string;
	result_ref?: string;
	result_ok?: boolean;
	result_status?: string;
	result_summary?: string;
	/** Source was a complete JSON object/array before text materialization. */
	result_summary_format?: "json";
	result_summary_omitted?: boolean;
	result_summary_omitted_chars?: number;
	ui_text?: string;
	ui_text_format?: "json";
	ui_text_omitted?: boolean;
	ui_text_omitted_chars?: number;
	structured_keys?: string[];
	has_structured?: boolean;
	structured?: ToolInvocationJsonSummaryDTO;
	structured_value?: JsonValue;
	structured_value_omitted?: boolean;
	structured_value_omitted_chars?: number;
	structured_value_omitted_records?: number;
	has_detail?: boolean;
	detail?: ToolInvocationJsonSummaryDTO;
	detail_value?: JsonValue;
	detail_value_omitted?: boolean;
	detail_value_omitted_chars?: number;
	detail_value_omitted_records?: number;
	content_ref_count?: number;
	error?: ToolInvocationErrorSummaryDTO;
	generic?: GenericToolDetailView;
	introspection?: IntrospectionToolDetailView;
	skill?: SkillToolDetailView;
	mcp?: McpToolDetailView;
	image?: ImageToolDetailView;
};

export type ImageToolDetailView = {
	/** generation: tool:image.generate; read: the snapshot tool:image.read took of a workspace image. */
	image_detail_kind: "generation" | "read";
	/** read: the path exactly as the call gave it, and the snapshot's pixel size. */
	path?: string;
	width?: number;
	height?: number;
	mode?: "generate" | "edit";
	prompt_preview?: TextPreviewDTO;
	model?: string;
	artifact_id?: string;
	content_url?: string;
	mime?: string;
	size_bytes?: number;
	reference_count?: number;
};

export type IntrospectionToolDetailView = {
	/** The saved result after applying the tool's output budget. */
	result?: {
		domain: "graph" | "flow" | "query" | "overview";
		view: string;
		snapshot_event_seq: number;
		data: JsonValue;
		output?: JsonValue;
		model_projection?: JsonValue;
	};
	/** The saved tool return, not a reconstruction or a projected ModelRequest. */
	model_text?: string;
	reason?: string;
	reason_omitted?: boolean;
	reason_omitted_chars?: number;
	query_kind?: string;
	dataset_label: string;
	scope:
		| "session"
		| "current_flow_run"
		| "selected_flow_run"
		| "selected_record";
	scope_label: string;
	filters?: IntrospectionToolFilterDTO[];
	limit?: number;
	include_content?: string;
	result_count?: number;
	result_truncated?: boolean;
	continuation_available?: boolean;
	evidence_truncated?: boolean;
	evidence_omitted?: boolean;
	evidence_omitted_chars?: number;
	evidence_omitted_records?: number;
	records?: IntrospectionToolRecordDTO[];
	materialization_error?: string;
	materialization_error_omitted?: boolean;
	materialization_error_omitted_chars?: number;
	result_summary?: string;
	result_summary_omitted?: boolean;
	result_summary_omitted_chars?: number;
	validation?: {
		status: "invalid";
		code?: string;
		message: string;
		message_omitted?: boolean;
		message_omitted_chars?: number;
		path?: string;
	};
};

export type IntrospectionToolRecordDTO = {
	ordinal: number;
	value: JsonValue;
};

export type IntrospectionToolFilterDTO = {
	field: string;
	value: string | number | boolean;
};

export type GenericToolDetailView = ToolInvocationEvidenceFieldsDTO & {
	tool_detail_kind: "generic";
	renderer_hint: "generic";
	tool_invocation_id: string;
	tool_id: string;
	tool_kind?: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	has_input?: boolean;
	input?: ToolInvocationJsonSummaryDTO;
	input_value?: JsonValue;
	input_value_omitted?: boolean;
	input_value_omitted_chars?: number;
	input_value_omitted_records?: number;
	input_ref?: string;
	result_ref?: string;
	result_ok?: boolean;
	result_status?: string;
	result_summary?: string;
	result_summary_format?: "json";
	result_summary_omitted?: boolean;
	result_summary_omitted_chars?: number;
	ui_text?: string;
	ui_text_format?: "json";
	ui_text_omitted?: boolean;
	ui_text_omitted_chars?: number;
	structured_keys?: string[];
	has_structured?: boolean;
	structured?: ToolInvocationJsonSummaryDTO;
	structured_value?: JsonValue;
	structured_value_omitted?: boolean;
	structured_value_omitted_chars?: number;
	structured_value_omitted_records?: number;
	has_detail?: boolean;
	detail?: ToolInvocationJsonSummaryDTO;
	detail_value?: JsonValue;
	detail_value_omitted?: boolean;
	detail_value_omitted_chars?: number;
	detail_value_omitted_records?: number;
	content_refs?: string[];
	content_ref_count?: number;
	error?: ToolInvocationErrorSummaryDTO;
};

export type ToolInvocationJsonValueKind =
	| "object"
	| "array"
	| "string"
	| "number"
	| "boolean"
	| "null";

export type ToolInvocationJsonSummaryDTO = {
	value_kind: ToolInvocationJsonValueKind;
	key_count?: number;
	keys?: string[];
	keys_truncated?: boolean;
	key_limit?: number;
	item_count?: number;
	has_string_values: boolean;
	has_number_values: boolean;
	has_boolean_values: boolean;
	has_null_values: boolean;
	has_array_values: boolean;
	has_object_values: boolean;
};

export type ToolInvocationErrorSummaryDTO = {
	code?: string;
	message?: string;
	message_omitted?: boolean;
	message_omitted_chars?: number;
	retryable?: boolean;
	reason?: string;
	reason_omitted?: boolean;
	reason_omitted_chars?: number;
	has_detail_body?: boolean;
	detail?: ToolInvocationJsonSummaryDTO;
};

export type SkillToolDetailView = {
	skill_action: "load" | "resource_read";
	skill_name?: string;
	skill_name_omitted?: boolean;
	skill_name_omitted_chars?: number;
	expected_content_hash?: string;
	content_hash?: string;
	actual_content_hash?: string;
	skill_revision_id?: string;
	skill_resource_revision_id?: string;
	resource_kind?: "reference" | "asset";
	size_bytes?: number;
	mime?: string;
	artifact_id?: string;
	content_refs?: string[];
	error_code?: string;
	error_message?: string;
	error_message_omitted?: boolean;
	error_message_omitted_chars?: number;
	retryable?: boolean;
};

export type McpToolDetailView = {
	images?: McpToolImageDTO[];
	server_id?: string;
	tool_name?: string;
	result_summary?: string;
	structured_kind?: string;
	structured_keys?: string[];
	content_ref_fields?: McpToolContentRefFieldDTO[];
	content_refs?: string[];
	error_code?: string;
	error_message?: string;
	error_message_omitted?: boolean;
	error_message_omitted_chars?: number;
};

export type McpToolImageDTO = {
	artifact_id: string;
	content_url: string;
	mime: "image/png" | "image/jpeg" | "image/webp";
	size_bytes: number;
	width: number;
	height: number;
	content_ordinal: number;
};

export type McpToolContentRefFieldDTO = {
	field_name: string;
	content_ref: string;
	role: string;
};

export type ModelDebugErrorSummaryDTO = {
	code?: string;
	message?: string;
	message_omitted?: boolean;
	message_omitted_chars?: number;
	retryable?: boolean;
	provider_id?: string;
	model_id?: string;
	provider_error_code?: string;
	provider_status?: number;
	retry_after_ms?: number;
	recovery_hint?: string;
	recovery_hint_omitted?: boolean;
	recovery_hint_omitted_chars?: number;
	retry_backoff?: ModelDebugRetryBackoffDTO;
};

export type ModelDebugRetryBackoffDTO = {
	retryable: boolean;
	should_retry: boolean;
	attempt: number;
	max_attempts: number | null;
	reason:
		| "not_retryable"
		| "attempts_exhausted"
		| "retry_after"
		| "exponential_backoff";
	delay_ms?: number;
	delay_source?: "retry_after" | "exponential_backoff";
};

export type ModelDebugOutputContractValidationDTO = {
	source: "structured_result_hint";
	validator: "json_schema_lite";
	status: "valid" | "invalid";
	error_code?:
		| "empty_response"
		| "invalid_json"
		| "non_json_value"
		| "schema_validation_failed";
	message?: string;
	message_omitted?: boolean;
	message_omitted_chars?: number;
};

export type ModelDebugUsageSummaryDTO = {
	input_tokens?: number;
	output_tokens?: number;
	reasoning_tokens?: number;
	cached_input_tokens?: number;
	total_tokens?: number;
	latency_ms?: number;
	estimated_cost?: {
		amount: number;
		currency: string;
	};
	has_provider_usage?: boolean;
	provider_usage?: ModelDebugJsonSummaryDTO;
};

export type ModelDebugJsonSummaryDTO = {
	value_kind: "object" | "array" | "string" | "number" | "boolean" | "null";
	key_count?: number;
	keys?: string[];
	keys_truncated?: boolean;
	key_limit?: number;
	item_count?: number;
	has_string_values: boolean;
	has_number_values: boolean;
	has_boolean_values: boolean;
	has_null_values: boolean;
	has_array_values: boolean;
	has_object_values: boolean;
};

export type ModelDebugOperationDetailView = {
	kind: "model_debug";
	model_call_id: string;
	provider_id: string;
	model_id: string;
	operation_status: string;
	outcome?: string;
	call_ordinal: number;
	response_first_item_id?: string;
	response_last_item_id?: string;
	response_first_item_ordinal?: number;
	response_last_item_ordinal?: number;
	response_item_count: number;
	output_contract_validation?: ModelDebugOutputContractValidationDTO;
	usage?: ModelDebugUsageSummaryDTO;
	stop_reason?: string;
	stop_reason_omitted?: boolean;
	stop_reason_omitted_chars?: number;
	cancellation?: OperationCancellationDetailDTO;
	error?: ModelDebugErrorSummaryDTO;
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_snapshot_id?: string;
	graph_node_id?: string;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type TypeScriptOperationDetailView = {
	kind: "typescript";
	typescript_execution_id: string;
	operation_status: string;
	outcome?: string;
	input_value: JsonValue;
	input_value_omitted?: boolean;
	input_value_omitted_chars?: number;
	input_value_omitted_records?: number;
	has_result: boolean;
	result?: TypeScriptExecutionResultSummaryDTO;
	result_value?: JsonValue;
	result_value_omitted?: boolean;
	result_value_omitted_chars?: number;
	result_value_omitted_records?: number;
	has_diagnostics: boolean;
	diagnostics?: TypeScriptExecutionDiagnosticsSummaryDTO;
	diagnostics_value?: JsonValue;
	diagnostics_value_omitted?: boolean;
	diagnostics_value_omitted_chars?: number;
	diagnostics_value_omitted_records?: number;
	source_preview?: string;
	source_truncated?: boolean;
	entrypoint?: string;
	reads_variables?: string[];
	writes_variables?: string[];
	flow_run_id: string;
	node_run_id: string;
	graph_snapshot_id: string;
	graph_node_id: string;
	attempt: number;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type TypeScriptExecutionJsonValueKind =
	| "object"
	| "array"
	| "string"
	| "number"
	| "boolean"
	| "null";

export type TypeScriptExecutionJsonSummaryDTO = {
	value_kind: TypeScriptExecutionJsonValueKind;
	key_count?: number;
	item_count?: number;
	has_string_values: boolean;
	has_number_values: boolean;
	has_boolean_values: boolean;
	has_null_values: boolean;
	has_array_values: boolean;
	has_object_values: boolean;
};

export type TypeScriptExecutionResultSummaryDTO =
	TypeScriptExecutionJsonSummaryDTO & {
		has_value_field?: boolean;
		has_writes_field?: boolean;
		write_count?: number;
	};

export type TypeScriptExecutionDiagnosticSeverityCountsDTO = {
	error: number;
	warning: number;
	info: number;
	unknown: number;
};

export type TypeScriptExecutionDiagnosticsSummaryDTO = {
	count: number;
	codes: string[];
	codes_truncated: boolean;
	code_limit: number;
	severity_counts: TypeScriptExecutionDiagnosticSeverityCountsDTO;
	has_messages: boolean;
	has_paths: boolean;
	has_structured: boolean;
};

export type InputOperationDetailView = {
	kind: "input";
	/** The historical Operation exists, but its InputRequest has not been created. */
	request_state: "not_created";
	status: "starting" | "running";
	question?: never;
	answer_present?: never;
} | {
	kind: "input";
	request_state?: never;
	input_request_id: string;
	source_kind: "model_tool_call" | "input_node";
	status: "pending" | "answered" | "cancelled";
	question: string;
	question_omitted?: boolean;
	question_omitted_chars?: number;
	answer_label?: string;
	answer_label_omitted?: boolean;
	answer_label_omitted_chars?: number;
	arguments_value: JsonValue;
	arguments_value_omitted?: boolean;
	arguments_value_omitted_chars?: number;
	arguments_value_omitted_records?: number;
	answer_present: boolean;
	answer_value?: JsonValue;
	answer_value_omitted?: boolean;
	answer_value_omitted_chars?: number;
	answer_value_omitted_records?: number;
	answer_value_max_chars: number;
	answer_command_id?: string;
	answer_result_kind?: "conversation_item" | "direct_result";
	answer_result_item_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_node_id?: string;
	created_at: string;
	answered_at?: string;
	cancelled_at?: string;
};

export type AgentOperationJsonSummaryDTO = {
	json_kind: "object" | "array" | "string" | "number" | "boolean" | "null";
	key_count?: number;
	keys?: string[];
	keys_truncated?: boolean;
	key_limit?: number;
	has_nested_values: boolean;
	has_string_values: boolean;
	has_number_values: boolean;
	has_boolean_values: boolean;
};

export type AgentOperationDetailView = ToolInvocationEvidenceFieldsDTO & {
	/** Exact spawn capabilities, available only on a live detail read. */
	background?: SessionBackgroundAgentDTO;
	mode?: string;
	kind: "agent";
	tool_invocation_id: string;
	tool_id: string;
	tool_kind?: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	has_prompt: boolean;
	prompt_chars?: number;
	prompt_preview?: TextPreviewDTO;
	requested_kind?: string;
	target_context?: AgentOperationJsonSummaryDTO;
	requested_ability_policy?: AgentOperationJsonSummaryDTO;
	result_ok?: boolean;
	result_summary?: string;
	spawn_state: "not_created" | "created";
	parent_actor_id?: string;
	parent_conversation_id?: string;
	parent_turn_id?: string;
	child_actor_id?: string;
	child_actor_kind?: string;
	/** Set when the child Actor runs as a Teammate; the UI then names the Teammate and opens its page. */
	child_teammate_id?: string;
	child_conversation_id?: string;
	child_turn_id?: string;
	child_model_selection?: ModelSelectionDTO;
	child_turn_status?: string;
	child_turn_ordinal?: number;
	child_created_at?: string;
	child_started_at?: string;
	child_terminal_at?: string;
	input_ref?: string;
	result_ref?: string;
	error?: ToolInvocationErrorSummaryDTO;
};

export type OperationPathSummaryDTO = {
	value_kind: "relative" | "absolute";
	is_absolute: boolean;
	inside_project?: boolean;
	relative_path?: string;
	display_name?: string;
};

export type SearchOperationDetailView = ToolInvocationEvidenceFieldsDTO & {
	empty_result?: true;
	kind: "search";
	tool_invocation_id: string;
	tool_id: string;
	tool_kind?: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	search_kind: "grep" | "glob" | "search";
	query?: string;
	pattern?: string;
	cwd_summary?: OperationPathSummaryDTO;
	include?: ToolInvocationJsonSummaryDTO;
	exclude?: ToolInvocationJsonSummaryDTO;
	include_patterns?: string[];
	exclude_patterns?: string[];
	case_sensitive?: boolean;
	regex?: boolean;
	literal?: boolean;
	ignore_mode?: string;
	hidden?: boolean;
	no_ignore?: boolean;
	duration_ms?: number;
	match_count?: number;
	file_count?: number;
	preview_matches?: ToolInvocationJsonSummaryDTO;
	preview_paths?: string[];
	records?: SearchOperationRecordDTO[];
	records_truncated?: boolean;
	records_omitted?: number;
	detail_omitted_chars?: number;
	truncated?: boolean;
	matches_ref?: string;
	input_ref?: string;
	result_ref?: string;
	error?: ToolInvocationErrorSummaryDTO;
};

export type SearchOperationRecordDTO = {
	ordinal: number;
	path: string;
	line?: number;
	column?: number;
	column_unit?: "utf8_byte";
	text?: string;
	text_truncated?: boolean;
	text_omitted_chars?: number;
	match_spans?: SearchOperationMatchSpanDTO[];
};

export type SearchOperationMatchSpanDTO = {
	start: number;
	end: number;
	text: string;
};

export type FileReadOperationDetailView = ToolInvocationEvidenceFieldsDTO & {
	kind: "file_read";
	/** Optional, explicitly requested read of the current workspace file. */
	current_file?: { status: "unchanged" | "changed" | "unavailable"; text?: string; next_offset?: number; reason?: string };
	tool_invocation_id: string;
	tool_id: string;
	tool_kind?: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	target_path?: OperationPathSummaryDTO;
	cwd_summary?: OperationPathSummaryDTO;
	exists?: boolean;
	encoding?: string;
	size_bytes?: number;
	line_count?: number;
	/** The lines and bytes the tool actually returned (start_line is 1-based). */
	range?: FileReadRangeDTO;
	/**
	 * What the read ran under: the model's explicit arguments plus the Tool's default
	 * limits for the ones it left out (listed in `defaults_applied`). A call with only
	 * `path` is still a bounded read, never a "whole file" request.
	 */
	request?: { start_line?: number; max_lines?: number; max_bytes?: number; start_byte?: number; defaults_applied?: Array<"start_line" | "max_lines" | "max_bytes"> };
	preview?: string;
	preview_omitted?: boolean;
	preview_omitted_chars?: number;
	/** The read covered only part of the file (a range), not that the preview was cut. */
	truncated?: boolean;
	sha256?: string;
	content_ref?: string;
	input_ref?: string;
	result_ref?: string;
	error?: ToolInvocationErrorSummaryDTO;
};

export type FileReadRangeDTO = { start_line?: number; line_count?: number; start_byte?: number; end_byte?: number };

export type FileChangeOperationDetailView = ToolInvocationEvidenceFieldsDTO & {
	kind: "file_change";
	tool_invocation_id: string;
	tool_id: string;
	tool_kind?: string;
	invocation_surface?: string;
	operation_status: string;
	outcome?: string;
	change_kind: "write" | "update" | "file";
	target_path?: OperationPathSummaryDTO;
	created?: boolean;
	bytes_written?: number;
	replacements?: number;
	changed_ranges?: ToolInvocationJsonSummaryDTO;
	before_hash?: string;
	after_hash?: string;
	diff_ref?: string;
	diff_preview?: TextPreviewDTO;
	input_ref?: string;
	result_ref?: string;
	error?: ToolInvocationErrorSummaryDTO;
};

export type GenericOperationDetailView = {
	kind: "generic";
	operation_kind: string;
	operation_status: string;
	outcome?: string;
	reason_code?: string;
	message?: string;
};

export type OperationDetailView =
	| ShellOperationDetailView
	| ToolOperationDetailView
	| ModelDebugOperationDetailView
	| TypeScriptOperationDetailView
	| InputOperationDetailView
	| AgentOperationDetailView
	| SearchOperationDetailView
	| FileReadOperationDetailView
	| FileChangeOperationDetailView
	| GenericOperationDetailView;

/** Who started an Operation, for a person; the target opens that place and is never shown. */
export type OperationLaunchedByDTO = {
	label: string;
	target:
		| { kind: "captain" }
		| { kind: "teammate"; teammate_id: string; name: string }
		| {
				kind: "agent";
				conversation_id: string;
				turn_id: string;
				title: string;
				nimbling?: true;
				parent_conversation_id?: string;
				parent_turn_id?: string;
		  }
		| { kind: "flow_run"; flow_run_id: string; node_run_id?: string };
};

/** One Tool call argument the detail body does not already show, with its JSON type kept. */
export type OperationParameterDTO = {
	name: string;
	value: JsonValue;
	omitted?: true;
	/** The real object the argument names (a spawn target), for the page to open. */
	link?: Exclude<OperationLaunchedByDTO["target"], { kind: "captain" | "flow_run" }>;
};

export type OperationDetailDTO = {
	status: "ok";
	session_id: string;
	view_boundary: FactViewBoundary;
	operation: OperationDTO;
	title: string;
	summary: string;
	launched_by?: OperationLaunchedByDTO;
	parameters?: OperationParameterDTO[];
	detail_kind: OperationDetailView["kind"];
	view: OperationDetailView;
	evidence_refs: ContentRefDTO[];
	content_refs: string[];
	related_refs: TimelineRuntimeRefDTO[];
	graph_context?: {
		graph_snapshot_id: string;
		flow_run_id?: string;
		graph_node_id?: string;
	};
	actions: PageActionDTO[];
};

export type OperationDetailReadDTO =
	| OperationDetailDTO
	| {
			status: "not_found";
			session_id: string;
			operation_id: string;
	  }
	| {
			status: "invalid_request";
			session_id: string;
			operation_id: string;
			error: {
				code: "operation_identity_invalid";
				message: string;
			};
	  }
	| {
			status: "stored_fact_error";
			session_id: string;
			operation_id: string;
			error: {
				code: "operation_stored_fact_invalid";
				message: string;
			};
	  };

export type OperationDetailRouteParams = {
	currentFileOffset?: number;
	sessionId: string;
	operationId: string;
	snapshotEventSeq?: number;
};

export type OperationDetailRouteResponse = ReadRouteResponse<
	OperationDetailReadDTO,
	200 | 400 | 404 | 500
>;

export type ShellLiveOutputSnapshotRouteParams = {
	sessionId: string;
	operationId: string;
};

export type ShellLiveOutputSnapshotRouteResponse = ReadRouteResponse<
	ShellLiveOutputSnapshotReadDTO,
	200 | 404 | 503
>;

export type ShellProcessStopCommandInput = {
	operationId: string;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
	signal?: string;
	/**
	 * Set when a named Agent outside any graph stopped the process with tool:shell.stop: the stop is then recorded as
	 * that Agent's, not the user's. Absent for the page's Stop.
	 */
	stoppedBy?: { kind: "captain" } | { kind: "teammate"; teammateId: string };
};

export type ShellProcessConfirmEndedCommandInput = {
	operationId: string;
	clientCommandId: string;
	requestedBy: ShellProcessStopCommandInput["requestedBy"];
	/** Test seam for the fact's timestamp; the route uses the real clock. */
	at?: string;
};

export type ShellProcessStopRouteParams = {
	sessionId: string;
	operationId: string;
};

export type ShellProcessStopRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			operation_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			operation_id: string;
	  };

export type ShellProcessStopRouteResponse = CommandRouteResponse<
	ShellProcessStopRouteReadDTO,
	200 | 400 | 404
>;

export type AgentSpawnStopRouteParams = {
	sessionId: string;
	agentSpawnId: string;
};

export type AgentSpawnStopRouteReadDTO =
	| CommandResultDTO
	| {
			status: "invalid_request";
			session_id: string;
			agent_spawn_id: string;
			code: string;
			message: string;
	  }
	| {
			status: "not_found";
			session_id: string;
			agent_spawn_id: string;
	  };

export type AgentSpawnStopRouteResponse = CommandRouteResponse<
	AgentSpawnStopRouteReadDTO,
	200 | 400 | 404
>;

export type SessionShellProcessCleanupDTO =
	| {
			status: "completed";
			session_id: string;
			reason: "session_close" | "natural_exit" | "lost_reconciliation";
			observed_process_refs: string[];
			skipped_process_refs: string[];
			checked_process_refs?: string[];
			missing_process_refs?: string[];
			latest_event_seq?: number;
			read_model_hints: ServerPushReadModelHint[];
	  }
	| {
			status: "unavailable";
			session_id: string;
			reason: "session_close" | "natural_exit" | "lost_reconciliation";
			error: ErrorSummary;
	  };
