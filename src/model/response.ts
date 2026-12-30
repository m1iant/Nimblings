import type { HostedSearchActivity, JsonValue, ModelRequestProgress } from "../core";

export type ModelToolCall = {
	tool_call_id: string;
	tool_id: string;
	arguments_json: JsonValue;
	provider_metadata?: Record<string, JsonValue>;
};

export type ModelUrlCitation = {
	type: "url_citation";
	url: string;
	title?: string;
	start_index?: number;
	end_index?: number;
};

export type ModelHostedToolCall = {
	provider_tool_call_id: string;
	tool_id: string;
	status?: string;
	action?: JsonValue;
	omitted?: HostedSearchActivity["omitted"];
};

export type ModelUsage = {
	input_tokens?: number;
	/** Application estimate of the dispatched request, kept beside the real count for calibration. */
	estimated_input_tokens?: number;
	/** Application estimate of the project-instruction items in that request; the next call measures their growth against it. */
	estimated_project_context_tokens?: number;
	output_tokens?: number;
	reasoning_tokens?: number;
	cached_input_tokens?: number;
	total_tokens?: number;
	provider_usage?: Record<string, JsonValue>;
	latency_ms?: number;
	estimated_cost?: {
		amount: number;
		currency: string;
	};
};

export type ModelStopReason =
	| "stop"
	| "length"
	| "tool_calls"
	| "content_filter"
	| "cancelled"
	| "interrupted"
	| "error"
	| "unknown";

export type ModelErrorCode =
	| "provider_auth_failed"
	| "provider_rate_limited"
	| "provider_timeout"
	| "provider_unavailable"
	| "provider_bad_request"
	| "provider_content_filter"
	| "provider_context_length"
	| "provider_stream_protocol_error"
	| "adapter_configuration_error"
	| "adapter_mapping_error"
	| "recording_missing_for_request"
	| "recording_ambiguous_match"
	| "recording_already_consumed"
	| "recording_extra_request"
	| "fatal_adapter_error"
	| "cancelled"
	| "interrupted"
	| "unknown";

export type ModelError = {
	code: ModelErrorCode;
	message: string;
	retryable: boolean;
	provider_id?: string;
	model_id?: string;
	provider_error_code?: string;
	provider_status?: number;
	retry_after_ms?: number;
	recovery_hint?: string;
	raw_error_ref?: string;
};

export type AssistantOutputPart =
	| { kind: "assistant_text"; text: string; message_phase?: "commentary" | "final_answer"; citations?: ModelUrlCitation[]; refusal?: boolean }
	/** One provider reasoning item: readable summary sections plus the opaque encrypted content to replay. */
	| { kind: "reasoning"; text?: string; encrypted_ref?: string; item_id?: string; summary?: string[]; encrypted_content?: string }
	| { kind: "reasoning_summary"; text: string }
	| { kind: "tool_call"; tool_call: ModelToolCall };

export type ModelOutputContractValidation = {
	source: "structured_result_hint";
	validator: "json_schema_lite";
	status: "valid" | "invalid";
	error_code?:
		| "empty_response"
		| "invalid_json"
		| "non_json_value"
		| "schema_validation_failed";
	message?: string;
};

export type ModelResponse = {
	status: "completed" | "failed" | "cancelled" | "interrupted";
	assistant_text?: string;
	output_parts?: AssistantOutputPart[];
	tool_calls?: ModelToolCall[];
	hosted_tool_calls?: ModelHostedToolCall[];
	citations?: ModelUrlCitation[];
	stop_reason?: ModelStopReason;
	usage?: ModelUsage;
	provider_metadata?: Record<string, JsonValue>;
	output_contract_validation?: ModelOutputContractValidation;
	error?: ModelError;
};

/** Phased messages own final text; whitespace is used only to decide whether it is empty. */
export function modelFinalText(response: ModelResponse): string | undefined {
	const messages = response.output_parts?.filter(
		(part): part is Extract<AssistantOutputPart, { kind: "assistant_text" }> => part.kind === "assistant_text",
	);
	const text = messages?.some(part => part.message_phase !== undefined)
		? messages.filter(part => part.message_phase !== "commentary").map(part => part.text).join("")
		: response.assistant_text ?? messages?.map(part => part.text).join("");
	return text?.trim() ? text : undefined;
}

export type ModelStreamEvent =
	| { kind: "request_progress"; progress: ModelRequestProgress }
	| { kind: "hosted_tool_call"; tool_call: HostedSearchActivity }
	| { kind: "text_delta"; text: string; index?: number; message_id?: string; message_phase?: "commentary" | "final_answer" }
	| { kind: "message_completed"; message_id: string; output_index?: number; message_phase?: "commentary" | "final_answer"; text: string; citations?: ModelUrlCitation[]; refusal?: boolean }
	| { kind: "reasoning_delta"; text: string; encrypted_ref?: string }
	| { kind: "reasoning_summary_delta"; text: string; item_id?: string; summary_index?: number }
	/** A provider reasoning item finished: its summary sections and encrypted content are final. */
	| { kind: "reasoning_item_completed"; item_id: string; output_index?: number; summary: string[]; encrypted_content?: string }
	| {
			kind: "tool_call_started";
			tool_call_id: string;
			tool_id: string;
	  }
	| { kind: "tool_call_delta"; tool_call_id: string; delta: JsonValue }
	| { kind: "tool_call_completed"; tool_call: ModelToolCall; output_index?: number }
	| { kind: "usage"; usage: ModelUsage }
	| { kind: "completed"; response: ModelResponse }
	| { kind: "failed"; error: ModelError };
