import { createHash } from "node:crypto";

import { sortedJson } from "../../core";
import {
	type InternalRecordingNormalizationAuthority,
	type InternalRecordingNormalizationSpan,
	getModelInputRecordingNormalizationAuthority,
	type ModelInputItem,
	validateInternalRecordingNormalizationSpans,
} from "../../modelContext";
import type {
	AdapterStreamInput,
	ModelCapabilities,
	ModelProviderAdapter,
} from "../providers/adapter";
import type {
	ModelProviderRef,
} from "../../modelContext";
import type {
	ModelRecording,
	ModelRecordingNormalizationReport,
	ModelRecordingNormalizationRule,
} from "./recordingFormat";
import type {
	ModelStreamEvent,
} from "../response";

export class RecordedProviderAdapter implements ModelProviderAdapter {
	readonly id: string;
	private readonly imageInput: boolean;
	private readonly recordings: ModelRecording[];
	private readonly strictConsumption: boolean;
	private readonly states: RecordingConsumptionState[];
	private readonly requestFailures: RecordedProviderConsumptionEntry[] = [];
	private readonly hardFailures: RecordedProviderHardFailure[] = [];

	constructor(input: {
		id?: string;
		recordings: readonly ModelRecording[];
		strictConsumption?: boolean;
		imageInput?: boolean;
	}) {
		this.imageInput = input.imageInput === true;
		this.id = input.id ?? "recorded";
		this.recordings = [...input.recordings];
		this.strictConsumption = input.strictConsumption ?? false;
		this.states = this.recordings.map((recording) => ({
			recording,
			consumedCount: 0,
			result: "unused",
		}));
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {
			image_input: this.imageInput,
		};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (this.strictConsumption) {
			yield* this.streamStrict(input);
			return;
		}
		const recording = this.recordings.find((candidate) =>
			matchesNonStrictRecording(candidate, input),
		);
		if (!recording) {
			yield {
				kind: "failed",
				error: {
					code: "adapter_configuration_error",
					message: "No recorded model fixture matched the ModelRequest.",
					retryable: false,
					provider_id: input.request.model.provider_id,
					model_id: input.request.model.model_id,
				},
			};
			return;
		}

		for (const event of recording.stream_events) {
			yield event;
		}
	}

	getConsumptionReport(): RecordedProviderConsumptionEntry[] {
		return [
			...this.states.map((state) => ({
				request_hash: state.recording.request_match.request_hash,
				request_match_key: state.recording.request_match.request_match_key,
				recording_id: state.recording.recording_id,
				consumed_count: state.consumedCount,
				result: state.result,
			})),
			...this.requestFailures,
		];
	}

	assertAllRecordingsConsumed(): void {
		const hardFailure = this.hardFailures[0];
		if (hardFailure) {
			throw new RecordedProviderConsumptionError(
				hardFailure.code,
				hardFailure.message,
			);
		}
		const unused = this.states.filter((state) => state.consumedCount === 0);
		if (unused.length > 0) {
			throw new RecordedProviderConsumptionError(
				"recording_unused",
				`recording_unused: ${unused
					.map((state) => state.recording.recording_id)
					.join(", ")}`,
			);
		}
		const repeated = this.states.filter((state) => state.consumedCount !== 1);
		if (repeated.length > 0) {
			throw new RecordedProviderConsumptionError(
				"recording_consumption_count_invalid",
				`recording_consumption_count_invalid: ${repeated
					.map(
						(state) => `${state.recording.recording_id}=${state.consumedCount}`,
					)
					.join(", ")}`,
			);
		}
	}

	private async *streamStrict(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		const requestHash = hashModelRequest(input.request);
		const matchingStates = this.states.filter((state) =>
			matchesStrictRecording(state.recording, input, requestHash),
		);
		const unconsumed = matchingStates.filter(
			(state) => state.consumedCount === 0,
		);
		if (unconsumed.length > 1) {
			for (const state of unconsumed) state.result = "ambiguous";
			yield this.recordFailure(input, {
				code: "recording_ambiguous_match",
				message: `recording_ambiguous_match: ${unconsumed
					.map((state) => state.recording.recording_id)
					.join(", ")}`,
				requestHash,
				result: "ambiguous",
			});
			return;
		}
		const state = unconsumed[0];
		if (state) {
			state.consumedCount += 1;
			state.result = "consumed";
			for (const event of state.recording.stream_events) yield event;
			return;
		}
		if (matchingStates.length > 0) {
			yield this.recordFailure(input, {
				code: "recording_already_consumed",
				message: `recording_already_consumed: ${matchingStates
					.map((candidate) => candidate.recording.recording_id)
					.join(", ")}`,
				requestHash,
				result: "already_consumed",
				recordingId: matchingStates[0]?.recording.recording_id,
			});
			return;
		}
		const allConsumed = this.states.every(
			(candidate) => candidate.consumedCount > 0,
		);
		const code = allConsumed
			? "recording_extra_request"
			: "recording_missing_for_request";
		yield this.recordFailure(input, {
			code,
			message: `${code}: no unique recording matched ${requestHash}; remaining=${this.states
				.filter((candidate) => candidate.consumedCount === 0)
				.map(
					(candidate) =>
						`${candidate.recording.recording_id}:${candidate.recording.request_match.request_hash ?? "no-hash"}`,
				)
				.join(",")}`,
			requestHash,
			result: allConsumed ? "extra_request" : "missing",
		});
	}

	private recordFailure(
		input: AdapterStreamInput,
		failure: {
			code: RecordedProviderModelFailureCode;
			message: string;
			requestHash: string;
			result: RecordedProviderConsumptionResult;
			recordingId?: string;
		},
	): Extract<ModelStreamEvent, { kind: "failed" }> {
		this.hardFailures.push({ code: failure.code, message: failure.message });
		this.requestFailures.push({
			request_hash: failure.requestHash,
			request_match_key: input.request.recording?.request_match_key,
			recording_id: failure.recordingId,
			consumed_count: 0,
			result: failure.result,
		});
		return {
			kind: "failed",
			error: {
				code: failure.code,
				message: failure.message,
				retryable: false,
				provider_id: input.request.model.provider_id,
				model_id: input.request.model.model_id,
			},
		};
	}
}

export function hashModelRequest(request: unknown): string {
	return createHash("sha256")
		.update(sortedJson(recordingRequestValue(request)))
		.digest("hex");
}

export function recordingRequestValue(value: unknown): unknown {
	return normalizeModelRequestForRecording(value).value;
}

export type ModelRequestNormalizationRule = ModelRecordingNormalizationRule;

const MODEL_REQUEST_NORMALIZATION_RULE_IDS = [
	"context_provenance_id",
	"image_input_reference",
	"rendered_effective_policy_id",
	"rendered_runtime_reference",
	"captain_project_path",
	"captain_session_id",
	"runtime_provenance_id",
	"tool_followup_reference",
] as const;

export type ModelRequestNormalizationRuleId =
	(typeof MODEL_REQUEST_NORMALIZATION_RULE_IDS)[number];

const RUNTIME_PROVENANCE_NORMALIZATION_KEYS = [
	"session_id",
	"conversation_id",
	"turn_id",
	"flow_run_id",
	"node_run_id",
	"graph_version_id",
	"graph_node_id",
	"actor_id",
] as const;

const CONTEXT_PROVENANCE_NORMALIZATION_KEYS = ["ref", "policy_id"] as const;

export type ModelRequestNormalizationResult = {
	value: unknown;
	report: ModelRecordingNormalizationReport;
};

export function normalizeModelRequestForRecording(
	value: unknown,
): ModelRequestNormalizationResult {
	const textAuthorities = new Map<
		number,
		InternalRecordingNormalizationAuthority
	>();
	if (isRecord(value) && Array.isArray(value.input)) {
		for (const [index, candidate] of value.input.entries()) {
			if (!isRecord(candidate)) continue;
			validateCallerNormalization(candidate);
			const authority = getModelInputRecordingNormalizationAuthority(
				candidate as ModelInputItem,
			);
			if (authority) textAuthorities.set(index, authority);
		}
	}
	const source = jsonClone(value);
	const normalized = jsonClone(value);
	stripNormalizationFields(source);
	stripNormalizationFields(normalized);
	const changes = new Map<ModelRequestNormalizationRuleId, Set<string>>();
	const recordChange = (
		ruleId: ModelRequestNormalizationRuleId,
		pointer: string,
	): void => {
		if (
			!isModelRequestNormalizationEvidenceAllowed(ruleId, pointer, normalized)
		) {
			throw new Error(
				`Model request normalizer produced disallowed evidence ${ruleId}:${pointer}.`,
			);
		}
		const pointers = changes.get(ruleId) ?? new Set<string>();
		pointers.add(pointer);
		changes.set(ruleId, pointers);
	};
	if (isRecord(normalized)) {
		normalizeRecordStringValues(
			normalized.provenance,
			"$.provenance",
			"runtime_provenance_id",
			RUNTIME_PROVENANCE_NORMALIZATION_KEYS,
			recordChange,
		);
		if (Array.isArray(normalized.input)) {
			for (const [index, candidate] of normalized.input.entries()) {
				if (!isRecord(candidate)) continue;
				const pointer = `$.input[${index}]`;
				normalizeRecordStringValues(
					candidate.provenance,
					`${pointer}.provenance`,
					"context_provenance_id",
					CONTEXT_PROVENANCE_NORMALIZATION_KEYS,
					recordChange,
				);
				if (typeof candidate.text === "string") {
					const normalizedText = normalizeFrameworkContextText(
						candidate,
						textAuthorities.get(index),
					);
					if (normalizedText.text !== candidate.text) {
						candidate.text = normalizedText.text;
						for (const ruleId of normalizedText.ruleIds) {
							recordChange(ruleId, `${pointer}.text`);
						}
					}
				}
				if (Array.isArray(candidate.content)) {
					for (const [partIndex, part] of candidate.content.entries()) {
						if (!isRecord(part) || (part.type !== "image" && part.type !== "file")) continue;
						for (const key of ["artifact_id", "source_item_id"] as const) {
							if (typeof part[key] !== "string") continue;
							const normalizedId = part[key].replace(
								/^(artifact|item|conversation_item)_[0-9a-f]{32}$/,
								"$1_<generated>",
							);
							if (normalizedId === part[key]) continue;
							part[key] = normalizedId;
							recordChange(
								"image_input_reference",
								`${pointer}.content[${partIndex}].${key}`,
							);
						}
					}
				}
				normalizeToolFollowupReferences(
					candidate.tool_result,
					`${pointer}.tool_result`,
					recordChange,
				);
			}
		}
	}
	const rules = [...changes]
		.map(([ruleId, pointers]) => ({
			rule_id: ruleId,
			pointers: [...pointers].sort(),
			replacement_count: pointers.size,
		}))
		.sort((left, right) => left.rule_id.localeCompare(right.rule_id));
	return {
		value: normalized,
		report: {
			schema_version: 1,
			source_sha256: sha256Normalized(source),
			normalized_sha256: sha256Normalized(normalized),
			replacement_count: rules.reduce(
				(total, rule) => total + rule.replacement_count,
				0,
			),
			rules,
		},
	};
}

export function isModelRequestNormalizationEvidenceAllowed(
	ruleId: string,
	pointer: string,
	normalizedRequest: unknown,
): ruleId is ModelRequestNormalizationRuleId {
	if (
		!isModelRequestNormalizationRuleId(ruleId) ||
		!isRecord(normalizedRequest)
	) {
		return false;
	}
	if (ruleId === "runtime_provenance_id") {
		const match = /^\$\.provenance\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(pointer);
		if (!match || !isRecord(normalizedRequest.provenance)) return false;
		const key = match[1]!;
		return (
			(RUNTIME_PROVENANCE_NORMALIZATION_KEYS as readonly string[]).includes(
				key,
			) && hasGeneratedMarker(normalizedRequest.provenance[key])
		);
	}

	const inputMatch = /^\$\.input\[(0|[1-9][0-9]*)\](.*)$/.exec(pointer);
	if (!inputMatch || !Array.isArray(normalizedRequest.input)) return false;
	const item = normalizedRequest.input[Number(inputMatch[1])];
	if (!isRecord(item)) return false;
	const suffix = inputMatch[2]!;
	if (ruleId === "image_input_reference") {
		const match =
			/^\.content\[(0|[1-9][0-9]*)\]\.(artifact_id|source_item_id)$/.exec(
				suffix,
			);
		if (!match || !Array.isArray(item.content)) return false;
		const part = item.content[Number(match[1])];
		return (
			isRecord(part) &&
			(part.type === "image" || part.type === "file") &&
			typeof part[match[2]!] === "string" &&
			/^(artifact|item|conversation_item)_<generated>$/.test(
				part[match[2]!] as string,
			)
		);
	}
	if (ruleId === "context_provenance_id") {
		const match = /^\.provenance\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(suffix);
		if (!match || !isRecord(item.provenance)) return false;
		const key = match[1]!;
		return (
			(CONTEXT_PROVENANCE_NORMALIZATION_KEYS as readonly string[]).includes(
				key,
			) && hasGeneratedMarker(item.provenance[key])
		);
	}
	if (suffix === ".text") {
		const text = typeof item.text === "string" ? item.text : "";
		if (ruleId === "captain_session_id") {
			return (
				isActualCaptainSessionProjectContext(item) &&
				/^Session: <session>$/m.test(text)
			);
		}
		if (ruleId === "captain_project_path") {
			return (
				isProjectCaptainContext(item) &&
				/^Project root: <workspace>$/m.test(text)
			);
		}
		if (ruleId === "rendered_effective_policy_id") {
			return (
				item.title === "Policy-filtered abilities" &&
				item.layer === "policy_filtered_abilities" &&
				isRecord(item.provenance) &&
				item.provenance.component === "guards" &&
				typeof item.provenance.policy_id === "string" &&
				text.split("\n")[0] ===
					`Effective Ability Policy: ${item.provenance.policy_id}` &&
				hasGeneratedMarker(item.provenance.policy_id)
			);
		}
		if (ruleId === "rendered_runtime_reference") {
			return (
				isRenderedRuntimeReferenceContext(item) && text.includes("<generated>")
			);
		}
		return false;
	}
	if (ruleId !== "tool_followup_reference" || !isRecord(item.tool_result)) {
		return false;
	}
	if (suffix === ".tool_result.toolCallId") {
		return hasGeneratedMarker(item.tool_result.toolCallId);
	}
	const contentRefMatch =
		/^\.tool_result\.contentRefs\[(0|[1-9][0-9]*)\]$/.exec(suffix);
	return Boolean(
		contentRefMatch &&
			Array.isArray(item.tool_result.contentRefs) &&
			hasGeneratedMarker(
				item.tool_result.contentRefs[Number(contentRefMatch[1])],
			),
	);
}

function isModelRequestNormalizationRuleId(
	value: string,
): value is ModelRequestNormalizationRuleId {
	return (MODEL_REQUEST_NORMALIZATION_RULE_IDS as readonly string[]).includes(
		value,
	);
}

function hasGeneratedMarker(value: unknown): boolean {
	return typeof value === "string" && value.includes("<generated>");
}

export type RecordedProviderConsumptionResult =
	| "consumed"
	| "unused"
	| "ambiguous"
	| "already_consumed"
	| "missing"
	| "extra_request";

export type RecordedProviderConsumptionEntry = {
	request_hash?: string;
	request_match_key?: string;
	recording_id?: string;
	consumed_count: number;
	result: RecordedProviderConsumptionResult;
};

export type RecordedProviderConsumptionErrorCode =
	| RecordedProviderModelFailureCode
	| "recording_unused"
	| "recording_consumption_count_invalid";

export class RecordedProviderConsumptionError extends Error {
	readonly code: RecordedProviderConsumptionErrorCode;

	constructor(code: RecordedProviderConsumptionErrorCode, message: string) {
		super(message);
		this.name = "RecordedProviderConsumptionError";
		this.code = code;
	}
}

type RecordedProviderModelFailureCode =
	| "recording_missing_for_request"
	| "recording_ambiguous_match"
	| "recording_already_consumed"
	| "recording_extra_request";

type RecordedProviderHardFailure = {
	code: RecordedProviderModelFailureCode;
	message: string;
};

type RecordingConsumptionState = {
	recording: ModelRecording;
	consumedCount: number;
	result: RecordedProviderConsumptionResult;
};

function matchesNonStrictRecording(
	recording: ModelRecording,
	input: AdapterStreamInput,
): boolean {
	const match = recording.request_match;
	if (
		match.provider_id &&
		match.provider_id !== input.request.model.provider_id
	)
		return false;
	if (match.model_id && match.model_id !== input.request.model.model_id)
		return false;
	if (
		match.request_hash &&
		match.request_hash !== hashModelRequest(input.request)
	)
		return false;
	if (
		match.request_match_key &&
		match.request_match_key !== input.request.recording?.request_match_key
	)
		return false;
	return true;
}

function matchesStrictRecording(
	recording: ModelRecording,
	input: AdapterStreamInput,
	requestHash: string,
): boolean {
	const match = recording.request_match;
	if (
		!match.provider_id ||
		match.provider_id !== input.request.model.provider_id
	)
		return false;
	if (!match.model_id || match.model_id !== input.request.model.model_id)
		return false;
	if (!match.request_hash || match.request_hash !== requestHash) return false;
	const actualRequestMatchKey = input.request.recording?.request_match_key;
	return Boolean(
		match.request_match_key &&
			actualRequestMatchKey &&
			match.request_match_key === actualRequestMatchKey,
	);
}

// newStorageId call sites (storage/utils.ts), Captain's turn_${command_id}, and
// UUID identities in teammate-registry, upload staging and workspace selection.
// Keep earlier storage prefixes for historical recordings. Content-derived Graph
// hashes and arbitrary ID-shaped business text are not runtime UUID identities.
const GENERATED_STORAGE_ID =
	/\b(actor|artifact|teammate|cmd|command|content|conversation|conversation_item|event|evt|flow|flow_run|flow_work_item|graph_preview|graph_version|guard|guard_typescript|input_request|item|message|model|model_call|node|node_run|op|operation|policy|result|runtime|runner_lease|server_push|session|snapshot|tool|tool_invocation|turn|turn_command|typescript|upload|work_item)_([0-9a-f]{32})\b/g;

function normalizeGeneratedIds(value: string): string {
	return normalizeStorageIds(value.replace(
		/\bpolicy_effective_([a-z0-9_]+)_[a-z0-9]{1,6}\b/g,
		(ignoredMatch, owner: string) => {
			// ability-policy/policy.ts wraps an Actor ID as policy_effective_actor_${actorId}.
			// Normalize that exact embedded identity before replacing the policy hash;
			// a word-boundary match cannot see actor_<uuid> after the actor_ wrapper.
			const normalizedOwner = owner.startsWith("actor_")
				? `actor_${normalizeStorageIds(owner.slice("actor_".length))}`
				: owner;
			return `policy_effective_${normalizedOwner}_<generated>`;
		},
	));
}

function normalizeStorageIds(value: string): string {
	return value.replace(GENERATED_STORAGE_ID, (ignoredMatch, prefix: string) =>
		`${prefix}_<generated>`);
}

function normalizeRecordStringValues(
	value: unknown,
	pointer: string,
	ruleId: ModelRequestNormalizationRuleId,
	allowedKeys: readonly string[],
	recordChange: (
		ruleId: ModelRequestNormalizationRuleId,
		pointer: string,
	) => void,
): void {
	if (!isRecord(value)) return;
	for (const [key, candidate] of Object.entries(value)) {
		if (!allowedKeys.includes(key)) continue;
		if (typeof candidate !== "string") continue;
		const normalized = normalizeGeneratedIds(candidate);
		if (normalized === candidate) continue;
		value[key] = normalized;
		recordChange(ruleId, `${pointer}.${key}`);
	}
}

function normalizeFrameworkContextText(
	value: Record<string, unknown>,
	authority: InternalRecordingNormalizationAuthority | undefined,
): {
	text: string;
	ruleIds: ModelRequestNormalizationRuleId[];
} {
	let text = value.text as string;
	const ruleIds = new Set<ModelRequestNormalizationRuleId>();
	const title = typeof value.title === "string" ? value.title : "";
	const layer = typeof value.layer === "string" ? value.layer : "";
	const explicit = normalizeExplicitStructuralText(value, text, authority);
	text = explicit.text;
	for (const ruleId of explicit.ruleIds) ruleIds.add(ruleId);
	if (
		title === "Policy-filtered abilities" &&
		layer === "policy_filtered_abilities" &&
		isRecord(value.provenance) &&
		value.provenance.component === "guards" &&
		typeof value.provenance.policy_id === "string"
	) {
		const lines = text.split("\n");
		if (lines[0]?.startsWith("Effective Ability Policy: ")) {
			const normalized = normalizeGeneratedIds(lines[0]);
			if (
				normalized !== lines[0] &&
				normalized === `Effective Ability Policy: ${value.provenance.policy_id}`
			) {
				lines[0] = normalized;
				text = lines.join("\n");
				ruleIds.add("rendered_effective_policy_id");
			}
		}
	}
	return { text, ruleIds: [...ruleIds] };
}

function normalizeExplicitStructuralText(
	value: Record<string, unknown>,
	text: string,
	authority: InternalRecordingNormalizationAuthority | undefined,
): {
	text: string;
	ruleIds: ModelRequestNormalizationRuleId[];
} {
	if (!authority) return { text, ruleIds: [] };
	const spans = validateStructuralNormalizationAuthority(
		value,
		text,
		authority,
	);

	let normalized = "";
	let cursor = 0;
	const changedRules = new Set<ModelRequestNormalizationRuleId>();
	for (const span of spans) {
		const source = text.slice(span.start, span.end);
		let replacement = source;
		if (span.ruleId === "captain_session_id") replacement = "<session>";
		else if (span.ruleId === "captain_project_path") replacement = "<workspace>";
		else replacement = normalizeGeneratedIds(source);
		normalized += text.slice(cursor, span.start) + replacement;
		cursor = span.end;
		if (replacement !== source) changedRules.add(span.ruleId);
	}
	normalized += text.slice(cursor);
	return { text: normalized, ruleIds: [...changedRules] };
}

function validateCallerNormalization(
	value: Record<string, unknown>,
): void {
	const contract = value.recording_normalization;
	if (contract === undefined) return;
	if (typeof value.text !== "string") {
		throw new Error(
			"Model input structural normalization contract requires text.",
		);
	}
	if (
		!isRecord(contract) ||
		contract.schema_version !== 1 ||
		(contract.source !== "llmContextBuilder" &&
			contract.source !== "captainGraphGenerator") ||
		!Array.isArray(contract.text_spans) ||
		contract.text_spans.length === 0 ||
		Object.keys(contract).some(
			(key) =>
				key !== "schema_version" && key !== "source" && key !== "text_spans",
		)
	) {
		throw new Error("Invalid model input structural normalization contract.");
	}
	const textSpans: InternalRecordingNormalizationSpan[] =
		contract.text_spans.map((candidate) => {
			if (
				!isRecord(candidate) ||
				(candidate.rule_id !== "rendered_runtime_reference" &&
					candidate.rule_id !== "captain_project_path" &&
					candidate.rule_id !== "captain_session_id") ||
				!Number.isSafeInteger(candidate.start) ||
				!Number.isSafeInteger(candidate.end) ||
				Object.keys(candidate).some(
					(key) => key !== "rule_id" && key !== "start" && key !== "end",
				)
			) {
				throw new Error("Invalid model input structural normalization span.");
			}
			return {
				rule_id:
					candidate.rule_id as InternalRecordingNormalizationSpan["rule_id"],
				start: candidate.start as number,
				end: candidate.end as number,
			};
		});
	validateStructuralNormalizationAuthority(value, value.text, {
		source:
			contract.source === "llmContextBuilder"
				? "llm_context_builder"
				: "captain_graph_generator",
		text_spans: textSpans,
	});
}

function validateStructuralNormalizationAuthority(
	value: Record<string, unknown>,
	text: string,
	authority: InternalRecordingNormalizationAuthority,
): Array<{
	ruleId:
		| "rendered_runtime_reference"
		| "captain_project_path"
		| "captain_session_id";
	start: number;
	end: number;
}> {
	const spans = validateInternalRecordingNormalizationSpans(
		text,
		authority,
	).map((span) => ({
		ruleId: span.rule_id,
		start: span.start,
		end: span.end,
	}));
	const rootSpans = spans.filter(
		(
			span,
		): span is {
			ruleId: "captain_project_path" | "captain_session_id";
			start: number;
			end: number;
		} => span.ruleId !== "rendered_runtime_reference",
	);
	const runtimeSpans = spans.filter(
		(span) => span.ruleId === "rendered_runtime_reference",
	);
	if (
		(rootSpans.length > 0 &&
			(runtimeSpans.length > 0 ||
				!((authority.source === "captain_graph_generator" &&
					isActualCaptainSessionProjectContext(value) && hasExactCaptainHeaderSpans(text, rootSpans)) ||
					(authority.source === "runtime_project_context" &&
					isActualRuntimeProjectContext(value) && hasExactProjectCaptainHeaderSpan(text, rootSpans))))) ||
		(runtimeSpans.length > 0 &&
			(rootSpans.length > 0 ||
				authority.source !== "llm_context_builder" ||
				!isRenderedRuntimeReferenceContext(value)))
	) {
		throw new Error(
			"Structural normalization contract does not match its source item.",
		);
	}
	return spans;
}

function hasExactCaptainHeaderSpans(
	text: string,
	spans: readonly {
		ruleId: "captain_project_path" | "captain_session_id";
		start: number;
		end: number;
	}[],
): boolean {
	const firstLineEnd = text.indexOf("\n");
	if (firstLineEnd < 0) return false;
	const secondLineEndCandidate = text.indexOf("\n", firstLineEnd + 1);
	const secondLineEnd =
		secondLineEndCandidate < 0 ? text.length : secondLineEndCandidate;
	const expected = [
		{
			ruleId: "captain_session_id" as const,
			start: "Session: ".length,
			end: firstLineEnd,
		},
		{
			ruleId: "captain_project_path" as const,
			start: firstLineEnd + 1 + "Project root: ".length,
			end: secondLineEnd,
		},
	];
	return (
		text.startsWith("Session: ") &&
		text.slice(firstLineEnd + 1).startsWith("Project root: ") &&
		spans.length === expected.length &&
		spans.every(
			(span, index) =>
				span.ruleId === expected[index]!.ruleId &&
				span.start === expected[index]!.start &&
				span.end === expected[index]!.end,
		)
	);
}

function hasExactProjectCaptainHeaderSpan(
	text: string,
	spans: readonly { ruleId: "captain_project_path" | "captain_session_id"; start: number; end: number }[],
): boolean {
	const lineEnd = text.indexOf("\n");
	return text.startsWith("Project root: ") &&
		spans.length === 1 &&
		spans[0]?.ruleId === "captain_project_path" &&
		spans[0].start === "Project root: ".length &&
		spans[0].end === (lineEnd < 0 ? text.length : lineEnd);
}

function isProjectCaptainContext(value: Record<string, unknown>): boolean {
	return isActualCaptainSessionProjectContext(value) || isActualRuntimeProjectContext(value);
}

function isActualRuntimeProjectContext(value: Record<string, unknown>): boolean {
	return value.kind === "context" &&
		value.layer === "session_project_context" &&
		(value.title === "Session and project context" || value.title === "Session project context") &&
		isRecord(value.provenance) &&
		(value.provenance.component === "llm-context" || value.provenance.component === "storage");
}

function isActualCaptainSessionProjectContext(
	value: Record<string, unknown>,
): boolean {
	return (
		value.kind === "context" &&
		value.title === "Session and project context" &&
		value.layer === "session_project_context" &&
		isRecord(value.provenance) &&
		value.provenance.component === "config"
	);
}

function isRenderedRuntimeReferenceContext(
	value: Record<string, unknown>,
): boolean {
	const title = typeof value.title === "string" ? value.title : "";
	const layer = typeof value.layer === "string" ? value.layer : "";
	return (
		isRecord(value.provenance) &&
		value.provenance.component === "llm-context" &&
		(title === "Actor definition" ||
			title === "FlowRun frame" ||
			// An AINode visit's opening line (AI_NODE_VISIT_PROMPT) has no title; it names the node and, in a continued Run, the earlier Run.
			(title === "" && (layer === "graph_run_frame" || layer === "owning_actor_history")) ||
			title === "AINode repair context" ||
			title === "Owning Actor history" ||
			title.startsWith("Tool result followup:")) &&
		[
			"actor_definition",
			"graph_run_frame",
			"owning_actor_history",
		].includes(layer)
	);
}

function normalizeToolFollowupReferences(
	value: unknown,
	pointer: string,
	recordChange: (
		ruleId: ModelRequestNormalizationRuleId,
		pointer: string,
	) => void,
): void {
	if (!isRecord(value)) return;
	for (const key of ["toolCallId"] as const) {
		const candidate = value[key];
		if (typeof candidate !== "string") continue;
		const normalized = normalizeGeneratedIds(candidate);
		if (normalized === candidate) continue;
		value[key] = normalized;
		recordChange("tool_followup_reference", `${pointer}.${key}`);
	}
	if (Array.isArray(value.contentRefs)) {
		const changedIndexes: number[] = [];
		value.contentRefs = value.contentRefs.map((candidate, index) => {
			if (typeof candidate !== "string") return candidate;
			const normalized = normalizeGeneratedIds(candidate);
			if (normalized !== candidate) {
				changedIndexes.push(index);
			}
			return normalized;
		});
		for (const index of changedIndexes) {
			recordChange(
				"tool_followup_reference",
				`${pointer}.contentRefs[${index}]`,
			);
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function jsonClone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function stripNormalizationFields(value: unknown): void {
	if (!isRecord(value) || !Array.isArray(value.input)) return;
	for (const candidate of value.input) {
		if (!isRecord(candidate)) continue;
		delete candidate.recording_normalization;
	}
}

function sha256Normalized(value: unknown): string {
	return createHash("sha256").update(sortedJson(value)).digest("hex");
}
