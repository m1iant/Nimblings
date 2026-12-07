import type { ModelRequest } from "../../modelContext";
import type { ModelResponse, ModelStreamEvent } from "../response";

export type ModelRecording = {
	recording_schema_version: 1;
	recording_id: string;
	/** Required by the formal replay audit profile. */
	scenario_id?: string;
	/** Required by the formal replay audit profile. */
	turn_id?: string;
	/** Zero-based model-call ordinal within this recording's Turn. */
	call_index?: number;
	request_match: {
		request_hash?: string;
		provider_id?: string;
		model_id?: string;
		request_match_key?: string;
	};
	normalized_request?: ModelRequest;
	stream_events: ModelStreamEvent[];
	final_response: ModelResponse;
	/** Required by the formal replay audit profile. */
	captured_at?: string;
	/** Required by the formal replay audit profile. */
	capture_tool_version?: string;
	/** Required by the formal replay audit profile. */
	redaction_report?: ModelRecordingRedactionReport;
	/** Deterministic evidence for field-aware request normalization. */
	normalization_report?: ModelRecordingNormalizationReport;
	/** Request-bound capture provenance and terminal outcome. */
	capture_audit?: ModelRecordingCaptureAudit;
	/** SHA-256 of the normalized normalized response stream and final response. */
	response_sha256?: string;
	/** Unsigned consistency linkage over the complete formal recording except this field; not an authenticity proof. */
	recording_integrity_sha256?: string;
	debug_refs?: {
		provider_request_ref?: string;
		provider_response_ref?: string;
		raw_error_ref?: string;
	};
};

export type ModelRecordingRedactionReport = {
	schema_version: 1;
	applied: boolean;
	/** Normalized RFC 6901 JSON Pointers removed from the persisted recording. */
	removed_fields: string[];
	/** Unsigned sanitizer-shape/container claims; they do not authenticate the original removed location. */
	removal_witnesses: ModelRecordingRedactionWitness[];
	inspected_field_count: number;
	transformation_counts: {
		hidden_reasoning_removed: number;
		raw_provider_references_removed: number;
	};
	raw_provider_debug_payloads_persisted: false;
	hidden_reasoning_persisted: false;
	sensitive_material_detected: false;
};

export type ModelRecordingRedactionWitness = {
	path: string;
	category: "hidden_reasoning" | "raw_provider_reference";
	source_parent_path: string;
	retained_parent_path: string;
	retained_parent_state: "present" | "removed_empty";
	parent_kind: "array" | "object";
	source_container_size: number;
};

export type ModelRecordingNormalizationRule = {
	rule_id: string;
	pointers: string[];
	replacement_count: number;
};

export type ModelRecordingNormalizationReport = {
	schema_version: 1;
	source_sha256: string;
	normalized_sha256: string;
	replacement_count: number;
	rules: ModelRecordingNormalizationRule[];
};

export type ModelRecordingCaptureOutcome =
	| "completed"
	| "yielded_failure"
	| "thrown_partial"
	| "cancelled"
	| "interrupted"
	| "early_close";

export type ModelRecordingCaptureAudit = {
	schema_version: 1;
	request_match_key_source: "actual_request";
	request_match_key: string;
	provider_id: string;
	model_id: string;
	request_hash: string;
	turn_id: string;
	call_index: number;
	stream_event_count: number;
	outcome: ModelRecordingCaptureOutcome;
	failure_code?: string;
};
