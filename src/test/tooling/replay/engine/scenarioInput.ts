import { isGraphBindingSource, type GraphBindingSource } from "./graphBindingSource";
import { loadRuntimeReferences } from "./runtimeReferenceManifest";
import {
	lstatSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import { join } from "node:path";
import { types as nodeUtilTypes } from "node:util";
import { admitCapturedModelResponse } from "./capturedModelResponse";
import { admitResponseProvenance, responseProvenanceReference, readResponseProvenanceFile } from "./responseProvenance";
import { automaticCaptainTurnSource, isAutomaticCaptainTurnProof } from "./runtimeNoticeAuthority";
import { isReplayAsyncWait, isScenarioToolCoordinate, isChannelConversationReference, isChannelTurnReference, type TeammateDirectScenarioChannel } from "./scenarioAsyncContracts";

import { parseModelInputContent, type JsonValue } from "../../../../core";
import {
	applyGraphSourceReplacements,
	type AuthoredGraphRevision,
	exportGraphSource,
	GraphSourceCreateArgsSchema,
	GraphSourceUpdateArgsSchema,
	parseGraphSource,
} from "../../../../graph";
import {
	ACTOR_HISTORY_PROMPT,
	TEAMMATE_HISTORY_PROMPT,
} from "../../../../prompts";
import type {
	ContextItemProvenance,
	ModelRecordingMetadata,
	ToolResultFollowupSnapshot,
} from "../../../../modelContext";
import { FIXED_AI_NODE_CONTEXT_LAYER_ORDER } from "../../../../modelContext";
import {
	type InternalRecordingNormalizationAuthority,
	getModelInputRecordingNormalizationAuthority,
	getModelRequestRecordingNormalizationAuthority,
	markModelInputItemForRecordingNormalization,
	markModelRequestForRecordingNormalization,
} from "../../../../modelContext/recordingNormalization";
import {
	type ModelInputItem,
	type ModelOutputContract,
	type ModelProviderRef,
	type ModelRequest,
	type ModelRequestProvenance,
	type ModelResponse,
	type ModelToolCall,
	type ModelToolSpec,
} from "../../../../model";
import {
	WebUIActionSchemaError,
	parseWebUIActions,
	type WebUIActionBatch,
} from "../webuiActionSchema";

import { REQUEST_COMPARISON_FIXTURE_IDS, type ReplayRequestFixtureId } from "./replayRequestFixtureIds";

const arrayIsArrayIntrinsic = Array.isArray;
const objectEntriesIntrinsic = Object.entries;
const objectGetOwnPropertyDescriptorIntrinsic =
	Object.getOwnPropertyDescriptor;
const objectGetOwnPropertyDescriptorsIntrinsic =
	Object.getOwnPropertyDescriptors;
const objectGetPrototypeOfIntrinsic = Object.getPrototypeOf;
const objectHasOwnIntrinsic = Object.hasOwn;
const objectKeysIntrinsic = Object.keys;
const reflectOwnKeysIntrinsic = Reflect.ownKeys;

export type ScenarioInputPolicy = Readonly<{
	max_scenario_bytes: number;
	max_conversation_bytes: number;
	max_conversation_line_bytes: number;
	max_text_bytes: number;
	max_entries: number;
	max_actors: number;
	max_channels: number;
	max_actions: number;
	max_lifecycle_controls: number;
	max_seed_files: number;
	max_tool_calls_per_response: number;
	max_json_depth: number;
	max_json_nodes: number;
	max_handoff_bytes: number;
}>;

export const DEFAULT_SCENARIO_INPUT_POLICY: ScenarioInputPolicy = Object.freeze({
	max_scenario_bytes: 256 * 1024,
	max_conversation_bytes: 4 * 1024 * 1024,
	max_conversation_line_bytes: 256 * 1024,
	max_text_bytes: 64 * 1024,
	max_entries: 1_000,
	max_actors: 256,
	max_channels: 1_000,
	max_actions: 1_000,
	max_lifecycle_controls: 128,
	max_seed_files: 256,
	max_tool_calls_per_response: 256,
	max_json_depth: 64,
	max_json_nodes: 100_000,
	max_handoff_bytes: 2 * 1024 * 1024,
});

export type ScenarioInputDiagnosticCode =
	| "RESPONSE_PROVENANCE"
	| "DIRECTORY_FILE_SET"
	| "DIRECTORY_NOT_FOUND"
	| "DIRECTORY_NOT_PLAIN"
	| "FILE_NOT_REGULAR"
	| "FILE_TOO_LARGE"
	| "INVALID_UTF8"
	| "INVALID_JSON"
	| "DUPLICATE_JSON_KEY"
	| "JSON_NESTING_LIMIT"
	| "JSON_NODE_LIMIT"
	| "LINE_TOO_LARGE"
	| "BLANK_JSONL_LINE"
	| "ENTRY_LIMIT"
	| "SCENARIO_SHAPE"
	| "SCENARIO_ID"
	| "CLASSIFICATION"
	| "INPUT_STATE"
	| "TEXT_TOO_LARGE"
	| "WORKSPACE_SHAPE"
	| "ACTOR_SHAPE"
	| "DUPLICATE_ACTOR_KEY"
	| "CHANNEL_SHAPE"
	| "DUPLICATE_CHANNEL_ID"
	| "CHANNEL_REFERENCE"
	| "CHANNEL_CYCLE"
	| "ACTION_SOURCE_SHAPE"
	| "ACTION_SOURCE_PAYLOAD"
	| "ACTION_SCHEMA"
	| "LIFECYCLE_CONTROL"
	| "RESOURCE_POLICY"
	| "ACCEPTANCE_SHAPE"
	| "ENTRY_SHAPE"
	| "DUPLICATE_ENTRY_ID"
	| "UNDECLARED_CHANNEL"
	| "INVALID_ORDINAL"
	| "MESSAGE_SHAPE"
	| "MODEL_RESPONSE_SHAPE"
	| "EMPTY_MODEL_RESPONSE"
	| "CAPTAIN_RESPONSE_SHAPE"
	| "TOOL_CALL_SHAPE"
	| "DUPLICATE_TOOL_CALL_ID"
	| "DUPLICATE_MESSAGE_COORDINATE"
	| "DUPLICATE_RESPONSE_COORDINATE"
	| "RESPONSE_COORDINATE_GAP"
	| "RESPONSE_ORDER"
	| "MESSAGE_ORDER"
	| "MESSAGE_REFERENCE_MISSING"
	| "MESSAGE_REFERENCE_KIND"
	| "MESSAGE_CHANNEL_MISMATCH"
	| "DUPLICATE_MESSAGE_REFERENCE"
	| "UNREFERENCED_MESSAGE"
	| "SPAWN_CALL_REFERENCE"
	| "DESIGN_SEED_ADMISSION"
	| "STRICT_READY_RESPONSE_REQUIRED"
	| "STRICT_READY_UNRESOLVED_CHANNEL"
	| "STRICT_READY_UNRESOLVED_MESSAGE"
	| "UNSAFE_DIRECT_INPUT"
	| "AUTHORING_CALLER_SHAPE"
	| "AUTHORING_CALLER_STATE"
	| "AUTHORING_CALLER_CHANNEL"
	| "AUTHORING_CALLER_COORDINATE";

export type ScenarioInputDiagnostic = Readonly<{
	code: ScenarioInputDiagnosticCode;
	file?: "scenario.json" | "conversation.jsonl" | string;
	line?: number;
	path?: string;
	entry_id?: string;
	channel_id?: string;
	message: string;
}>;

export class ScenarioInputError extends Error {
	readonly diagnostics: readonly ScenarioInputDiagnostic[];

	constructor(diagnostics: readonly ScenarioInputDiagnostic[]) {
		super(
			`Scenario input rejected with ${diagnostics.length} diagnostic${
				diagnostics.length === 1 ? "" : "s"
			}.`,
		);
		this.name = "ScenarioInputError";
		this.diagnostics = deepFreeze(
			diagnostics.map((diagnostic) => ({ ...diagnostic })),
		);
	}
}

export const DEFAULT_SCENARIO_IDS = Object.freeze([
	"example-3-parallel-audit",
	"example-4-async-desk",
] as const);

/** Extended recordings are opt-in; default admission never enumerates directories. */
export const EXTENDED_SCENARIO_IDS = Object.freeze([
	"example-1-http-server",
	"example-2-art-gallery",
	"json-yaml-converter",
] as const);
export const REGISTERED_SCENARIO_IDS = Object.freeze([...DEFAULT_SCENARIO_IDS, ...EXTENDED_SCENARIO_IDS]);
export type RegisteredScenarioId = (typeof REGISTERED_SCENARIO_IDS)[number];
export type ScenarioInputKind = "registered" | "request-comparison";
type ScenarioInputId = RegisteredScenarioId | ReplayRequestFixtureId;
export type ScenarioInputState = "design_seed" | "authoring" | "strict_ready";
export type ScenarioActorKind = "captain" | "ordinary" | "nimbling" | "teammate";

export type ScenarioWorkspace = Readonly<{
	seed_files: readonly Readonly<{
		relative_path: string;
		content: string;
	}>[];
}>;

export type ScenarioActor =
	| Readonly<{ actor_key: "captain"; expected_kind: "captain" }>
	| Readonly<{
			actor_key: string;
			expected_kind: "ordinary" | "nimbling";
	  }>
	| Readonly<{
			actor_key: string;
			expected_kind: "teammate";
			teammate_id: string;
	  }>;

export type CaptainScenarioChannel = Readonly<{
	channel_id: "captain";
	kind: "captain";
	actor_key: "captain";
}>;

export type ScenarioGraphBinding = Readonly<{
	binding_id: string;
	source: GraphBindingSource;
	later_revision_sources?: readonly ScenarioGraphUpdateSource[];
}>;

export type ScenarioGraphUpdateSource = Readonly<{
	kind: "captain_graph_update_tool_call";
	captain_channel_id: "captain";
	turn_ordinal: number;
	call_ordinal: number;
	tool_call_id: string;
}>;

export type GraphAINodeScenarioChannel = Readonly<{
	channel_id: string;
	kind: "graph_ai_node";
	actor_key: string;
	graph_binding_id: string;
	graph_node_id: string;
	expected_actor_kind?: ScenarioActorKind;
	expected_teammate_id?: string;
}>;

export type SpawnedAgentScenarioChannel = Readonly<{
	channel_id: string;
	kind: "spawned_agent";
	actor_key: string;
	parent_channel_id: string;
	parent_turn_ordinal: number;
	parent_call_ordinal: number;
	spawn_tool_call_id: string;
	same_actor_as_channel_id?: string;
	expected_actor_kind?: Exclude<ScenarioActorKind, "captain">;
	expected_teammate_id?: string;
}>;

export type ScenarioChannel =
	| CaptainScenarioChannel
	| TeammateDirectScenarioChannel
	| GraphAINodeScenarioChannel
	| SpawnedAgentScenarioChannel;

export type ScenarioSourceAction = Readonly<{
	action_id: string;
	kind: string;
	message_entry_id?: string;
	target: Readonly<Record<string, unknown>>;
	payload: Readonly<Record<string, unknown>>;
	wait_for: Readonly<Record<string, unknown>>;
	timeout_ms: number;
}>;

type ScenarioRestartLifecycleControlBase = Readonly<{
	control_id: string;
	kind: "server.restart" | "server.sigkill";
	after_action_id: string;
	timeout_ms: number;
	wait_for: Readonly<Record<string, unknown>>;
}>;

export type ScenarioSubagentQueueRestartLifecycleControl =
	ScenarioRestartLifecycleControlBase &
		Readonly<{
	interrupt_at: Readonly<{
		kind: "spawned_agent.before_queue_claim";
		channel_id: string;
	}>;
	release_after_action_id: string;
		}>;

export type ScenarioLifecycleControl =
	| ScenarioRestartLifecycleControlBase
	| ScenarioSubagentQueueRestartLifecycleControl;

export function isScenarioSubagentQueueRestartLifecycleControl(
	control: ScenarioLifecycleControl,
): control is ScenarioSubagentQueueRestartLifecycleControl {
	return (
		"interrupt_at" in control &&
		"release_after_action_id" in control
	);
}

export type ScenarioResourcePolicy = Readonly<{
	require_replay_resource_scope: true;
	external_network: "deny";
	requested_loopback_ports: number;
	cleanup_required: true;
	protected_worktree_unchanged: true;
	browser_runtime?: "project_playwright";
}>;

export type ScenarioAcceptance = Readonly<{
	required_story?: readonly string[];
	required_surfaces?: readonly string[];
	required_real_tools?: readonly string[];
	required_causal_links?: readonly string[];
	required_viewports?: readonly string[];
	required_cleanup?: readonly string[];
}>;

export type ScenarioDefinition = Readonly<{

	scenario_id: ScenarioInputId;
	title: string;
	description: string;
	classification: "large_visual_scenario";
	input_state: ScenarioInputState;
	workspace: ScenarioWorkspace;
	actors: readonly ScenarioActor[];
	graph_bindings: readonly ScenarioGraphBinding[];
	channels: readonly ScenarioChannel[];
	actions: readonly ScenarioSourceAction[];
	lifecycle_controls: readonly ScenarioLifecycleControl[];
	resource_policy: ScenarioResourcePolicy;
	acceptance: ScenarioAcceptance;
}>;

export type ScenarioMessageEntry = Readonly<{
	message_mode?: "guide";

	entry_id: string;
	channel_id: string;
	turn_ordinal: number;
	kind: "message";
	role: "user";
	content: string;
}>;

export type ScenarioRequestPurpose = "conversation" | "context_compaction";

export type ScenarioModelResponseEntry = Readonly<{
	captured_response?: Readonly<ModelResponse>;
	request_purpose?: ScenarioRequestPurpose;

	entry_id: string;
	channel_id: string;
	turn_ordinal: number;
	call_ordinal: number;
	kind: "model_response";
	role: "assistant";
	content: string | null;
	tool_calls: readonly ModelToolCall[];
}>;

export type ScenarioConversationEntry =
	| ScenarioMessageEntry
	| ScenarioModelResponseEntry;

export type ScenarioMappedModelResponse = Readonly<{
	request_purpose?: ScenarioRequestPurpose;
	entry_id: string;
	channel_id: string;
	turn_ordinal: number;
	call_ordinal: number;
	response: Readonly<ModelResponse>;
}>;

declare const SCENARIO_INPUT_BRAND: unique symbol;

export type LoadedScenarioInput = Readonly<{
	scenario: ScenarioDefinition;
	conversation: readonly ScenarioConversationEntry[];
	actions: WebUIActionBatch;
	model_responses: readonly ScenarioMappedModelResponse[];
	[SCENARIO_INPUT_BRAND]: "registered-scenario-input";
}>;

export const AUTHORING_WAITING_RESPONSE_CODE =
	"AUTHORING_WAITING_RESPONSE" as const;
export const AUTHORING_WAITING_RESPONSE_EXIT_CODE = 20 as const;
export const AUTHORING_WAITING_RESPONSE_MESSAGE =
	"Authoring stopped at the exact next missing model response; this is not a Replay PASS." as const;

export type AuthoringWaitingResponseCallerData = Readonly<{
	channel_id: string;
	channel_kind: ScenarioChannel["kind"];
	turn_ordinal: number;
	call_ordinal: number;
	actual_request: ModelRequest;
}>;

export type RedactedJsonObject = Readonly<Record<string, JsonValue>>;
export type AuthoringVerifiedPriorRuntimeFacts =
	| "none"
	| readonly RedactedJsonObject[];

export type AuthoringWaitingResponse = Readonly<{
	schema_version: 1;
	status: "authoring_waiting_response";
	code: typeof AUTHORING_WAITING_RESPONSE_CODE;
	exit_code: typeof AUTHORING_WAITING_RESPONSE_EXIT_CODE;
	message: typeof AUTHORING_WAITING_RESPONSE_MESSAGE;
	scenario_id: ScenarioInputId;
	coordinate: Readonly<{
		channel_id: string;
		turn_ordinal: number;
		call_ordinal: number;
	}>;
	channel_kind: ScenarioChannel["kind"];
	trigger_source?: NonNullable<ReturnType<typeof automaticCaptainTurnSource>>;
	actual_request: RedactedJsonObject;
	visible_tools: readonly RedactedJsonObject[];
	output_contract: RedactedJsonObject;
	verified_prior_runtime_facts: AuthoringVerifiedPriorRuntimeFacts;
}>;

const POLICY = DEFAULT_SCENARIO_INPUT_POLICY;
const REGISTERED_SCENARIO_ID_SET = new Set<string>(REGISTERED_SCENARIO_IDS);
const NORMALIZED_INPUTS = new WeakSet<object>();
const AUTHORING_WAITING_REQUEST_PROOFS = new WeakMap<object, string>();
type PortableAuthoringNormalization = {
	request: NonNullable<ReturnType<typeof getModelRequestRecordingNormalizationAuthority>>;
	input: (ReturnType<typeof getModelInputRecordingNormalizationAuthority> | null)[];
};
const AUTHORING_NORMALIZATION = new WeakMap<object, PortableAuthoringNormalization>();
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const MESSAGE_ACTION_KINDS = new Set([
	"captain.prompt.submit",
	"conversation.message.submit",
	"input.answer",
]);
const SCENARIO_KEYS = [
	"acceptance",
	"actions",
	"actors",
	"channels",
	"classification",
	"description",
	"graph_bindings",
	"input_state",
	"lifecycle_controls",
	"resource_policy",
	"scenario_id",

	"title",
	"workspace",
] as const;
const ACTION_KEYS = [
	"action_id",
	"kind",
	"payload",
	"target",
	"timeout_ms",
	"wait_for",
] as const;
const ACTION_WITH_MESSAGE_KEYS = [...ACTION_KEYS, "message_entry_id"] as const;
const ACCEPTANCE_KEYS = [
	"required_story",
	"required_surfaces",
	"required_real_tools",
	"required_causal_links",
	"required_viewports",
	"required_cleanup",
] as const;
const SAFE_RESTART_WAIT_KINDS = new Set([
	"read_model.changed",
	"business_ref.available",
	"event_seq.at_least",
	"flow.status",
]);
type EntryWithLine = Readonly<{
	line: number;
	entry: ScenarioConversationEntry;
}>;

type ParsedScenario = Readonly<{
	scenario: ScenarioDefinition;
	actors_by_key: ReadonlyMap<string, ScenarioActor>;
	channels_by_id: ReadonlyMap<string, ScenarioChannel>;
}>;

export function loadScenarioInput(
	scenarioDirectory: string,
	inputKind: ScenarioInputKind = "registered",
): LoadedScenarioInput {
	if (typeof scenarioDirectory !== "string" || !scenarioDirectory.trim()) {
		fail("DIRECTORY_NOT_FOUND", "A nonblank Scenario directory is required.");
	}
	let directoryStat: ReturnType<typeof lstatSync>;
	try {
		directoryStat = lstatSync(scenarioDirectory);
	} catch {
		fail("DIRECTORY_NOT_FOUND", "The supplied Scenario directory does not exist.");
	}
	if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
		fail(
			"DIRECTORY_NOT_PLAIN",
			"The supplied Scenario path must be one plain directory, not a symlink.",
		);
	}

	const directoryEntries = readdirSync(scenarioDirectory, { withFileTypes: true });
	const expected = ["conversation.jsonl", "scenario.json"] as const;
	const actualNames = directoryEntries.map((entry) => entry.name).sort();
	for (const expectedName of expected) {
		if (!actualNames.includes(expectedName)) {
			fail(
				"DIRECTORY_FILE_SET",
				"The Scenario directory must contain exactly scenario.json and conversation.jsonl.",
				{ file: expectedName },
			);
		}
	}
	const extra = actualNames.find((name) => !expected.includes(name as never));
	if (extra) {
		fail(
			"DIRECTORY_FILE_SET",
			"The Scenario directory contains a non-normalized extra entry.",
			{ file: extra },
		);
	}

	const buffers = new Map<string, Buffer>();
	for (const filename of expected) {
		const dirent = directoryEntries.find((entry) => entry.name === filename);
		const path = join(scenarioDirectory, filename);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(path);
		} catch {
			fail("FILE_NOT_REGULAR", "The normalized input file disappeared.", {
				file: filename,
			});
		}
		if (!dirent?.isFile() || stat.isSymbolicLink() || !stat.isFile()) {
			fail("FILE_NOT_REGULAR", "Normalized Scenario inputs must be regular files.", {
				file: filename,
			});
		}
		const maximum =
			filename === "scenario.json"
				? POLICY.max_scenario_bytes
				: POLICY.max_conversation_bytes;
		if (stat.size > maximum) {
			fail("FILE_TOO_LARGE", "The normalized input file exceeds its byte limit.", {
				file: filename,
			});
		}
		const buffer = readFileSync(path);
		if (buffer.byteLength > maximum) {
			fail("FILE_TOO_LARGE", "The normalized input file exceeds its byte limit.", {
				file: filename,
			});
		}
		buffers.set(filename, buffer);
	}

	const loaded = parseScenarioInputDocuments(
		decodeUtf8(buffers.get("scenario.json")!, "scenario.json"),
		decodeUtf8(buffers.get("conversation.jsonl")!, "conversation.jsonl"),
		inputKind,
		readResponseProvenanceFile,
	);
	loadRuntimeReferences(loaded, scenarioDirectory);
	return loaded;
}

export function parseScenarioInputDocuments(
	scenarioJson: string,
	conversationJsonl: string,
	inputKind: ScenarioInputKind = "registered",
	readProvenance?: (reference: string) => unknown,
): LoadedScenarioInput {
	const loaded = parseScenarioRecordingDocuments(scenarioJson, conversationJsonl, inputKind);
	try {
		const reference = responseProvenanceReference(loaded.scenario.description, loaded.scenario.scenario_id);
		admitResponseProvenance(loaded, reference ? readProvenance?.(reference) : undefined);
	} catch (error) {
		fail("RESPONSE_PROVENANCE", error instanceof Error ? error.message : "Response provenance rejected.");
	}
	NORMALIZED_INPUTS.add(loaded);
	return loaded;
}

/** Decode normalized recording fields for computing a trigger-policy digest during an edit. */
export function scenarioTriggerDigestFields(
	scenarioJson: string,
	conversationJsonl: string,
	inputKind: ScenarioInputKind,
): Pick<LoadedScenarioInput, "scenario" | "conversation"> {
	const { scenario, conversation } = parseScenarioRecordingDocuments(scenarioJson, conversationJsonl, inputKind);
	return { scenario, conversation };
}

function parseScenarioRecordingDocuments(
	scenarioJson: string,
	conversationJsonl: string,
	inputKind: ScenarioInputKind,
): LoadedScenarioInput {
	if (typeof scenarioJson !== "string") {
		fail("INVALID_JSON", "scenario.json must be supplied as text.", {
			file: "scenario.json",
		});
	}
	if (typeof conversationJsonl !== "string") {
		fail("INVALID_JSON", "conversation.jsonl must be supplied as text.", {
			file: "conversation.jsonl",
		});
	}
	assertFileByteLimit(scenarioJson, "scenario.json", POLICY.max_scenario_bytes);
	assertFileByteLimit(
		conversationJsonl,
		"conversation.jsonl",
		POLICY.max_conversation_bytes,
	);

	const scenarioValue = parseJsonText(scenarioJson, "scenario.json");
	assertJsonBounds(scenarioValue, "scenario.json");
	const parsedScenario = parseScenarioDefinition(scenarioValue, inputKind);
	const entriesWithLines = parseConversationJsonl(
		conversationJsonl,
		parsedScenario.channels_by_id,
	);
	validateConversationCoordinates(entriesWithLines, parsedScenario.scenario.input_state);
	validateAuthoredChannelBasis(parsedScenario.scenario, entriesWithLines);
	validateSpawnReferences(parsedScenario.scenario.channels, entriesWithLines, parsedScenario.scenario.input_state);
	const actions = materializeActions(
		parsedScenario.scenario.actions,
		entriesWithLines,
		parsedScenario.channels_by_id,
	);
	validateStateAdmission(parsedScenario.scenario, entriesWithLines);

	const conversation = deepFreeze(
		entriesWithLines.map(({ entry }) => entry),
	) as readonly ScenarioConversationEntry[];
	const modelResponses = deepFreeze(
		entriesWithLines.flatMap(({ entry }) =>
			entry.kind === "model_response"
				? [mapModelResponse(entry)]
				: [],
		),
	) as readonly ScenarioMappedModelResponse[];
	return deepFreeze({
		scenario: parsedScenario.scenario,
		conversation,
		actions,
		model_responses: modelResponses,
	}) as LoadedScenarioInput;
}

export function createAuthoringWaitingResponse(
	scenarioInput: LoadedScenarioInput,
	callerData: unknown,
	automaticCaptainTurnProof?: object,
): AuthoringWaitingResponse {
	if (
		scenarioInput === null ||
		typeof scenarioInput !== "object" ||
		!NORMALIZED_INPUTS.has(scenarioInput as object)
	) {
		fail(
			"UNSAFE_DIRECT_INPUT",
			"The authoring handoff requires an accepted immutable Scenario input.",
		);
	}
	const caller = snapshotPlainJson(callerData, "$caller", {
		max_text_bytes: POLICY.max_handoff_bytes,
	});
	if (
		!isRecord(caller) ||
		!hasExactKeys(caller, [
			"actual_request",
			"call_ordinal",
			"channel_id",
			"channel_kind",
			"turn_ordinal",
		])
	) {
		fail(
			"AUTHORING_CALLER_SHAPE",
			"Caller data must contain only one actual ModelRequest and its exact coordinate.",
		);
	}
	if (
		!isSafeKey(caller.channel_id) ||
		!isScenarioChannelKind(caller.channel_kind) ||
		!isPositiveOrdinal(caller.turn_ordinal) ||
		!isPositiveOrdinal(caller.call_ordinal) ||
		!isRecord(caller.actual_request)
	) {
		fail(
			"AUTHORING_CALLER_SHAPE",
			"Caller data contains a missing or ambiguous coordinate or ModelRequest.",
		);
	}
	const rawBytes = Buffer.byteLength(JSON.stringify(caller), "utf8");
	if (rawBytes > POLICY.max_handoff_bytes) {
		fail(
			"AUTHORING_CALLER_SHAPE",
			"The caller handoff material exceeds the bounded public-result limit.",
		);
	}
	const actualRequest = normalizeAuthoringModelRequest(callerData);
	const callerTurnOrdinal = caller.turn_ordinal as number;
	const callerCallOrdinal = caller.call_ordinal as number;
	if (scenarioInput.scenario.input_state === "strict_ready") {
		fail(
			"AUTHORING_CALLER_STATE",
			"A strict-ready Scenario cannot produce a missing-response authoring handoff.",
		);
	}
	const declaredChannels = scenarioInput.scenario.channels.filter(
		(channel) => channel.channel_id === caller.channel_id,
	);
	if (declaredChannels.length !== 1) {
		fail(
			"AUTHORING_CALLER_CHANNEL",
			"The caller must supply exactly one already-declared channel; channels are never inferred.",
			{ channel_id: String(caller.channel_id) },
		);
	}
	const declaredChannel = declaredChannels[0]!;
	if (declaredChannel.kind !== caller.channel_kind) {
		fail(
			"AUTHORING_CALLER_CHANNEL",
			"The router-provided channel kind does not match the declared Scenario channel.",
			{ channel_id: caller.channel_id },
		);
	}
	const existingTurns = scenarioInput.conversation
		.filter((entry) => entry.channel_id === caller.channel_id)
		.map((entry) => entry.turn_ordinal);
	const maximumExistingTurn =
		existingTurns.length === 0 ? 0 : Math.max(...existingTurns);
	const verifiedAutomaticTurn = (declaredChannel.kind === "captain" || declaredChannel.kind === "teammate_direct") && isAutomaticCaptainTurnProof(automaticCaptainTurnProof, isRecord(actualRequest.provenance) ? actualRequest.provenance.turn_id : undefined);
	const startsNextRuntimeTurn = verifiedAutomaticTurn || (
		declaredChannel.kind !== "captain" &&
		maximumExistingTurn > 0 &&
		callerTurnOrdinal === maximumExistingTurn + 1);
	if (
		(maximumExistingTurn === 0 && caller.turn_ordinal !== 1) ||
		(maximumExistingTurn > 0 &&
			!existingTurns.includes(caller.turn_ordinal) &&
			!startsNextRuntimeTurn)
	) {
		fail(
			"AUTHORING_CALLER_COORDINATE",
			"The caller turn is not the exact declared or first per-channel turn coordinate.",
			{ channel_id: caller.channel_id },
		);
	}
	const priorCalls = scenarioInput.model_responses
		.filter(
			(response) =>
				response.channel_id === caller.channel_id &&
				response.turn_ordinal === caller.turn_ordinal,
		)
		.map((response) => response.call_ordinal);
	const expectedCall = (priorCalls.length === 0 ? 0 : Math.max(...priorCalls)) + 1;
	if (caller.call_ordinal !== expectedCall) {
		fail(
			"AUTHORING_CALLER_COORDINATE",
			"The caller coordinate is filled, skipped, or not the exact next per-channel call.",
			{ channel_id: caller.channel_id },
		);
	}
	const laterSameChannelEntries = scenarioInput.conversation.filter(
		(entry) =>
			(entry.kind === "model_response" || declaredChannel.kind !== "captain" && declaredChannel.kind !== "teammate_direct") &&
			entry.channel_id === caller.channel_id &&
			(entry.turn_ordinal > callerTurnOrdinal ||
				(entry.kind === "model_response" &&
					entry.turn_ordinal === callerTurnOrdinal &&
					entry.call_ordinal > callerCallOrdinal)),
	);
	if (
		laterSameChannelEntries.length > 0 &&
		!isExactQueuedLifecycleReleaseAhead({
			scenario_input: scenarioInput,
			later_entries: laterSameChannelEntries,
			channel_id: caller.channel_id,
			turn_ordinal: callerTurnOrdinal,
			call_ordinal: callerCallOrdinal,
		}) &&
		!isExactOrdinaryQueuedGraphMessageAhead({
			scenario_input: scenarioInput,
			later_entries: laterSameChannelEntries,
			channel: declaredChannel,
			turn_ordinal: callerTurnOrdinal,
			call_ordinal: callerCallOrdinal,
			actual_request: actualRequest,
		})
	) {
		fail(
			"AUTHORING_CALLER_COORDINATE",
			"The authoring handoff cannot precede a later message or response in the same channel.",
			{ channel_id: caller.channel_id },
		);
	}
	const redactedRequest = redactJson(actualRequest) as RedactedJsonObject;
	const visibleTools = arrayIsArrayIntrinsic(redactedRequest.tools)
		? (redactedRequest.tools as readonly RedactedJsonObject[])
		: [];
	const outputContract = redactedRequest.output_contract;
	if (!isRecord(outputContract)) {
		fail(
			"AUTHORING_CALLER_SHAPE",
			"The validated ModelRequest lost its required output contract.",
		);
	}
	const verifiedPriorRuntimeFacts = authoringPriorRuntimeFacts(redactedRequest);

	const waitingCandidate = {
		schema_version: 1,
		status: "authoring_waiting_response",
		code: AUTHORING_WAITING_RESPONSE_CODE,
		exit_code: AUTHORING_WAITING_RESPONSE_EXIT_CODE,
		message: AUTHORING_WAITING_RESPONSE_MESSAGE,
		scenario_id: scenarioInput.scenario.scenario_id,
		coordinate: {
			channel_id: caller.channel_id,
			turn_ordinal: caller.turn_ordinal,
			call_ordinal: caller.call_ordinal,
		},
		channel_kind: caller.channel_kind,
		...(verifiedAutomaticTurn ? { trigger_source: automaticCaptainTurnSource(automaticCaptainTurnProof, isRecord(actualRequest.provenance) ? actualRequest.provenance.turn_id : undefined) } : {}),
		actual_request: redactedRequest,
		visible_tools: visibleTools,
		output_contract: outputContract as RedactedJsonObject,
		verified_prior_runtime_facts: verifiedPriorRuntimeFacts,
	};
	if (
		Buffer.byteLength(JSON.stringify(waitingCandidate), "utf8") >
		POLICY.max_handoff_bytes
	) {
		fail(
			"AUTHORING_CALLER_SHAPE",
			"The normalized public authoring handoff exceeds its byte limit.",
		);
	}
	const waiting = deepFreeze(waitingCandidate) as AuthoringWaitingResponse;
	AUTHORING_WAITING_REQUEST_PROOFS.set(
		waiting,
		JSON.stringify(caller.actual_request),
	);
	const originalRequest = (callerData as AuthoringWaitingResponseCallerData).actual_request;
	AUTHORING_NORMALIZATION.set(waiting, {
		request: getModelRequestRecordingNormalizationAuthority(originalRequest)!,
		input: originalRequest.input.map(item => {
			const authority = getModelInputRecordingNormalizationAuthority(item);
			return authority ? { source: authority.source, text_spans: authority.text_spans } : null;
		}),
	});
	return waiting;
}

function isScenarioChannelKind(
	value: unknown,
): value is ScenarioChannel["kind"] {
	return (
		value === "captain" || value === "graph_ai_node" || value === "spawned_agent" || value === "teammate_direct"
	);
}

function authoringPriorRuntimeFacts(
	request: RedactedJsonObject,
): AuthoringVerifiedPriorRuntimeFacts {
	const input = request.input;
	if (!arrayIsArrayIntrinsic(input)) {
		failAuthoringShape("The validated ModelRequest lost its input items.");
	}
	const facts = input.filter(
		(item): item is RedactedJsonObject =>
			isRecord(item) &&
			(item.kind === "tool_result" ||
				item.kind === "handoff" ||
				item.kind === "repair" ||
				item.layer === "graph_run_frame"),
	);
	return facts.length === 0 ? "none" : facts;
}

function isExactOrdinaryQueuedGraphMessageAhead(input: Readonly<{
	scenario_input: LoadedScenarioInput;
	later_entries: readonly ScenarioConversationEntry[];
	channel: ScenarioChannel;
	turn_ordinal: number;
	call_ordinal: number;
	actual_request: Readonly<Record<string, JsonValue>>;
}>): boolean {
	const channel = input.channel;
	const entry = input.later_entries[0];
	if (
		channel.kind !== "graph_ai_node" ||
		input.call_ordinal <= 1 ||
		input.later_entries.length !== 1 ||
		entry?.kind !== "message" || entry.role !== "user" ||
		entry.channel_id !== channel.channel_id ||
		entry.turn_ordinal !== input.turn_ordinal + 1 ||
		!isRecord(input.actual_request.provenance) ||
		input.actual_request.provenance.graph_node_id !== channel.graph_node_id
	) return false;
	// The immutable Scenario has already authenticated the unique message/action
	// reference. Ordinary queue guidance can await the current Graph turn's last
	// follow-up without requiring a special child-restart lifecycle control.
	return input.scenario_input.scenario.actions.some((action) => {
		if (
			action.kind !== "conversation.message.submit" ||
			action.message_entry_id !== entry.entry_id ||
			action.payload.mode !== "queue"
		) return false;
		const reference = action.target.ref;
		if (!isRecord(reference) || reference.type !== "conversation" ||
			reference.scope !== "for_actor") return false;
		const actor = reference.actor;
		if (!isRecord(actor) || actor.type !== "actor" || actor.scope !== "for_node") return false;
		const node = actor.node;
		return isRecord(node) && node.type === "graph_node" && node.scope === "named" &&
			node.graph_binding_id === channel.graph_binding_id && node.name === channel.graph_node_id;
	});
}

function isExactQueuedLifecycleReleaseAhead(input: Readonly<{
	scenario_input: LoadedScenarioInput;
	later_entries: readonly ScenarioConversationEntry[];
	channel_id: string;
	turn_ordinal: number;
	call_ordinal: number;
}>): boolean {
	if (input.later_entries.length !== 1) return false;
	const entry = input.later_entries[0];
	if (
		entry?.kind !== "message" ||
		entry.channel_id !== input.channel_id ||
		entry.turn_ordinal !== input.turn_ordinal + 1
	) {
		return false;
	}
	return input.scenario_input.scenario.lifecycle_controls.some((control) => {
		if (!isScenarioSubagentQueueRestartLifecycleControl(control)) return false;
		const interruptedChannel =
			input.scenario_input.scenario.channels.find(
				(channel) => channel.channel_id === control.interrupt_at.channel_id,
			);
		if (
			interruptedChannel?.kind !== "spawned_agent" ||
			interruptedChannel.parent_channel_id !== input.channel_id ||
			interruptedChannel.parent_turn_ordinal !== input.turn_ordinal ||
			interruptedChannel.parent_call_ordinal >= input.call_ordinal
		) {
			return false;
		}
		const releaseAction = input.scenario_input.scenario.actions.find(
			(action) => action.action_id === control.release_after_action_id,
		);
		return (
			releaseAction?.kind === "conversation.message.submit" &&
			releaseAction.message_entry_id === entry.entry_id &&
			releaseAction.payload.mode === "queue"
		);
	});
}

/**
 * Proves that this exact in-process handoff was created from a validated real
 * ModelRequest. The public handoff deliberately contains only a redacted copy,
 * so callers must never compare that copy to the hidden unredacted proof.
 */
export function isAuthenticAuthoringWaitingResponse(
	waiting: AuthoringWaitingResponse,
): boolean {
	return AUTHORING_WAITING_REQUEST_PROOFS.has(waiting);
}

/** Only an authenticated in-process handoff can export the actual request body. */
export function authoringModelRequest(waiting: AuthoringWaitingResponse): ModelRequest {
	const proof = AUTHORING_WAITING_REQUEST_PROOFS.get(waiting);
	if (!proof) throw new Error("Private request requires an authentic authoring handoff.");
	return JSON.parse(proof) as ModelRequest;
}

/** Portable redaction positions only; internal item snapshots stay in process. */
export function authoringModelRequestNormalization(waiting: AuthoringWaitingResponse): PortableAuthoringNormalization {
	const authority = AUTHORING_NORMALIZATION.get(waiting);
	if (!authority) throw new Error("Private request requires an authentic authoring handoff.");
	return JSON.parse(JSON.stringify(authority));
}

/** Apply exactly the public handoff's normalization and redaction to a private body. */
export function redactAuthoringModelRequest(request: ModelRequest, authority?: PortableAuthoringNormalization): RedactedJsonObject {
	if (!authority) return redactJson(request as unknown as JsonValue) as RedactedJsonObject;
	const copy = JSON.parse(JSON.stringify(request)) as ModelRequest;
	if (copy.input.length !== authority.input.length) throw new Error("Private request normalization does not match.");
	for (const [index, item] of copy.input.entries()) {
		if (authority.input[index]) markModelInputItemForRecordingNormalization(item, authority.input[index]!);
	}
	markModelRequestForRecordingNormalization(copy, authority.request);
	return redactJson(normalizeAuthoringModelRequest({ actual_request: copy })) as RedactedJsonObject;
}

function normalizedAuthoringProofJson(value: JsonValue): string {
	if (arrayIsArrayIntrinsic(value)) {
		return `[${value.map(normalizedAuthoringProofJson).join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		return `{${objectKeysIntrinsic(value)
			.sort()
			.map(
				(key) =>
					`${JSON.stringify(key)}:${normalizedAuthoringProofJson(value[key]!)}`,
			)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

function parseScenarioDefinition(value: unknown, inputKind: ScenarioInputKind): ParsedScenario {
	if (!isRecord(value) || !hasExactKeys(value, SCENARIO_KEYS)) {
		fail(
			"SCENARIO_SHAPE",
			"scenario.json must contain exactly the normalized top-level fields.",
			{ file: "scenario.json" },
		);
	}
	if (
		typeof value.scenario_id !== "string" ||
		!REGISTERED_SCENARIO_ID_SET.has(value.scenario_id) &&
		!(inputKind === "request-comparison" && REQUEST_COMPARISON_FIXTURE_IDS.some((id) => id === value.scenario_id))
	) {
		fail("SCENARIO_ID", "Only explicitly registered Scenario IDs are accepted; historical extensions are opt-in.", {
			file: "scenario.json",
			path: "scenario_id",
		});
	}
	if (value.classification !== "large_visual_scenario") {
		fail(
			"CLASSIFICATION",
			"Scenario classification must be large_visual_scenario.",
			{ file: "scenario.json", path: "classification" },
		);
	}
	if (!isOneOf(value.input_state, ["design_seed", "authoring", "strict_ready"])) {
		fail("INPUT_STATE", "Scenario input_state is not an accepted state.", {
			file: "scenario.json",
			path: "input_state",
		});
	}
	const title = requireText(value.title, "title", "scenario.json");
	const description = requireText(
		value.description,
		"description",
		"scenario.json",
	);
	const workspace = parseWorkspace(value.workspace);
	const actors = parseActors(value.actors);
	const actorsByKey = new Map(actors.map((actor) => [actor.actor_key, actor]));
	const graphBindings = parseGraphBindings(value.graph_bindings);
	const channels = parseChannels(
		value.channels,
		actorsByKey,
		new Set(graphBindings.map((binding) => binding.binding_id)),
	);
	const channelsById = new Map(
		channels.map((channel) => [channel.channel_id, channel]),
	);
	const actions = parseSourceActions(value.actions);
	for (const action of actions) {
		const ref = "ref" in action.target ? action.target.ref : undefined;
		if (isChannelConversationReference(ref) || isChannelTurnReference(ref)) {
			const kind = channelsById.get(ref.channel_id)?.kind;
			if (!kind || (!["process.stop", "process.signal", "reopen_report.send_to_captain", "reopen_report.hand_back"].includes(action.kind) && kind !== "captain" && kind !== "teammate_direct")) fail("CHANNEL_REFERENCE", "Graph-free controls must name a declared Captain or Teammate direct channel.", { file: "scenario.json", channel_id: ref.channel_id });
		}
		if (isReplayAsyncWait(action.wait_for)) {
			const wait = action.wait_for;
			const id = "source" in wait ? wait.source.channel_id : wait.channel_id;
			if (!channelsById.has(id)) fail("CHANNEL_REFERENCE", "Async wait requires a declared channel.", { file: "scenario.json", channel_id: id });
		}
	}
	const lifecycleControls = parseLifecycleControls(
		value.lifecycle_controls,
		actions,
		channelsById,
	);
	const resourcePolicy = parseResourcePolicy(value.resource_policy);
	const acceptance = parseAcceptance(value.acceptance);
	const scenario = deepFreeze({
		scenario_id: value.scenario_id as ScenarioInputId,
		title,
		description,
		classification: "large_visual_scenario",
		input_state: value.input_state,
		workspace,
		actors,
		graph_bindings: graphBindings,
		channels,
		actions,
		lifecycle_controls: lifecycleControls,
		resource_policy: resourcePolicy,
		acceptance,
	}) as ScenarioDefinition;
	return { scenario, actors_by_key: actorsByKey, channels_by_id: channelsById };
}

function parseGraphBindings(value: unknown): readonly ScenarioGraphBinding[] {
	if (!arrayIsArrayIntrinsic(value) || value.length > POLICY.max_channels) {
		fail("SCENARIO_SHAPE", "graph_bindings must be one bounded array.", {
			file: "scenario.json",
			path: "graph_bindings",
		});
	}
	const seen = new Set<string>();
	const seenRevisionSources = new Set<string>();
	return deepFreeze(
		value.map((binding, index): ScenarioGraphBinding => {
			const source = isRecord(binding) ? binding.source : undefined;
			const allowedBindingKeys = new Set([
				"binding_id",
				"later_revision_sources",
				"source",
			]);
			if (
				!isRecord(binding) ||
				objectKeysIntrinsic(binding).some(
					(key) => !allowedBindingKeys.has(key),
				) ||
				!isSafeKey(binding.binding_id) ||
				seen.has(binding.binding_id) ||
				!isGraphBindingSource(source)
			) {
				fail(
					"SCENARIO_SHAPE",
					"Each Graph binding must use an exact Captain create coordinate or an adjacent same-turn rejected-create/update pair.",
					{ file: "scenario.json", path: `graph_bindings[${index}]` },
				);
			}
			seen.add(binding.binding_id);
			const parsedCreateSource = source;
			const laterRevisionSources = parseLaterRevisionSources(
				binding.later_revision_sources,
				parsedCreateSource,
				seenRevisionSources,
				index,
			);
			return deepFreeze({
				binding_id: binding.binding_id,
				source: parsedCreateSource,
				...(laterRevisionSources === undefined
					? {}
					: { later_revision_sources: laterRevisionSources }),
			});
		}),
	);
}

function parseLaterRevisionSources(
	value: unknown,
	createSource: Readonly<{ turn_ordinal: number; call_ordinal: number }>,
	seen: Set<string>,
	bindingIndex: number,
): readonly ScenarioGraphUpdateSource[] | undefined {
	if (value === undefined) return undefined;
	if (!arrayIsArrayIntrinsic(value) || value.length > POLICY.max_channels) {
		fail(
			"SCENARIO_SHAPE",
			"later_revision_sources must be one bounded array when present.",
			{
				file: "scenario.json",
				path: `graph_bindings[${bindingIndex}].later_revision_sources`,
			},
		);
	}
	let previous: Readonly<{ turn_ordinal: number; call_ordinal: number }> =
		createSource;
	return value.map((candidate, sourceIndex): ScenarioGraphUpdateSource => {
		if (
			!isRecord(candidate) ||
			!hasExactKeys(candidate, [
				"call_ordinal",
				"kind",
				"captain_channel_id",
				"tool_call_id",
				"turn_ordinal",
			]) ||
			candidate.kind !== "captain_graph_update_tool_call" ||
			candidate.captain_channel_id !== "captain" ||
			!isPositiveOrdinal(candidate.turn_ordinal) ||
			!isPositiveOrdinal(candidate.call_ordinal) ||
			!isSafeKey(candidate.tool_call_id)
		) {
			fail(
				"SCENARIO_SHAPE",
				"Each later revision source must use one exact Captain graph.update response coordinate.",
				{
					file: "scenario.json",
					path: `graph_bindings[${bindingIndex}].later_revision_sources[${sourceIndex}]`,
				},
			);
		}
		if (
			candidate.turn_ordinal < previous.turn_ordinal ||
			(candidate.turn_ordinal === previous.turn_ordinal &&
				candidate.call_ordinal <= previous.call_ordinal)
		) {
			fail(
				"SCENARIO_SHAPE",
				"Later revision sources must follow the create source in strict response order.",
				{
					file: "scenario.json",
					path: `graph_bindings[${bindingIndex}].later_revision_sources[${sourceIndex}]`,
				},
			);
		}
		const parsed: ScenarioGraphUpdateSource = {
			kind: "captain_graph_update_tool_call",
			captain_channel_id: "captain",
			turn_ordinal: candidate.turn_ordinal,
			call_ordinal: candidate.call_ordinal,
			tool_call_id: candidate.tool_call_id,
		};
		const key = spawnResponseKey(
			parsed.captain_channel_id,
			parsed.turn_ordinal,
			parsed.call_ordinal,
			parsed.tool_call_id,
		);
		if (seen.has(key)) {
			fail(
				"SCENARIO_SHAPE",
				"Later revision source coordinates must be globally unique.",
				{
					file: "scenario.json",
					path: `graph_bindings[${bindingIndex}].later_revision_sources[${sourceIndex}]`,
				},
			);
		}
		seen.add(key);
		previous = parsed;
		return Object.freeze(parsed);
	});
}

function parseWorkspace(value: unknown): ScenarioWorkspace {
	if (!isRecord(value) || !hasExactKeys(value, ["seed_files"]) || !arrayIsArrayIntrinsic(value.seed_files)) {
		fail("WORKSPACE_SHAPE", "workspace must contain only a seed_files array.", {
			file: "scenario.json",
			path: "workspace",
		});
	}
	if (value.seed_files.length > POLICY.max_seed_files) {
		fail("WORKSPACE_SHAPE", "workspace.seed_files exceeds its item limit.", {
			file: "scenario.json",
			path: "workspace.seed_files",
		});
	}
	const seenPaths = new Set<string>();
	const seedFiles = value.seed_files.map((seedFile, index) => {
		if (
			!isRecord(seedFile) ||
			!hasExactKeys(seedFile, ["content", "relative_path"]) ||
			!isSafeRelativePath(seedFile.relative_path) ||
			isForbiddenSeedPath(seedFile.relative_path) ||
			typeof seedFile.content !== "string" ||
			Buffer.byteLength(seedFile.content, "utf8") > POLICY.max_text_bytes ||
			containsCredentialMaterial(seedFile.content) ||
			seenPaths.has(seedFile.relative_path)
		) {
			fail("WORKSPACE_SHAPE", "Each seed file must have one unique safe relative path and bounded content.", {
				file: "scenario.json",
				path: `workspace.seed_files[${index}]`,
			});
		}
		seenPaths.add(seedFile.relative_path);
		return Object.freeze({
			relative_path: seedFile.relative_path,
			content: seedFile.content,
		});
	});
	return deepFreeze({ seed_files: seedFiles });
}

function parseActors(value: unknown): readonly ScenarioActor[] {
	if (!arrayIsArrayIntrinsic(value) || value.length < 1 || value.length > POLICY.max_actors) {
		fail("ACTOR_SHAPE", "actors must be a nonempty bounded array.", {
			file: "scenario.json",
			path: "actors",
		});
	}
	const seen = new Set<string>();
	const seenTeammateIds = new Set<string>();
	let captainCount = 0;
	const actors = value.map((actor, index): ScenarioActor => {
		if (!isRecord(actor) || !isSafeKey(actor.actor_key)) {
			fail("ACTOR_SHAPE", "Each actor must have one bounded stable actor_key.", {
				file: "scenario.json",
				path: `actors[${index}]`,
			});
		}
		if (seen.has(actor.actor_key)) {
			fail("DUPLICATE_ACTOR_KEY", "actor_key values must be unique.", {
				file: "scenario.json",
				path: `actors[${index}].actor_key`,
			});
		}
		seen.add(actor.actor_key);
		if (actor.expected_kind === "captain") {
			if (!hasExactKeys(actor, ["actor_key", "expected_kind"]) || actor.actor_key !== "captain") {
				fail("ACTOR_SHAPE", "The Captain actor has the fixed Captain key and closed shape.", {
					file: "scenario.json",
					path: `actors[${index}]`,
				});
			}
			captainCount += 1;
			return Object.freeze({ actor_key: "captain", expected_kind: "captain" });
		}
		const expectedKind = actor.expected_kind;
		if (expectedKind === "ordinary" || expectedKind === "nimbling") {
			if (!hasExactKeys(actor, ["actor_key", "expected_kind"])) {
				fail("ACTOR_SHAPE", "Ordinary and nimbling actors have a closed stable-key shape.", {
					file: "scenario.json",
					path: `actors[${index}]`,
				});
			}
			return Object.freeze({
				actor_key: actor.actor_key,
				expected_kind: expectedKind,
			});
		}
		if (actor.expected_kind === "teammate") {
			if (
				!hasExactKeys(actor, ["actor_key", "teammate_id", "expected_kind"]) ||
				!isSafeKey(actor.teammate_id)
			) {
				fail("ACTOR_SHAPE", "Teammate actors require one stable teammate_id.", {
					file: "scenario.json",
					path: `actors[${index}]`,
				});
			}
			if (seenTeammateIds.has(actor.teammate_id)) {
				fail(
					"ACTOR_SHAPE",
					"A Teammate identity may be declared by only one Scenario actor.",
					{
						file: "scenario.json",
						path: `actors[${index}].teammate_id`,
					},
				);
			}
			seenTeammateIds.add(actor.teammate_id);
			return Object.freeze({
				actor_key: actor.actor_key,
				expected_kind: "teammate",
				teammate_id: actor.teammate_id,
			});
		}
		return fail("ACTOR_SHAPE", "expected_kind is outside the closed actor union.", {
			file: "scenario.json",
			path: `actors[${index}].expected_kind`,
		});
	});
	if (captainCount !== 1) {
		fail("ACTOR_SHAPE", "Exactly one Captain actor declaration is required.", {
			file: "scenario.json",
			path: "actors",
		});
	}
	return deepFreeze(actors);
}

function parseChannels(
	value: unknown,
	actorsByKey: ReadonlyMap<string, ScenarioActor>,
	graphBindingIds: ReadonlySet<string>,
): readonly ScenarioChannel[] {
	if (!arrayIsArrayIntrinsic(value) || value.length < 1 || value.length > POLICY.max_channels) {
		fail("CHANNEL_SHAPE", "channels must be a nonempty bounded array.", {
			file: "scenario.json",
			path: "channels",
		});
	}
	const seen = new Set<string>();
	const seenGraphSelectors = new Set<string>();
	const seenSpawnSelectors = new Set<string>();
	const seenDirectTeammates = new Set<string>();
	let captainCount = 0;
	const channels = value.map((channel, index): ScenarioChannel => {
		if (!isRecord(channel) || !isSafeKey(channel.channel_id) || !isSafeKey(channel.actor_key)) {
			fail("CHANNEL_SHAPE", "Each channel requires stable bounded channel_id and actor_key fields.", {
				file: "scenario.json",
				path: `channels[${index}]`,
			});
		}
		if (seen.has(channel.channel_id)) {
			fail("DUPLICATE_CHANNEL_ID", "channel_id values must be unique.", {
				file: "scenario.json",
				path: `channels[${index}].channel_id`,
				channel_id: channel.channel_id,
			});
		}
		seen.add(channel.channel_id);
		const actor = actorsByKey.get(channel.actor_key);
		if (!actor) {
			fail("CHANNEL_REFERENCE", "channel.actor_key must reference one declared actor.", {
				file: "scenario.json",
				path: `channels[${index}].actor_key`,
				channel_id: channel.channel_id,
			});
		}
		if (channel.kind === "captain") {
			if (
				!hasExactKeys(channel, ["actor_key", "channel_id", "kind"]) ||
				channel.channel_id !== "captain" ||
				channel.actor_key !== "captain" ||
				actor.expected_kind !== "captain"
			) {
				fail("CHANNEL_SHAPE", "The Captain channel has one fixed closed declaration.", {
					file: "scenario.json",
					path: `channels[${index}]`,
				});
			}
			captainCount += 1;
			return Object.freeze({
				channel_id: "captain",
				kind: "captain",
				actor_key: "captain",
			});
		}
		if (channel.kind === "teammate_direct") {
			if (!hasExactKeys(channel, ["channel_id", "kind", "actor_key", "expected_actor_kind", "expected_teammate_id", "created_by"]) ||
				!isScenarioToolCoordinate(channel.created_by) || channel.created_by.channel_id !== "captain" || actor.expected_kind !== "teammate") {
				fail("CHANNEL_SHAPE", "A direct Teammate channel requires a Captain teammate.create coordinate and a Teammate expectation.", { file: "scenario.json", channel_id: channel.channel_id });
			}
			validateExpectedActor(channel, actor, index);
			if (seenDirectTeammates.has(actor.teammate_id)) fail("CHANNEL_REFERENCE", "One Teammate may own only one direct channel.", { file: "scenario.json", channel_id: channel.channel_id });
			seenDirectTeammates.add(actor.teammate_id);
			return deepFreeze({ channel_id: channel.channel_id, kind: "teammate_direct", actor_key: channel.actor_key, expected_actor_kind: "teammate", expected_teammate_id: actor.teammate_id, created_by: { ...channel.created_by } });
		}
		if (channel.kind === "graph_ai_node") {
			const allowed = new Set([
				"actor_key",
				"channel_id",
				"expected_actor_kind",
				"expected_teammate_id",
				"graph_binding_id",
				"graph_node_id",
				"kind",
			]);
			const hasUnknown = objectKeysIntrinsic(channel).some(
				(key) => !allowed.has(key),
			);
			if (
				hasUnknown ||
				!isSafeKey(channel.graph_binding_id) ||
				!graphBindingIds.has(channel.graph_binding_id) ||
				!isSafeKey(channel.graph_node_id)
			) {
				fail(
					"CHANNEL_SHAPE",
					"Graph AINode channel fields do not match the closed stable-node shape.",
					{
						file: "scenario.json",
						path: `channels[${index}]`,
						channel_id: channel.channel_id,
					},
				);
			}
			validateExpectedActor(channel, actor, index);
			const selector = `${channel.graph_binding_id}\u0000${channel.graph_node_id}`;
			if (seenGraphSelectors.has(selector)) {
				fail(
					"CHANNEL_REFERENCE",
					"Each graph_node_id may own only one Graph AINode Scenario channel.",
					{
						file: "scenario.json",
						path: `channels[${index}]`,
						channel_id: channel.channel_id,
					},
				);
			}
			seenGraphSelectors.add(selector);
			return deepFreeze({
				channel_id: channel.channel_id,
				kind: "graph_ai_node",
				actor_key: channel.actor_key,
				graph_binding_id: channel.graph_binding_id,
				graph_node_id: channel.graph_node_id,
				...("expected_actor_kind" in channel
					? { expected_actor_kind: actor.expected_kind }
					: {}),
				...(typeof channel.expected_teammate_id === "string"
					? { expected_teammate_id: channel.expected_teammate_id }
					: {}),
			});
		}
		if (channel.kind === "spawned_agent") {
			if (actor.expected_kind === "captain") {
				fail("CHANNEL_SHAPE", "A spawned/reused Agent channel cannot bind the Captain actor.", {
					file: "scenario.json",
					path: `channels[${index}]`,
					channel_id: channel.channel_id,
				});
			}
			const allowed = new Set([
				"actor_key",
				"channel_id",
				"expected_actor_kind",
				"expected_teammate_id",
				"kind",
				"parent_call_ordinal",
				"parent_channel_id",
				"parent_turn_ordinal",
				"same_actor_as_channel_id",
				"spawn_tool_call_id",
			]);
			const hasUnknown = objectKeysIntrinsic(channel).some((key) => !allowed.has(key));
			const reused = "same_actor_as_channel_id" in channel;
			if (
				hasUnknown ||
				!isSafeKey(channel.parent_channel_id) ||
				!isPositiveOrdinal(channel.parent_turn_ordinal) ||
				!isPositiveOrdinal(channel.parent_call_ordinal) ||
				!isSafeKey(channel.spawn_tool_call_id) ||
				(reused && !isSafeKey(channel.same_actor_as_channel_id))
			) {
				fail("CHANNEL_SHAPE", "Spawned/reused Agent channel fields do not match the closed stable-lineage union.", {
					file: "scenario.json",
					path: `channels[${index}]`,
					channel_id: channel.channel_id,
				});
			}
			validateExpectedActor(channel, actor, index);
			const selector = JSON.stringify([
				channel.parent_channel_id,
				channel.parent_turn_ordinal,
				channel.parent_call_ordinal,
				channel.spawn_tool_call_id,
			]);
			if (seenSpawnSelectors.has(selector)) {
				fail(
					"SPAWN_CALL_REFERENCE",
					"A complete parent response spawn selector may own only one Scenario channel.",
					{
						file: "scenario.json",
						path: `channels[${index}]`,
						channel_id: channel.channel_id,
					},
				);
			}
			seenSpawnSelectors.add(selector);
			return deepFreeze({
				channel_id: channel.channel_id,
				kind: "spawned_agent",
				actor_key: channel.actor_key,
				parent_channel_id: channel.parent_channel_id,
				parent_turn_ordinal: channel.parent_turn_ordinal,
				parent_call_ordinal: channel.parent_call_ordinal,
				spawn_tool_call_id: channel.spawn_tool_call_id,
				...(reused
					? { same_actor_as_channel_id: channel.same_actor_as_channel_id as string }
					: {}),
				...("expected_actor_kind" in channel
					? { expected_actor_kind: actor.expected_kind }
					: {}),
				...(typeof channel.expected_teammate_id === "string"
					? { expected_teammate_id: channel.expected_teammate_id }
					: {}),
			});
		}
		return fail("CHANNEL_SHAPE", "channel.kind is outside the closed channel union.", {
			file: "scenario.json",
			path: `channels[${index}].kind`,
			channel_id: channel.channel_id,
		});
	});
	if (captainCount !== 1) {
		fail("CHANNEL_SHAPE", "Exactly one Captain channel declaration is required.", {
			file: "scenario.json",
			path: "channels",
		});
	}
	validateChannelRelations(channels);
	for (const actorKey of actorsByKey.keys()) {
		if (!channels.some((channel) => channel.actor_key === actorKey)) {
			fail("CHANNEL_REFERENCE", "Every declared actor must be owned by at least one channel.", {
				file: "scenario.json",
				path: "actors",
			});
		}
	}
	return deepFreeze(channels);
}

function validateExpectedActor(
	channel: Readonly<Record<string, unknown>>,
	actor: ScenarioActor,
	index: number,
): void {
	const hasExpectedKind = "expected_actor_kind" in channel;
	const hasExpectedTeammate = "expected_teammate_id" in channel;
	if (actor.expected_kind === "teammate") {
		if (
			!hasExpectedKind ||
			!hasExpectedTeammate ||
			channel.expected_actor_kind !== "teammate" ||
			channel.expected_teammate_id !== actor.teammate_id
		) {
			fail("CHANNEL_SHAPE", "Teammate-backed channels must repeat the exact stable Teammate expectation.", {
				file: "scenario.json",
				path: `channels[${index}]`,
				channel_id: channel.channel_id as string,
			});
		}
		return;
	}
	if (
		hasExpectedTeammate ||
		(hasExpectedKind && channel.expected_actor_kind !== actor.expected_kind)
	) {
		fail("CHANNEL_SHAPE", "Channel actor expectations must match their declared stable actor.", {
			file: "scenario.json",
			path: `channels[${index}]`,
			channel_id: channel.channel_id as string,
		});
	}
}

function validateChannelRelations(channels: readonly ScenarioChannel[]): void {
	const byId = new Map(channels.map((channel) => [channel.channel_id, channel]));
	const indexById = new Map(
		channels.map((channel, index) => [channel.channel_id, index]),
	);
	const spawnedByActor = new Map<string, SpawnedAgentScenarioChannel[]>();
	for (const channel of channels) {
		if (channel.kind !== "spawned_agent") continue;
		const actorChannels = spawnedByActor.get(channel.actor_key) ?? [];
		actorChannels.push(channel);
		spawnedByActor.set(channel.actor_key, actorChannels);
		const parent = byId.get(channel.parent_channel_id);
		if (!parent || parent.channel_id === channel.channel_id) {
			fail("CHANNEL_REFERENCE", "Spawned channels require a distinct declared parent channel.", {
				file: "scenario.json",
				channel_id: channel.channel_id,
			});
		}
		if (channel.same_actor_as_channel_id) {
			const sameActor = byId.get(channel.same_actor_as_channel_id);
			if (
				!sameActor ||
				sameActor.kind !== "spawned_agent" ||
				sameActor.channel_id === channel.channel_id ||
				sameActor.actor_key !== channel.actor_key
			) {
				fail("CHANNEL_REFERENCE", "same_actor_as_channel_id must name a distinct spawned channel with the same actor_key.", {
					file: "scenario.json",
					channel_id: channel.channel_id,
				});
			}
		}
	}
	for (const actorChannels of spawnedByActor.values()) {
		const origins = actorChannels.filter(
			(channel) => channel.same_actor_as_channel_id === undefined,
		);
		if (origins.length !== 1) {
			const offending = origins[1] ?? actorChannels[0]!;
			fail(
				"CHANNEL_REFERENCE",
				"Spawned channels using one actor_key require exactly one origin; every later channel must declare same_actor_as_channel_id.",
				{
					file: "scenario.json",
					channel_id: offending.channel_id,
				},
			);
		}
	}

	const visiting = new Set<string>();
	const visited = new Set<string>();
	const visit = (channel: ScenarioChannel): void => {
		if (visiting.has(channel.channel_id)) {
			fail(
				"CHANNEL_CYCLE",
				"The combined parent and same-Actor channel dependency graph must be acyclic.",
				{ file: "scenario.json", channel_id: channel.channel_id },
			);
		}
		if (visited.has(channel.channel_id)) return;
		visiting.add(channel.channel_id);
		if (channel.kind === "spawned_agent") {
			visit(byId.get(channel.parent_channel_id)!);
			if (channel.same_actor_as_channel_id) {
				visit(byId.get(channel.same_actor_as_channel_id)!);
			}
		}
		visiting.delete(channel.channel_id);
		visited.add(channel.channel_id);
	};
	for (const channel of channels) visit(channel);

	for (const channel of channels) {
		if (channel.kind !== "spawned_agent") continue;
		const channelIndex = indexById.get(channel.channel_id)!;
		const parentIndex = indexById.get(channel.parent_channel_id)!;
		if (parentIndex >= channelIndex) {
			fail(
				"CHANNEL_REFERENCE",
				"parent_channel_id must name a channel declared before its spawned child.",
				{ file: "scenario.json", channel_id: channel.channel_id },
			);
		}
		if (!channel.same_actor_as_channel_id) continue;
		const sameActor = byId.get(
			channel.same_actor_as_channel_id,
		) as SpawnedAgentScenarioChannel;
		if (indexById.get(sameActor.channel_id)! >= channelIndex) {
			fail(
				"CHANNEL_REFERENCE",
				"same_actor_as_channel_id must name a prior spawned channel.",
				{ file: "scenario.json", channel_id: channel.channel_id },
			);
		}
	}
}

function parseSourceActions(value: unknown): readonly ScenarioSourceAction[] {
	if (!arrayIsArrayIntrinsic(value) || value.length < 1 || value.length > POLICY.max_actions) {
		fail("ACTION_SOURCE_SHAPE", "actions must be a nonempty bounded array.", {
			file: "scenario.json",
			path: "actions",
		});
	}
	return deepFreeze(
		value.map((action, index): ScenarioSourceAction => {
			if (!isRecord(action) || typeof action.kind !== "string") {
				fail("ACTION_SOURCE_SHAPE", "Each action must be one closed object.", {
					file: "scenario.json",
					path: `actions[${index}]`,
				});
			}
			const messageBearing = "message_entry_id" in action;
			if (
				(MESSAGE_ACTION_KINDS.has(action.kind) && !messageBearing) ||
				!hasExactKeys(action, messageBearing ? ACTION_WITH_MESSAGE_KEYS : ACTION_KEYS) ||
				!isRecord(action.target) ||
				!isRecord(action.payload) ||
				!isRecord(action.wait_for) ||
				(messageBearing && !isSafeKey(action.message_entry_id))
			) {
				fail("ACTION_SOURCE_SHAPE", "Action source fields do not match the closed message/reference shape.", {
					file: "scenario.json",
					path: `actions[${index}]`,
				});
			}
			if (messageBearing) {
				const allowedPayloadKeys =
					action.kind === "conversation.message.submit" ? ["mode"] : [];
				if (!hasExactKeys(action.payload, allowedPayloadKeys)) {
					fail("ACTION_SOURCE_PAYLOAD", "Message-bearing source actions may contain only non-text normalized payload fields.", {
						file: "scenario.json",
						path: `actions[${index}].payload`,
					});
				}
			}
			return deepFreeze({
				action_id: action.action_id as string,
				kind: action.kind,
				...(messageBearing
					? { message_entry_id: action.message_entry_id as string }
					: {}),
				target: cloneJsonRecord(action.target),
				payload: cloneJsonRecord(action.payload),
				wait_for: cloneJsonRecord(action.wait_for),
				timeout_ms: action.timeout_ms as number,
			});
		}),
	);
}

function parseLifecycleControls(
	value: unknown,
	actions: readonly ScenarioSourceAction[],
	channelsById: ReadonlyMap<string, ScenarioChannel>,
): readonly ScenarioLifecycleControl[] {
	if (
		!arrayIsArrayIntrinsic(value) ||
		value.length > POLICY.max_lifecycle_controls
	) {
		fail("LIFECYCLE_CONTROL", "lifecycle_controls must be one bounded array.", {
			file: "scenario.json",
			path: "lifecycle_controls",
		});
	}
	const seen = new Set<string>();
	let gatedControlCount = 0;
	const actionIndexById = new Map(
		actions.map((action, index) => [action.action_id, index]),
	);
	return deepFreeze(
		value.map((control, index): ScenarioLifecycleControl => {
			const gated =
				isRecord(control) &&
				("interrupt_at" in control ||
					"release_after_action_id" in control);
			if (
				!gated &&
				isRecord(control) &&
				hasExactKeys(control, [
					"after_action_id",
					"control_id",
					"kind",
					"timeout_ms",
					"wait_for",
				]) &&
				(control.kind === "server.restart" || control.kind === "server.sigkill") &&
				isSafeKey(control.control_id) &&
				!seen.has(control.control_id) &&
				isSafeKey(control.after_action_id) &&
				actionIndexById.has(control.after_action_id) &&
				isTimeout(control.timeout_ms) &&
				isRecord(control.wait_for) &&
				typeof control.wait_for.kind === "string" &&
				SAFE_RESTART_WAIT_KINDS.has(control.wait_for.kind)
			) {
				validateLifecycleWait(control.wait_for, index);
				seen.add(control.control_id);
				return deepFreeze({
					control_id: control.control_id,
					kind: control.kind,
					after_action_id: control.after_action_id,
					timeout_ms: control.timeout_ms,
					wait_for: cloneJsonRecord(control.wait_for),
				});
			}
			const interruptAt = isRecord(control) && isRecord(control.interrupt_at)
				? control.interrupt_at
				: undefined;
			const afterIndex =
				isRecord(control) && typeof control.after_action_id === "string"
					? actionIndexById.get(control.after_action_id)
					: undefined;
			const releaseIndex =
				isRecord(control) &&
				typeof control.release_after_action_id === "string"
					? actionIndexById.get(control.release_after_action_id)
					: undefined;
			const afterAction =
				afterIndex === undefined ? undefined : actions[afterIndex];
			const releaseAction =
				releaseIndex === undefined ? undefined : actions[releaseIndex];
			const targetChannel =
				interruptAt && typeof interruptAt.channel_id === "string"
					? channelsById.get(interruptAt.channel_id)
					: undefined;
			const parentChannel =
				targetChannel?.kind === "spawned_agent"
					? channelsById.get(targetChannel.parent_channel_id)
					: undefined;
			if (
				!isRecord(control) ||
				!gated ||
				++gatedControlCount > 1 ||
				!hasExactKeys(control, [
					"after_action_id",
					"control_id",
					"interrupt_at",
					"kind",
					"release_after_action_id",
					"timeout_ms",
					"wait_for",
				]) ||
				control.kind !== "server.restart" ||
				!isSafeKey(control.control_id) ||
				seen.has(control.control_id) ||
				!isSafeKey(control.after_action_id) ||
				afterAction?.kind !== "graph.run.start" ||
				!interruptAt ||
				!hasExactKeys(interruptAt, ["channel_id", "kind"]) ||
				interruptAt.kind !== "spawned_agent.before_queue_claim" ||
				!isSafeKey(interruptAt.channel_id) ||
				targetChannel?.kind !== "spawned_agent" ||
				parentChannel?.kind !== "graph_ai_node" ||
				!isSafeKey(control.release_after_action_id) ||
				releaseIndex === undefined ||
				afterIndex === undefined ||
				releaseIndex <= afterIndex ||
				releaseAction?.kind !== "conversation.message.submit" ||
				releaseAction.payload.mode !== "queue" ||
				!isExactCompletedCommandWait(releaseAction.wait_for) ||
				graphNodeNameFromTarget(releaseAction.target) !==
					parentChannel.graph_node_id ||
				!isTimeout(control.timeout_ms) ||
				!isRecord(control.wait_for) ||
				!isExactPausedWait(control.wait_for)
			) {
				fail("LIFECYCLE_CONTROL", "Only one exact spawned-Agent pre-claim restart barrier with a later parent queue release is allowed.", {
					file: "scenario.json",
					path: `lifecycle_controls[${index}]`,
				});
			}
			seen.add(control.control_id);
			return deepFreeze({
				control_id: control.control_id,
				kind: "server.restart",
				after_action_id: control.after_action_id,
				interrupt_at: deepFreeze({
					kind: "spawned_agent.before_queue_claim",
					channel_id: interruptAt.channel_id,
				}),
				release_after_action_id: control.release_after_action_id,
				timeout_ms: control.timeout_ms,
				wait_for: cloneJsonRecord(control.wait_for),
			});
		}),
	);
}

function isExactCompletedCommandWait(
	waitFor: Readonly<Record<string, unknown>>,
): boolean {
	return (
		hasExactKeys(waitFor, ["kind", "status"]) &&
		waitFor.kind === "command.result" &&
		waitFor.status === "completed"
	);
}

function validateLifecycleWait(
	waitFor: Readonly<Record<string, unknown>>,
	index: number,
): void {
	const target =
		"reference" in waitFor
			? { ref: waitFor.reference }
			: "flow_run" in waitFor
				? { ref: waitFor.flow_run }
				: undefined;
	if (!target) {
		fail("LIFECYCLE_CONTROL", "Restart waits must identify one public read-model reference.", {
			file: "scenario.json",
			path: `lifecycle_controls[${index}].wait_for`,
		});
	}
	try {
		parseWebUIActions(
			JSON.stringify({
				action_id: `restart-wait-${index + 1}`,
				kind: "ui.wait_for",
				target,
				payload: {},
				wait_for: waitFor,
				timeout_ms: 1,
			}),
		);
	} catch {
		fail("LIFECYCLE_CONTROL", "Restart wait_for must pass the normalized public action validator.", {
			file: "scenario.json",
			path: `lifecycle_controls[${index}].wait_for`,
		});
	}
}

function isExactPausedWait(
	waitFor: Readonly<Record<string, unknown>>,
): boolean {
	if (
		!hasExactKeys(waitFor, ["flow_run", "kind", "status"]) ||
		waitFor.kind !== "flow.status" ||
		waitFor.status !== "paused" ||
		!isRecord(waitFor.flow_run)
	) {
		return false;
	}
	return (
		hasExactKeys(waitFor.flow_run, ["graph_binding_id", "scope", "type"]) &&
		waitFor.flow_run.type === "flow_run" &&
		waitFor.flow_run.scope === "last_started" &&
		isSafeKey(waitFor.flow_run.graph_binding_id)
	);
}

function parseResourcePolicy(value: unknown): ScenarioResourcePolicy {
	const keys = [
		"cleanup_required",
		"external_network",
		"protected_worktree_unchanged",
		"requested_loopback_ports",
		"require_replay_resource_scope",
		...(isRecord(value) && "browser_runtime" in value
			? ["browser_runtime"]
			: []),
	];
	if (
		!isRecord(value) ||
		!hasExactKeys(value, keys) ||
		value.require_replay_resource_scope !== true ||
		value.external_network !== "deny" ||
		!Number.isSafeInteger(value.requested_loopback_ports) ||
		typeof value.requested_loopback_ports !== "number" ||
		value.requested_loopback_ports < 0 ||
		value.requested_loopback_ports > 64 ||
		value.cleanup_required !== true ||
		value.protected_worktree_unchanged !== true ||
		("browser_runtime" in value &&
			value.browser_runtime !== "project_playwright")
	) {
		fail("RESOURCE_POLICY", "resource_policy must be the closed replay-only deny/cleanup shape.", {
			file: "scenario.json",
			path: "resource_policy",
		});
	}
	return Object.freeze({
		require_replay_resource_scope: true,
		external_network: "deny",
		requested_loopback_ports: value.requested_loopback_ports,
		cleanup_required: true,
		protected_worktree_unchanged: true,
		...("browser_runtime" in value
			? { browser_runtime: "project_playwright" as const }
			: {}),
	});
}

function parseAcceptance(value: unknown): ScenarioAcceptance {
	if (
		!isRecord(value) ||
		objectKeysIntrinsic(value).length < 1 ||
		objectKeysIntrinsic(value).some((key) => !ACCEPTANCE_KEYS.includes(key as never))
	) {
		fail("ACCEPTANCE_SHAPE", "acceptance must contain only comparator-oriented requirement arrays.", {
			file: "scenario.json",
			path: "acceptance",
		});
	}
	const result: Record<string, readonly string[]> = {};
	for (const key of objectKeysIntrinsic(value)) {
		const entries = value[key];
		if (
			!arrayIsArrayIntrinsic(entries) ||
			entries.length < 1 ||
			entries.length > 256 ||
			!entries.every((entry) => typeof entry === "string" && isBoundedNonblankText(entry)) ||
			new Set(entries).size !== entries.length
		) {
			fail("ACCEPTANCE_SHAPE", "Each acceptance field must be a nonempty unique bounded string array.", {
				file: "scenario.json",
				path: `acceptance.${key}`,
			});
		}
		result[key] = Object.freeze([...entries]) as readonly string[];
	}
	return deepFreeze(result) as ScenarioAcceptance;
}

function parseConversationJsonl(
	input: string,
	channelsById: ReadonlyMap<string, ScenarioChannel>,
): readonly EntryWithLine[] {
	if (input.length === 0) {
		fail("ENTRY_LIMIT", "conversation.jsonl must contain at least one entry.", {
			file: "conversation.jsonl",
		});
	}
	const rawLines = input.split("\n");
	if (rawLines.at(-1) === "") rawLines.pop();
	if (rawLines.length < 1) {
		fail("ENTRY_LIMIT", "conversation.jsonl must contain at least one entry.", {
			file: "conversation.jsonl",
		});
	}
	if (rawLines.length > POLICY.max_entries) {
		fail("ENTRY_LIMIT", "conversation.jsonl exceeds the entry-count limit.", {
			file: "conversation.jsonl",
		});
	}
	const seenEntryIds = new Set<string>();
	const entries: EntryWithLine[] = [];
	for (let index = 0; index < rawLines.length; index += 1) {
		const line = index + 1;
		const rawLine = rawLines[index]!.endsWith("\r")
			? rawLines[index]!.slice(0, -1)
			: rawLines[index]!;
		if (!rawLine.trim()) {
			fail("BLANK_JSONL_LINE", "Blank lines are not normalized JSONL entries.", {
				file: "conversation.jsonl",
				line,
			});
		}
		if (Buffer.byteLength(rawLine, "utf8") > POLICY.max_conversation_line_bytes) {
			fail("LINE_TOO_LARGE", "The JSONL line exceeds its byte limit.", {
				file: "conversation.jsonl",
				line,
			});
		}
		const value = parseJsonText(rawLine, "conversation.jsonl", line);
		assertJsonBounds(value, "conversation.jsonl", line);
		const entry = parseConversationEntry(value, line, channelsById);
		if (seenEntryIds.has(entry.entry_id)) {
			fail("DUPLICATE_ENTRY_ID", "entry_id values must be unique within one Scenario.", {
				file: "conversation.jsonl",
				line,
				entry_id: entry.entry_id,
				channel_id: entry.channel_id,
			});
		}
		seenEntryIds.add(entry.entry_id);
		entries.push(Object.freeze({ line, entry }));
	}
	return Object.freeze(entries);
}

function parseConversationEntry(
	value: unknown,
	line: number,
	channelsById: ReadonlyMap<string, ScenarioChannel>,
): ScenarioConversationEntry {
	if (!isRecord(value)) {
		fail("ENTRY_SHAPE", "Each JSONL line must contain exactly one object.", {
			file: "conversation.jsonl",
			line,
		});
	}
	if (!isSafeKey(value.entry_id) || !isSafeKey(value.channel_id)) {
		fail("ENTRY_SHAPE", "Conversation entries require bounded stable entry_id and channel_id values.", {
			file: "conversation.jsonl",
			line,
		});
	}
	if (!channelsById.has(value.channel_id)) {
		fail("UNDECLARED_CHANNEL", "The conversation entry names an undeclared channel.", {
			file: "conversation.jsonl",
			line,
			entry_id: value.entry_id,
			channel_id: value.channel_id,
		});
	}
	if (!isPositiveOrdinal(value.turn_ordinal)) {
		fail("INVALID_ORDINAL", "turn_ordinal must be a positive safe integer.", {
			file: "conversation.jsonl",
			line,
			entry_id: value.entry_id,
			channel_id: value.channel_id,
		});
	}
	if (value.kind === "message") {
		if (
			!hasExactKeys(value, [
				"channel_id",
				"content",
				"entry_id",
				"kind",
				"role",

				"turn_ordinal",
				...(value.message_mode === undefined ? [] : ["message_mode"]),
			]) ||
			(value.message_mode !== undefined && value.message_mode !== "guide") ||
			value.role !== "user" ||
			typeof value.content !== "string" ||
			!value.content.trim()
		) {
			fail("MESSAGE_SHAPE", "Message entries use the exact user-message shape.", {
				file: "conversation.jsonl",
				line,
				entry_id: value.entry_id,
				channel_id: value.channel_id,
			});
		}
		assertTextBytes(value.content, "conversation.jsonl", line, value.entry_id, value.channel_id);
		return Object.freeze({
			entry_id: value.entry_id,
			channel_id: value.channel_id,
			turn_ordinal: value.turn_ordinal,
			kind: "message",
			...(value.message_mode === "guide" ? { message_mode: "guide" as const } : {}),
			role: "user",
			content: value.content,
		});
	}
	if (value.kind !== "model_response") {
		fail("ENTRY_SHAPE", "Conversation kind must be message or model_response.", {
			file: "conversation.jsonl",
			line,
			entry_id: value.entry_id,
			channel_id: value.channel_id,
		});
	}
	if (
		!hasExactKeys(value, [
			"call_ordinal",
			"channel_id",
			"content",
			"entry_id",
			"kind",
			"role",

			"tool_calls",
			"turn_ordinal",
			...(value.request_purpose === undefined ? [] : ["request_purpose"]),
			...(value.captured_response === undefined ? [] : ["captured_response"]),
		]) ||
		(value.request_purpose !== undefined && !isOneOf(value.request_purpose, ["conversation", "context_compaction"])) ||
		value.role !== "assistant" ||
		(value.content !== null && typeof value.content !== "string") ||
		!arrayIsArrayIntrinsic(value.tool_calls) ||
		value.tool_calls.length > POLICY.max_tool_calls_per_response
	) {
		fail("MODEL_RESPONSE_SHAPE", "Model responses use the exact normalized assistant envelope.", {
			file: "conversation.jsonl",
			line,
			entry_id: value.entry_id,
			channel_id: value.channel_id,
		});
	}
	if (!isPositiveOrdinal(value.call_ordinal)) {
		fail("INVALID_ORDINAL", "call_ordinal must be a positive safe integer.", {
			file: "conversation.jsonl",
			line,
			entry_id: value.entry_id,
			channel_id: value.channel_id,
		});
	}
	if (typeof value.content === "string") {
		assertTextBytes(
			value.content,
			"conversation.jsonl",
			line,
			value.entry_id,
			value.channel_id,
		);
	}
	if (
		(value.content === null || !value.content.trim()) &&
		value.tool_calls.length === 0
	) {
		fail(
			"EMPTY_MODEL_RESPONSE",
			"A model response requires nonblank content or at least one tool call.",
			{
				file: "conversation.jsonl",
				line,
				entry_id: value.entry_id,
				channel_id: value.channel_id,
			},
		);
	}
	const entryId = value.entry_id;
	const channelId = value.channel_id;
	const seenToolCallIds = new Set<string>();
	const toolCalls = value.tool_calls.map(
		(toolCall, toolIndex): ModelToolCall => {
			if (
				!isRecord(toolCall) ||
				!hasExactKeys(toolCall, [
					"arguments_json",
					"tool_call_id",
					"tool_id",
				]) ||
				!isSafeKey(toolCall.tool_call_id) ||
				!isSafeKey(toolCall.tool_id)
			) {
				fail(
					"TOOL_CALL_SHAPE",
					"Tool calls require exact stable IDs and one JSON arguments value.",
					{
						file: "conversation.jsonl",
						line,
						path: `tool_calls[${toolIndex}]`,
						entry_id: entryId,
						channel_id: channelId,
					},
				);
			}
			if (seenToolCallIds.has(toolCall.tool_call_id)) {
				fail(
					"DUPLICATE_TOOL_CALL_ID",
					"tool_call_id values must be unique within one model response.",
					{
						file: "conversation.jsonl",
						line,
						entry_id: entryId,
						channel_id: channelId,
					},
				);
			}
			seenToolCallIds.add(toolCall.tool_call_id);
			return deepFreeze({
				tool_call_id: toolCall.tool_call_id,
				tool_id: toolCall.tool_id,
				arguments_json: cloneJsonValue(toolCall.arguments_json),
			});
		},
	);
	const channel = channelsById.get(value.channel_id)!;
	if (channel.kind === "captain") {
		const graphCalls = toolCalls.filter((call) =>
			call.tool_id.startsWith("tool:graph."),
		);
		if (
			graphCalls.length > 1 ||
			(graphCalls.length === 1 && toolCalls.length !== 1) ||
			(graphCalls[0]?.tool_id === "tool:graph.create" &&
				!GraphSourceCreateArgsSchema.safeParse(graphCalls[0].arguments_json).success)
		) {
			fail(
				"CAPTAIN_RESPONSE_SHAPE",
				"Captain responses may use at most one exact registered Graph tool call and may not mix it with other tools.",
				{
					file: "conversation.jsonl",
					line,
					entry_id: value.entry_id,
					channel_id: value.channel_id,
				},
			);
		}
	}
	let capturedResponse: Readonly<ModelResponse> | undefined;
	if (value.captured_response !== undefined) {
		try { capturedResponse = admitCapturedModelResponse(cloneJsonValue(value.captured_response), value.content as string | null, toolCalls); }
		catch { fail("MODEL_RESPONSE_SHAPE", "Captured response must match its normalized envelope.", { file: "conversation.jsonl", line, entry_id: value.entry_id, channel_id: value.channel_id }); }
	}
	return deepFreeze({
		entry_id: value.entry_id,
		channel_id: value.channel_id,
		turn_ordinal: value.turn_ordinal,
		call_ordinal: value.call_ordinal,
		...(capturedResponse ? { captured_response: capturedResponse } : {}),
		...(value.request_purpose === undefined ? {} : { request_purpose: value.request_purpose as ScenarioRequestPurpose }),
		kind: "model_response",
		role: "assistant",
		content: value.content,
		tool_calls: toolCalls,
	});
}

function validateConversationCoordinates(entries: readonly EntryWithLine[], state: ScenarioInputState): void {
	const messageCoordinates = new Set<string>();
	const responseCoordinates = new Set<string>();
	const turnsByChannel = new Map<string, Set<number>>();
	const callsByTurn = new Map<string, Map<number, EntryWithLine>>();
	const lastEntryByChannel = new Map<string, ScenarioConversationEntry>();
	for (const entryWithLine of entries) {
		const { line, entry } = entryWithLine;
		const turns = turnsByChannel.get(entry.channel_id) ?? new Set<number>();
		turns.add(entry.turn_ordinal);
		turnsByChannel.set(entry.channel_id, turns);
		if (entry.kind === "message") {
			if (entry.message_mode === "guide") continue;
			const coordinate = `${entry.channel_id}\u0000${entry.turn_ordinal}`;
			if (messageCoordinates.has(coordinate)) {
				fail("DUPLICATE_MESSAGE_COORDINATE", "Only one user message may occupy a channel turn.", {
					file: "conversation.jsonl",
					line,
					entry_id: entry.entry_id,
					channel_id: entry.channel_id,
				});
			}
			messageCoordinates.add(coordinate);
			const prior = lastEntryByChannel.get(entry.channel_id);
			if (
				prior &&
				(entry.turn_ordinal < prior.turn_ordinal ||
					(entry.turn_ordinal === prior.turn_ordinal &&
						prior.kind === "model_response"))
			) {
				fail("MESSAGE_ORDER", "A channel message must precede that turn's responses and cannot follow a later turn.", {
					file: "conversation.jsonl",
					line,
					entry_id: entry.entry_id,
					channel_id: entry.channel_id,
				});
			}
			lastEntryByChannel.set(entry.channel_id, entry);
			continue;
		}
		const responseCoordinate = `${entry.channel_id}\u0000${entry.turn_ordinal}\u0000${entry.call_ordinal}`;
		if (responseCoordinates.has(responseCoordinate)) {
			fail("DUPLICATE_RESPONSE_COORDINATE", "Each per-channel turn/call coordinate must be unique.", {
				file: "conversation.jsonl",
				line,
				entry_id: entry.entry_id,
				channel_id: entry.channel_id,
			});
		}
		responseCoordinates.add(responseCoordinate);
		const prior = lastEntryByChannel.get(entry.channel_id);
		if (
			prior &&
			(entry.turn_ordinal < prior.turn_ordinal ||
				(entry.turn_ordinal === prior.turn_ordinal &&
					prior.kind === "model_response" &&
					entry.call_ordinal <= prior.call_ordinal))
		) {
			fail("RESPONSE_ORDER", "Responses may interleave across channels but cannot cross a later entry in the same channel.", {
				file: "conversation.jsonl",
				line,
				entry_id: entry.entry_id,
				channel_id: entry.channel_id,
			});
		}
		lastEntryByChannel.set(entry.channel_id, entry);
		const turnKey = `${entry.channel_id}\u0000${entry.turn_ordinal}`;
		const calls = callsByTurn.get(turnKey) ?? new Map<number, EntryWithLine>();
		calls.set(entry.call_ordinal, entryWithLine);
		callsByTurn.set(turnKey, calls);
	}
	for (const [channelId, turns] of turnsByChannel) {
		const ordered = [...turns].sort((left, right) => left - right);
		for (let index = 0; index < ordered.length; index += 1) {
			if (state === "strict_ready" && ordered[index] !== index + 1) {
				const offending = entries.find(
					({ entry }) =>
						entry.channel_id === channelId && entry.turn_ordinal === ordered[index],
				);
				fail("RESPONSE_COORDINATE_GAP", "Per-channel turn ordinals must start at one without gaps.", {
					file: "conversation.jsonl",
					line: offending?.line,
					entry_id: offending?.entry.entry_id,
					channel_id: channelId,
				});
			}
		}
	}
	for (const [turnKey, calls] of callsByTurn) {
		const ordered = [...calls.keys()].sort((left, right) => left - right);
		for (let index = 0; index < ordered.length; index += 1) {
			if (ordered[index] !== index + 1) {
				const first = calls.get(ordered[index]!);
				fail("RESPONSE_COORDINATE_GAP", "Per-turn call ordinals must start at one without gaps.", {
					file: "conversation.jsonl",
					line: first?.line,
					entry_id: first?.entry.entry_id,
					channel_id: turnKey.split("\u0000")[0],
				});
			}
		}
	}
}

function materializeActions(
	actions: readonly ScenarioSourceAction[],
	entries: readonly EntryWithLine[],
	channelsById: ReadonlyMap<string, ScenarioChannel>,
): WebUIActionBatch {
	const entriesById = new Map(entries.map((entry) => [entry.entry.entry_id, entry]));
	const referenceCount = new Map<string, number>();
	const lastActionTurnByChannel = new Map<string, number>();
	const materialized = actions.map((action, index) => {
		if (!action.message_entry_id) {
			return {
				action_id: action.action_id,
				kind: action.kind,
				target: action.target,
				payload: action.payload,
				wait_for: action.wait_for,
				timeout_ms: action.timeout_ms,
			};
		}
		const found = entriesById.get(action.message_entry_id);
		if (!found) {
			fail("MESSAGE_REFERENCE_MISSING", "message_entry_id must name one conversation entry.", {
				file: "scenario.json",
				path: `actions[${index}].message_entry_id`,
			});
		}
		if (found.entry.kind !== "message") {
			fail("MESSAGE_REFERENCE_KIND", "Actions may reference only user message entries, never model responses.", {
				file: "scenario.json",
				path: `actions[${index}].message_entry_id`,
				entry_id: found.entry.entry_id,
				channel_id: found.entry.channel_id,
			});
		}
		const count = (referenceCount.get(found.entry.entry_id) ?? 0) + 1;
		referenceCount.set(found.entry.entry_id, count);
		if (count > 1) {
			fail("DUPLICATE_MESSAGE_REFERENCE", "Each user message must be referenced by exactly one action.", {
				file: "scenario.json",
				path: `actions[${index}].message_entry_id`,
				entry_id: found.entry.entry_id,
				channel_id: found.entry.channel_id,
			});
		}
		validateMessageActionChannel(action, found.entry, channelsById, index);
		const priorActionTurn = lastActionTurnByChannel.get(found.entry.channel_id);
		if (
			priorActionTurn !== undefined &&
			(found.entry.turn_ordinal < priorActionTurn || found.entry.turn_ordinal === priorActionTurn && found.entry.message_mode !== "guide")
		) {
			fail(
				"MESSAGE_ORDER",
				"Message-bearing actions for one channel must reference user turns in increasing order.",
				{
					file: "scenario.json",
					path: `actions[${index}].message_entry_id`,
					entry_id: found.entry.entry_id,
					channel_id: found.entry.channel_id,
				},
			);
		}
		lastActionTurnByChannel.set(
			found.entry.channel_id,
			found.entry.turn_ordinal,
		);
		return {
			action_id: action.action_id,
			kind: action.kind,
			target: action.target,
			payload: { ...action.payload, text: found.entry.content },
			wait_for: action.wait_for,
			timeout_ms: action.timeout_ms,
		};
	});
	let normalizedActions: WebUIActionBatch;
	try {
		normalizedActions = parseWebUIActions(
			materialized.map((action) => JSON.stringify(action)).join("\n"),
		);
	} catch (error) {
		if (error instanceof WebUIActionSchemaError) {
			const diagnostic = error.diagnostics[0];
			const action = diagnostic ? actions[diagnostic.line - 1] : undefined;
			fail("ACTION_SCHEMA", diagnostic?.message ?? "The materialized action batch is invalid.", {
				file: "scenario.json",
				path: action ? `actions[${diagnostic!.line - 1}]` : "actions",
			});
		}
		throw error;
	}
	for (const { line, entry } of entries) {
		if (entry.kind === "message" && referenceCount.get(entry.entry_id) !== 1) {
			fail("UNREFERENCED_MESSAGE", "Every user message must be referenced exactly once by an action.", {
				file: "conversation.jsonl",
				line,
				entry_id: entry.entry_id,
				channel_id: entry.channel_id,
			});
		}
	}
	return normalizedActions;
}

function validateMessageActionChannel(
	action: ScenarioSourceAction,
	message: ScenarioMessageEntry,
	channelsById: ReadonlyMap<string, ScenarioChannel>,
	index: number,
): void {
	const channel = channelsById.get(message.channel_id)!;
	const ref = action.target.ref;
	if (message.message_mode === "guide") {
		if (action.kind !== "conversation.message.submit" || action.payload.mode !== "guide" || !isChannelTurnReference(ref) || ref.channel_id !== message.channel_id || ref.turn_ordinal !== message.turn_ordinal || !["captain", "teammate_direct"].includes(channel.kind)) fail("MESSAGE_CHANNEL_MISMATCH", "Guide must target its exact graph-free conversation Turn.", { file: "scenario.json", entry_id: message.entry_id });
		return;
	}
	if (channel.kind === "teammate_direct" || channel.kind === "captain" && action.kind === "conversation.message.submit") {
		if (action.kind !== "conversation.message.submit" || action.payload.mode !== "queue" || !isChannelConversationReference(ref) || ref.channel_id !== message.channel_id) fail("MESSAGE_CHANNEL_MISMATCH", "A direct message must name its Teammate channel.", { file: "scenario.json", entry_id: message.entry_id });
		return;
	}
	if (channel.kind === "captain" && action.kind !== "captain.prompt.submit") {
		fail("MESSAGE_CHANNEL_MISMATCH", "The message channel is incompatible with its action kind.", {
			file: "scenario.json",
			path: `actions[${index}].message_entry_id`,
			entry_id: message.entry_id,
			channel_id: message.channel_id,
		});
	}
	if (channel.kind === "captain") return;
	if (action.kind === "captain.prompt.submit") {
		fail("MESSAGE_CHANNEL_MISMATCH", "Only Captain-channel messages may use captain.prompt.submit.", {
			file: "scenario.json",
			path: `actions[${index}].message_entry_id`,
			entry_id: message.entry_id,
			channel_id: message.channel_id,
		});
	}
	const expectedGraphNode = graphNodeForChannel(channel, channelsById);
	const targetNode = graphNodeNameFromTarget(action.target);
	if (!expectedGraphNode || targetNode !== expectedGraphNode) {
		fail("MESSAGE_CHANNEL_MISMATCH", "The action target must expose the Graph node that owns the declared message channel.", {
			file: "scenario.json",
			path: `actions[${index}].target`,
			entry_id: message.entry_id,
			channel_id: message.channel_id,
		});
	}
}

function graphNodeForChannel(
	channel: ScenarioChannel,
	channelsById: ReadonlyMap<string, ScenarioChannel>,
): string | undefined {
	let current: ScenarioChannel | undefined = channel;
	while (current?.kind === "spawned_agent") {
		current = channelsById.get(current.parent_channel_id);
	}
	return current?.kind === "graph_ai_node" ? current.graph_node_id : undefined;
}

function graphNodeNameFromTarget(target: Readonly<Record<string, unknown>>): string | undefined {
	if (!isRecord(target.ref)) return undefined;
	let reference: unknown = target.ref;
	if (isRecord(reference) && reference.type === "conversation") reference = reference.actor;
	if (isRecord(reference) && reference.type === "actor") reference = reference.node;
	if (isRecord(reference) && reference.type === "pending_input") reference = reference.node;
	return isRecord(reference) && reference.type === "graph_node" && typeof reference.name === "string"
		? reference.name
		: undefined;
}

function validateSpawnReferences(
	channels: readonly ScenarioChannel[],
	entries: readonly EntryWithLine[],
	state: ScenarioInputState,
): void {
	const calls = new Map<string, string>();
	for (const { entry } of entries) {
		if (entry.kind !== "model_response") continue;
		for (const call of entry.tool_calls) {
			calls.set(
				spawnResponseKey(
					entry.channel_id,
					entry.turn_ordinal,
					entry.call_ordinal,
					call.tool_call_id,
				),
				call.tool_id,
			);
		}
	}
	for (const channel of channels) {
		if (channel.kind !== "spawned_agent") continue;
		const toolId = calls.get(
			spawnResponseKey(
				channel.parent_channel_id,
				channel.parent_turn_ordinal,
				channel.parent_call_ordinal,
				channel.spawn_tool_call_id,
			),
		);
		if (toolId !== "tool:agent.spawn") {
			if (state !== "strict_ready" && !entries.some(({ entry }) => entry.kind === "model_response" && entry.channel_id === channel.parent_channel_id && entry.turn_ordinal === channel.parent_turn_ordinal && entry.call_ordinal === channel.parent_call_ordinal)) continue;
			fail("SPAWN_CALL_REFERENCE", "The complete parent response coordinate and spawn_tool_call_id must name one real tool:agent.spawn call.", {
				file: "scenario.json",
				channel_id: channel.channel_id,
			});
		}
	}
}

function spawnResponseKey(
	channelId: string,
	turnOrdinal: number,
	callOrdinal: number,
	toolCallId: string,
): string {
	return `${channelId}\u0000${turnOrdinal}\u0000${callOrdinal}\u0000${toolCallId}`;
}

function validateAuthoredChannelBasis(
	scenario: ScenarioDefinition,
	entries: readonly EntryWithLine[],
): void {
	if (scenario.input_state === "design_seed") return;
	if (
		scenario.input_state === "strict_ready" &&
		!entries.some(({ entry }) => entry.kind === "model_response")
	) {
		return;
	}
	const calls = new Map<string, ModelToolCall>();
	for (const { entry } of entries) {
		if (entry.kind !== "model_response" || entry.channel_id !== "captain")
			continue;
		for (const call of entry.tool_calls) {
			calls.set(
				spawnResponseKey(
					entry.channel_id,
					entry.turn_ordinal,
					entry.call_ordinal,
					call.tool_call_id,
				),
				call,
			);
		}
	}
	const nodesByBinding = new Map<string, ReadonlySet<string>>();
	const hasSourceResponse = (channelId: string, turn: number, call: number) => entries.some(({ entry }) => entry.kind === "model_response" && entry.channel_id === channelId && entry.turn_ordinal === turn && entry.call_ordinal === call);
	for (const channel of scenario.channels) {
		if (channel.kind !== "teammate_direct") continue;
		const source = channel.created_by;
		const call = calls.get(spawnResponseKey(source.channel_id, source.turn_ordinal, source.call_ordinal, source.tool_call_id));
		if (scenario.input_state !== "strict_ready" && !hasSourceResponse(source.channel_id, source.turn_ordinal, source.call_ordinal)) continue;
		if (call?.tool_id !== "tool:teammate.create") fail("CHANNEL_REFERENCE", "Direct Teammate source must name an exact Captain teammate.create response call.", { file: "scenario.json", channel_id: channel.channel_id });
	}
	for (const binding of scenario.graph_bindings) {
		if (scenario.input_state !== "strict_ready" && !hasSourceResponse(binding.source.captain_channel_id, binding.source.turn_ordinal, binding.source.call_ordinal)) continue;
		const call = calls.get(
			spawnResponseKey(
				binding.source.captain_channel_id,
				binding.source.turn_ordinal,
				binding.source.call_ordinal,
				binding.source.tool_call_id,
			),
		);
		let created: AuthoredGraph | undefined;
		if (binding.source.kind === "captain_graph_create_rejected_then_update") {
			const source = binding.source.rejected_create;
			const rejected = calls.get(spawnResponseKey(source.captain_channel_id, source.turn_ordinal, source.call_ordinal, source.tool_call_id));
			const captured = (coordinate: { turn_ordinal: number; call_ordinal: number }) => entries.some(({ entry }) => entry.kind === "model_response" && entry.channel_id === "captain" && entry.turn_ordinal === coordinate.turn_ordinal && entry.call_ordinal === coordinate.call_ordinal && entry.captured_response !== undefined);
			const candidate = GraphSourceCreateArgsSchema.safeParse(rejected?.arguments_json);
			if (call?.tool_id !== "tool:graph.update" || rejected?.tool_id !== "tool:graph.create" || !candidate.success || !captured(source) || !captured(binding.source))
				fail("CHANNEL_REFERENCE", "Graph repair requires two captured adjacent Captain create/update calls.", { file: "scenario.json", path: "graph_bindings" });
			created = authoredGraph(call.arguments_json, { aiNodeIds: [], nodeIds: new Set(), source: candidate.data.source });
		} else {
			if (call?.tool_id !== "tool:graph.create") fail("CHANNEL_REFERENCE", "Each Graph binding must name one exact Captain tool:graph.create response call.", { file: "scenario.json", path: "graph_bindings" });
			created = authoredGraph(call.arguments_json, undefined);
		}
		if (!created) {
			fail(
				"CHANNEL_REFERENCE",
				"The bound Captain graph.create call must carry one strict authored revision.",
				{ file: "scenario.json", path: "graph_bindings" },
			);
		}
		let previous = created;
		const nodeIds = new Set(created.aiNodeIds);
		for (const source of binding.later_revision_sources ?? []) {
			if (scenario.input_state !== "strict_ready" && !hasSourceResponse(source.captain_channel_id, source.turn_ordinal, source.call_ordinal)) continue;
			const updateCall = calls.get(
				spawnResponseKey(
					source.captain_channel_id,
					source.turn_ordinal,
					source.call_ordinal,
					source.tool_call_id,
				),
			);
			if (updateCall?.tool_id !== "tool:graph.update") {
				fail(
					"CHANNEL_REFERENCE",
					"Each later revision source must name one exact Captain tool:graph.update response call.",
					{ file: "scenario.json", path: "graph_bindings" },
				);
			}
			const updated = authoredGraph(updateCall.arguments_json, previous);
			if (!updated) {
				fail(
					"CHANNEL_REFERENCE",
					"The declared Captain graph.update call must carry one strict authored revision.",
					{ file: "scenario.json", path: "graph_bindings" },
				);
			}
			previous = updated;
			for (const id of updated.aiNodeIds) nodeIds.add(id);
		}
		nodesByBinding.set(binding.binding_id, nodeIds);
	}
	for (const channel of scenario.channels) {
		if (
			channel.kind === "graph_ai_node" &&
			(scenario.input_state === "strict_ready" || nodesByBinding.has(channel.graph_binding_id)) &&
			!nodesByBinding.get(channel.graph_binding_id)?.has(channel.graph_node_id)
		) {
			fail(
				"CHANNEL_REFERENCE",
				"Each Graph channel must name an AINode in its exact declared Captain graph revision.",
				{
					file: "scenario.json",
					channel_id: channel.channel_id,
				},
			);
		}
	}
}

function validateStateAdmission(
	scenario: ScenarioDefinition,
	entries: readonly EntryWithLine[],
): void {
	const messages = entries.filter(({ entry }) => entry.kind === "message");
	const responses = entries.filter(({ entry }) => entry.kind === "model_response");
	if (scenario.input_state === "design_seed") {
		const valid =
			scenario.actors[0]?.expected_kind === "captain" &&
			scenario.channels[0]?.kind === "captain" &&
			scenario.actions[0]?.kind === "session.create" &&
			scenario.actions[1]?.kind === "captain.prompt.submit" &&
			isCurrentSessionTarget(scenario.actions[1]?.target) &&
			messages[0]?.entry.kind === "message" &&
			messages[0].entry.channel_id === "captain" &&
			messages[0].entry.turn_ordinal === 1 &&
			responses.length === 0;
		if (!valid) {
			fail("DESIGN_SEED_ADMISSION", "design_seed requires Session-create, the first Captain prompt/message, and no model responses; future actions and channels remain declarations.", {
				file: "scenario.json",
			});
		}
		return;
	}
	if (scenario.input_state !== "strict_ready") return;
	if (responses.length === 0) {
		fail("STRICT_READY_RESPONSE_REQUIRED", "strict_ready requires at least one model response.", {
			file: "scenario.json",
		});
	}
	const responseEntries = responses.map(({ entry }) => entry as ScenarioModelResponseEntry);
	for (const { line, entry } of messages) {
		if (
			entry.kind === "message" &&
			!responseEntries.some(
				(response) =>
					response.channel_id === entry.channel_id &&
					response.turn_ordinal === entry.turn_ordinal,
			)
		) {
			fail("STRICT_READY_UNRESOLVED_MESSAGE", "strict_ready cannot retain a user turn with no response.", {
				file: "conversation.jsonl",
				line,
				entry_id: entry.entry_id,
				channel_id: entry.channel_id,
			});
		}
	}
}

function isCurrentSessionTarget(
	target: Readonly<Record<string, unknown>> | undefined,
): boolean {
	return (
		isRecord(target) &&
		hasExactKeys(target, ["ref"]) &&
		isRecord(target.ref) &&
		hasExactKeys(target.ref, ["scope", "type"]) &&
		target.ref.type === "session" &&
		target.ref.scope === "current"
	);
}

function mapModelResponse(entry: ScenarioModelResponseEntry): ScenarioMappedModelResponse {
	const response = entry.captured_response ?? deepFreeze({
		status: "completed",
		...(typeof entry.content === "string"
			? { assistant_text: entry.content }
			: {}),
		tool_calls: entry.tool_calls.map((toolCall) => deepFreeze({
			tool_call_id: toolCall.tool_call_id,
			tool_id: toolCall.tool_id,
			arguments_json: cloneJsonValue(toolCall.arguments_json),
		})),
		stop_reason: entry.tool_calls.length > 0 ? "tool_calls" : "stop",
	}) as Readonly<ModelResponse>;
	return deepFreeze({
		entry_id: entry.entry_id,
		channel_id: entry.channel_id,
		turn_ordinal: entry.turn_ordinal,
		call_ordinal: entry.call_ordinal,
		...(entry.request_purpose ? { request_purpose: entry.request_purpose } : {}),
		response,
	});
}

function parseJsonText(
	text: string,
	file: "scenario.json" | "conversation.jsonl",
	line?: number,
): unknown {
	if (jsonNestingExceeds(text, POLICY.max_json_depth)) {
		fail("JSON_NESTING_LIMIT", "The JSON value exceeds the absolute nesting limit.", {
			file,
			line,
		});
	}
	if (hasDuplicateJsonMemberName(text)) {
		fail("DUPLICATE_JSON_KEY", "The JSON object contains a duplicate decoded member name.", {
			file,
			line,
		});
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		fail("INVALID_JSON", "The input is not valid JSON.", { file, line });
	}
}

function assertJsonBounds(
	value: unknown,
	file: "scenario.json" | "conversation.jsonl",
	line?: number,
): void {
	let nodes = 0;
	const visit = (current: unknown): void => {
		nodes += 1;
		if (nodes > POLICY.max_json_nodes) {
			fail("JSON_NODE_LIMIT", "The JSON value exceeds the structural node limit.", {
				file,
				line,
			});
		}
		if (typeof current === "string") {
			if (Buffer.byteLength(current, "utf8") > POLICY.max_text_bytes) {
				fail("TEXT_TOO_LARGE", "A JSON string exceeds the bounded text limit.", {
					file,
					line,
				});
			}
			return;
		}
		if (arrayIsArrayIntrinsic(current)) {
			for (const child of current) visit(child);
			return;
		}
		if (isRecord(current)) {
			for (const [key, child] of objectEntriesIntrinsic(current)) {
				if (Buffer.byteLength(key, "utf8") > 256) {
					fail("TEXT_TOO_LARGE", "A JSON member name exceeds the key limit.", {
						file,
						line,
					});
				}
				visit(child);
			}
		}
	};
	visit(value);
}

function assertFileByteLimit(
	text: string,
	file: "scenario.json" | "conversation.jsonl",
	maximum: number,
): void {
	if (Buffer.byteLength(text, "utf8") > maximum) {
		fail("FILE_TOO_LARGE", "The normalized input file exceeds its byte limit.", {
			file,
		});
	}
}

function assertTextBytes(
	value: string,
	file: "scenario.json" | "conversation.jsonl",
	line?: number,
	entryId?: string,
	channelId?: string,
): void {
	if (Buffer.byteLength(value, "utf8") > POLICY.max_text_bytes) {
		fail("TEXT_TOO_LARGE", "The text exceeds the bounded UTF-8 byte limit.", {
			file,
			line,
			entry_id: entryId,
			channel_id: channelId,
		});
	}
}

function requireText(
	value: unknown,
	path: string,
	file: "scenario.json" | "conversation.jsonl",
): string {
	if (typeof value !== "string" || !value.trim()) {
		fail("SCENARIO_SHAPE", `${path} must be nonblank text.`, { file, path });
	}
	assertTextBytes(value, file);
	return value;
}

function cloneJsonRecord(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	return cloneJsonValue(value) as Readonly<Record<string, unknown>>;
}

function cloneJsonValue(value: unknown): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return value;
	}
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (arrayIsArrayIntrinsic(value)) {
		return deepFreeze(value.map((entry) => cloneJsonValue(entry)));
	}
	if (isRecord(value)) {
		const output = Object.create(null) as Record<string, JsonValue>;
		for (const [key, child] of objectEntriesIntrinsic(value)) output[key] = cloneJsonValue(child);
		return deepFreeze(output);
	}
	fail("ENTRY_SHAPE", "The value is not JSON-safe data.");
}

type DirectSnapshotBudget = { nodes: number };
type DirectSnapshotOptions = Readonly<{ max_text_bytes?: number }>;

function snapshotPlainJson(
	value: unknown,
	path: string,
	options: DirectSnapshotOptions = {},
	depth = 0,
	budget: DirectSnapshotBudget = { nodes: 0 },
): JsonValue {
	if (depth > POLICY.max_json_depth) {
		fail("UNSAFE_DIRECT_INPUT", `Direct input exceeds the nesting limit at ${path}.`);
	}
	budget.nodes += 1;
	if (budget.nodes > POLICY.max_json_nodes) {
		fail("UNSAFE_DIRECT_INPUT", `Direct input exceeds the structural limit at ${path}.`);
	}
	if (nodeUtilTypes.isProxy(value)) {
		fail("UNSAFE_DIRECT_INPUT", `Proxy input is forbidden at ${path}.`);
	}
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (
			Buffer.byteLength(value, "utf8") >
			(options.max_text_bytes ?? POLICY.max_text_bytes)
		) {
			fail("UNSAFE_DIRECT_INPUT", `Direct text exceeds the byte limit at ${path}.`);
		}
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) fail("UNSAFE_DIRECT_INPUT", `Non-finite number at ${path}.`);
		return value;
	}
	if (typeof value !== "object") {
		fail("UNSAFE_DIRECT_INPUT", `Non-JSON direct input at ${path}.`);
	}
	if (arrayIsArrayIntrinsic(value)) {
		if (value.length > POLICY.max_json_nodes) {
			fail("UNSAFE_DIRECT_INPUT", `Direct array exceeds the item limit at ${path}.`);
		}
		if (objectGetPrototypeOfIntrinsic(value) !== Array.prototype) {
			fail("UNSAFE_DIRECT_INPUT", `Non-plain array at ${path}.`);
		}
			const descriptors = objectGetOwnPropertyDescriptorsIntrinsic(value);
			const ownKeys = reflectOwnKeysIntrinsic(descriptors);
		if (ownKeys.some((key) => typeof key === "symbol")) {
			fail("UNSAFE_DIRECT_INPUT", `Symbol data is forbidden at ${path}.`);
		}
			const lengthDescriptor = objectGetOwnPropertyDescriptorIntrinsic(value, "length");
		if (!lengthDescriptor || !("value" in lengthDescriptor)) {
			fail("UNSAFE_DIRECT_INPUT", `Invalid array descriptor at ${path}.`);
		}
		const length = lengthDescriptor.value as number;
		const output: JsonValue[] = [];
		for (let index = 0; index < length; index += 1) {
			const descriptor = descriptors[String(index)];
			if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
				fail("UNSAFE_DIRECT_INPUT", `Sparse or accessor array data at ${path}[${index}].`);
			}
			output.push(
				snapshotPlainJson(
					descriptor.value,
					`${path}[${index}]`,
					options,
					depth + 1,
					budget,
				),
			);
		}
		const allowedKeys = new Set(["length", ...output.map((_, index) => String(index))]);
		if (objectKeysIntrinsic(descriptors).some((key) => !allowedKeys.has(key))) {
			fail("UNSAFE_DIRECT_INPUT", `Extra array properties are forbidden at ${path}.`);
		}
		return output;
	}
	const prototype = objectGetPrototypeOfIntrinsic(value);
	if (prototype !== Object.prototype && prototype !== null) {
		fail("UNSAFE_DIRECT_INPUT", `Non-plain object at ${path}.`);
	}
	const descriptors = objectGetOwnPropertyDescriptorsIntrinsic(value);
	if (reflectOwnKeysIntrinsic(descriptors).some((key) => typeof key === "symbol")) {
		fail("UNSAFE_DIRECT_INPUT", `Symbol data is forbidden at ${path}.`);
	}
	const output = Object.create(null) as Record<string, JsonValue>;
	for (const [key, descriptor] of objectEntriesIntrinsic(descriptors)) {
		if (Buffer.byteLength(key, "utf8") > 256) {
			fail("UNSAFE_DIRECT_INPUT", `Direct member name exceeds the key limit at ${path}.`);
		}
		if (!("value" in descriptor) || descriptor.enumerable !== true) {
			fail("UNSAFE_DIRECT_INPUT", `Accessor or hidden data is forbidden at ${path}.${key}.`);
		}
		if (descriptor.value === undefined) continue;
		output[key] = snapshotPlainJson(
			descriptor.value,
			`${path}.${key}`,
			options,
			depth + 1,
			budget,
		);
	}
	return output;
}

function normalizeAuthoringModelRequest(
	callerData: unknown,
): Readonly<Record<string, JsonValue>> {
	try {
		const requestDescriptor = objectGetOwnPropertyDescriptorIntrinsic(
			callerData as object,
			"actual_request",
		);
		if (!requestDescriptor || !("value" in requestDescriptor)) {
			throw new Error("Missing actual ModelRequest data property.");
		}
		const originalRequest = requestDescriptor.value;
		const textRedactionPlans =
			collectAuthoringTextRedactionPlans(originalRequest);
		const normalizedSnapshot = snapshotPlainJson(
			originalRequest,
			"$normalized_actual_request",
			{ max_text_bytes: POLICY.max_handoff_bytes },
		);
		if (!isRecord(normalizedSnapshot)) {
			throw new Error("Normalized ModelRequest is not an object.");
		}
		validateModelRequestSnapshot(normalizedSnapshot, {
			allowed_oversized_input_text_indices:
				textRedactionPlans.allowed_oversized_input_text_indices,
			allowed_oversized_tool_result_model_text_indices: new Set([
				...textRedactionPlans.allowed_oversized_graph_inspect_model_text_indices,
			]),
		});
		redactDuplicatedFileReadStructuredPreviews(
			normalizedSnapshot,
			textRedactionPlans.deduplicated_file_read_preview_indices,
		);
		redactAuthoringTextPositions(
			normalizedSnapshot,
			textRedactionPlans.by_input_index,
		);
		const publicSnapshot = snapshotPlainJson(
			normalizedSnapshot,
			"$public_actual_request",
			{ max_text_bytes: POLICY.max_handoff_bytes },
		);
		if (!isRecord(publicSnapshot)) {
			throw new Error("Public ModelRequest is not an object.");
		}
		assertPublicAuthoringTextBounds(
			publicSnapshot,
			textRedactionPlans.allowed_oversized_graph_inspect_model_text_indices,
			textRedactionPlans.allowed_oversized_runtime_history_text_indices,
		);
		return validateModelRequestSnapshot(publicSnapshot, {
			allowed_oversized_input_text_indices:
				textRedactionPlans.allowed_oversized_runtime_history_text_indices,
			allowed_oversized_tool_result_model_text_indices:
				textRedactionPlans.allowed_oversized_graph_inspect_model_text_indices,
		});
	} catch {
		failAuthoringShape(
			"The actual ModelRequest could not be normalized and safely snapshotted.",
		);
	}
}

type AuthoringTextReplacement = Readonly<{
	start: number;
	end: number;
	replacement: string;
}>;

type AuthoringTextRedactionPlan = Readonly<{
	source_text: string;
	replacements: readonly AuthoringTextReplacement[];
}>;

type AuthoringTextRedactionPlans = Readonly<{
	by_input_index: ReadonlyMap<number, AuthoringTextRedactionPlan>;
	allowed_oversized_input_text_indices: ReadonlySet<number>;
	allowed_oversized_graph_inspect_model_text_indices: ReadonlySet<number>;
	allowed_oversized_runtime_history_text_indices: ReadonlySet<number>;
	deduplicated_file_read_preview_indices: ReadonlySet<number>;
}>;

const DUPLICATE_FILE_READ_PREVIEW_REDACTION =
	"[REDACTED: duplicate File-read preview retained in Model text]" as const;
const DUPLICATE_AGENT_SPAWN_STRUCTURED_REDACTION =
	"[REDACTED: duplicate Agent-spawn structured result retained in typed data]" as const;
const DUPLICATE_FILE_MUTATION_STRUCTURED_REDACTION =
	"[REDACTED: duplicate File-write/update structured result retained in typed data]" as const;
const DUPLICATE_SHELL_STRUCTURED_REDACTION =
	"[REDACTED: duplicate Shell structured result retained in typed data]" as const;
const DUPLICATE_GRAPH_INSPECT_RENDERING_REDACTION =
	"[REDACTED: duplicate Graph-inspect structured/modelText rendering retained in typed data]" as const;

function collectAuthoringTextRedactionPlans(
	request: unknown,
): AuthoringTextRedactionPlans {
	const plansByIndex = new Map<number, AuthoringTextRedactionPlan>();
	const allowedOversizedInputTextIndices = new Set<number>();
	const allowedOversizedGraphInspectModelTextIndices = new Set<number>();
	const allowedOversizedRuntimeHistoryTextIndices = new Set<number>();
	const deduplicatedFileReadPreviewIndices = new Set<number>();
	if (!isRecord(request) || !arrayIsArrayIntrinsic(request.input)) {
		failAuthoringShape(
			"The actual ModelRequest lacks private whole-request normalization authority.",
		);
	}
	const requestAuthority = getModelRequestRecordingNormalizationAuthority(
		request as unknown as ModelRequest,
	);
	if (!requestAuthority) {
		failAuthoringShape(
			"The actual ModelRequest lacks private whole-request normalization authority.",
		);
	}
	for (const [index, candidate] of request.input.entries()) {
		if (!isRecord(candidate) || typeof candidate.text !== "string") continue;
		const replacements: AuthoringTextReplacement[] = [];
		const authority = getModelInputRecordingNormalizationAuthority(
			candidate as ModelInputItem,
		);
		if (requestAuthority.source === "llm_context_builder" &&
			isQualifiedOversizedRuntimeHistory(candidate, authority)) {
			allowedOversizedInputTextIndices.add(index);
			allowedOversizedRuntimeHistoryTextIndices.add(index);
		}
		for (const span of authority?.text_spans ?? []) {
			replacements.push({
				start: span.start,
				end: span.end,
				replacement: REDACTED,
			});
		}
		const structuredReplacement = renderedStructuredToolResultReplacement(
			candidate,
			index,
			authority,
		);
		if (structuredReplacement) {
			replacements.push(...structuredReplacement.text_replacements);
			if (structuredReplacement.deduplicates_file_read_preview) {
				deduplicatedFileReadPreviewIndices.add(index);
			}
			if (
				structuredReplacement.deduplicates_file_read_preview ||
				structuredReplacement.deduplicates_agent_spawn_structured ||
				structuredReplacement.deduplicates_shell_structured ||
				structuredReplacement.deduplicates_file_mutation_structured ||
				structuredReplacement.deduplicates_graph_inspect_rendering
			) {
				allowedOversizedInputTextIndices.add(index);
			}
			if (structuredReplacement.deduplicates_graph_inspect_rendering) {
				allowedOversizedGraphInspectModelTextIndices.add(index);
			}
		}
		const provenanceReplacement = typedProvenanceTextReplacement(candidate);
		if (provenanceReplacement) replacements.push(provenanceReplacement);
		if (replacements.length === 0) continue;
		const ordered = [...replacements].sort(
			(left, right) => left.start - right.start || left.end - right.end,
		);
		for (let replacementIndex = 0; replacementIndex < ordered.length; replacementIndex += 1) {
			const replacement = ordered[replacementIndex]!;
			if (
				!Number.isSafeInteger(replacement.start) ||
				!Number.isSafeInteger(replacement.end) ||
				replacement.start < 0 ||
				replacement.end <= replacement.start ||
				replacement.end > candidate.text.length ||
				(replacementIndex > 0 &&
					replacement.start < ordered[replacementIndex - 1]!.end)
			) {
				failAuthoringShape(
					`ModelRequest.input[${index}] has overlapping or invalid structural redaction authority.`,
				);
			}
		}
		plansByIndex.set(index, {
			source_text: candidate.text,
			replacements: ordered,
		});
	}
	return {
		by_input_index: plansByIndex,
		allowed_oversized_input_text_indices:
			allowedOversizedInputTextIndices,
		allowed_oversized_graph_inspect_model_text_indices:
			allowedOversizedGraphInspectModelTextIndices,
		allowed_oversized_runtime_history_text_indices:
			allowedOversizedRuntimeHistoryTextIndices,
		deduplicated_file_read_preview_indices: deduplicatedFileReadPreviewIndices,
	};
}

function isQualifiedOversizedRuntimeHistory(
	item: Readonly<Record<string, unknown>>,
	authority: InternalRecordingNormalizationAuthority | undefined,
): boolean {
	if (
		!hasExactKeys(item, ["kind", "role_hint", "layer", "title", "text", "provenance", "priority"]) ||
		item.kind !== "history" || item.layer !== "owning_actor_history" || item.priority !== FIXED_AI_NODE_CONTEXT_LAYER_ORDER.indexOf("owning_actor_history") + 1 ||
		typeof item.text !== "string" || !isRecord(item.provenance) ||
		Buffer.byteLength(item.text, "utf8") <= POLICY.max_text_bytes ||
		Buffer.byteLength(item.text, "utf8") > POLICY.max_handoff_bytes
	) return false;
	const text = item.text;
	if (item.title === ACTOR_HISTORY_PROMPT([]).title) {
		return item.role_hint === "developer" &&
			hasExactKeys(item.provenance, ["component"]) && item.provenance.component === "llm-context" &&
			authority?.source === "llm_context_builder" && item.text.startsWith("Turn ") &&
			authority.text_spans.some((span) => span.rule_id === "rendered_runtime_reference" &&
				span.start === "Turn ".length && text.slice(span.end).startsWith(" ["));
	}
	// Teammate history has no rendered identity spans. Its immutable whole-request
	// authority binds both the storage-produced text and the exact item object;
	// require the current closed storage envelope as well, never only its title.
	if (item.title !== TEAMMATE_HISTORY_PROMPT("").title || item.role_hint !== "user" ||
		!hasExactKeys(item.provenance, ["component", "ref"]) || item.provenance.component !== "storage" ||
		!isBoundedRequestText(item.provenance.ref, true)) return false;
	const prefix = TEAMMATE_HISTORY_PROMPT("").text;
	if (!item.text.startsWith(prefix)) return false;
	const encodedHistory = item.text.slice(prefix.length);
	if (jsonNestingExceeds(encodedHistory, POLICY.max_json_depth) || hasDuplicateJsonMemberName(encodedHistory)) return false;
	try {
		const history: unknown = JSON.parse(encodedHistory);
		return arrayIsArrayIntrinsic(history) && history.length > 0 && history.every((entry) =>
			isRecord(entry) && hasExactKeys(entry, ["role", "text"]) &&
			isOneOf(entry.role, ["user", "assistant", "tool", "system", "input"]) &&
			typeof entry.text === "string" && entry.text.length > 0,
		);
	} catch { return false; }
}

function isBuilderToolResultLikeItem(
	item: Readonly<Record<string, unknown>>,
): boolean {
	return (
		item.kind === "tool_result" &&
		item.role_hint === "tool" &&
		item.layer === "owning_actor_history" &&
		isRecord(item.tool_result) &&
		typeof item.tool_result.toolId === "string" &&
		isRecord(item.provenance) &&
		item.provenance.component === "llm-context"
	);
}

function renderedStructuredToolResultReplacement(
	item: Readonly<Record<string, unknown>>,
	inputIndex: number,
	authority: InternalRecordingNormalizationAuthority | undefined,
):
	| Readonly<{
			text_replacements: readonly AuthoringTextReplacement[];
			deduplicates_file_read_preview: boolean;
			deduplicates_agent_spawn_structured: boolean;
			deduplicates_shell_structured: boolean;
			deduplicates_file_mutation_structured: boolean;
			deduplicates_graph_inspect_rendering: boolean;
	  }>
	| undefined {
	if (!isRecord(item.tool_result)) return undefined;
	if (typeof item.text !== "string") {
		failAuthoringShape(
			`ModelRequest.input[${inputIndex}] lacks builder-rendered tool-result text.`,
		);
	}
	const followup = item.tool_result;
	const hasStructured = objectHasOwnIntrinsic(followup, "structured");
	// Behavioral Introspection renders its readable model text once. Its typed
	// payload is still present and covered by the exact builder correlation.
	const rendersIntrospectionText = isRecord(followup.structured) &&
		followup.structured.kind === "introspection.result" &&
		followup.modelText !== undefined;
	const rendersStructured = hasStructured && Boolean(followup.structured) && !rendersIntrospectionText;
	const requiresExactBuilderCorrelation = isBuilderToolResultLikeItem(item);
	if (!rendersStructured && !requiresExactBuilderCorrelation) return undefined;
	const renderedStructuredLineCount = countLinesBeginningWith(
		item.text,
		"Structured:",
	);
	if (renderedStructuredLineCount !== (rendersStructured ? 1 : 0)) {
		failAuthoringShape(
			`ModelRequest.input[${inputIndex}] must contain exactly the builder-authorized Structured line count for its typed tool result.`,
		);
	}
	const structuredJson = rendersStructured
		? JSON.stringify(followup.structured)
		: undefined;
	if (rendersStructured && typeof structuredJson !== "string") {
		failAuthoringShape(
			`ModelRequest.input[${inputIndex}].tool_result.structured is not renderable JSON.`,
		);
	}
	const lines = [`Tool: ${String(followup.toolId)}`];
	if (followup.toolCallId) lines.push(`Tool call id: ${String(followup.toolCallId)}`);
	lines.push(`ok: ${followup.ok ? "true" : "false"}`);
	if (followup.summary) lines.push(`Summary: ${String(followup.summary)}`);
	const structuredStart = rendersStructured
		? `${lines.join("\n")}\nStructured: `.length
		: undefined;
	if (rendersStructured) lines.push(`Structured: ${structuredJson}`);
	if (arrayIsArrayIntrinsic(followup.contentRefs) && followup.contentRefs.length > 0) {
		lines.push(`Content refs: ${followup.contentRefs.join(", ")}`);
	}
	if (followup.modelText) {
		lines.push(`Model text:\n${String(followup.modelText)}`);
	}
	if (item.text !== lines.join("\n")) {
		failAuthoringShape(
			`ModelRequest.input[${inputIndex}] cannot correlate typed structured tool-result data with one exact builder-rendered text copy.`,
		);
	}
	if (!rendersStructured || structuredStart === undefined) return undefined;
	const hasBuilderItemAuthority = authority?.source === "llm_context_builder";
	const structuredRecord = isRecord(followup.structured)
		? followup.structured
		: undefined;
	const deduplicatesFileReadPreview =
		hasBuilderItemAuthority &&
		requiresExactBuilderCorrelation &&
		followup.toolId === "tool:file.read" &&
		structuredRecord !== undefined &&
		typeof structuredRecord.preview === "string" &&
		structuredRecord.preview.length > 0 &&
		typeof followup.modelText === "string" &&
		structuredRecord.preview === followup.modelText;
	const deduplicatesAgentSpawnStructured =
		hasBuilderItemAuthority &&
		requiresExactBuilderCorrelation &&
		followup.toolId === "tool:agent.spawn" &&
		Buffer.byteLength(item.text, "utf8") > POLICY.max_text_bytes;
	const deduplicatesShellStructured =
		hasBuilderItemAuthority &&
		requiresExactBuilderCorrelation &&
		followup.toolId === "tool:shell.exec" &&
		structuredRecord !== undefined &&
		isCurrentForegroundShellResult(structuredRecord) &&
		hasExactBuilderToolCallAuthority(item.text, followup, authority) &&
		Buffer.byteLength(item.text, "utf8") > POLICY.max_text_bytes;
	const deduplicatesFileMutationStructured =
		hasBuilderItemAuthority &&
		requiresExactBuilderCorrelation &&
		followup.ok === true &&
		structuredRecord !== undefined &&
		isCurrentFileMutationResult(followup.toolId, structuredRecord) &&
		hasExactBuilderToolCallAuthority(item.text, followup, authority) &&
		Buffer.byteLength(item.text, "utf8") > POLICY.max_text_bytes;
	const deduplicatesGraphInspectRendering =
		hasBuilderItemAuthority &&
		requiresExactBuilderCorrelation &&
		structuredRecord !== undefined &&
		isQualifiedOversizedGraphInspectResult(
			item.text,
			followup,
			structuredRecord,
			authority,
		);
	const structuredForRedaction = deduplicatesFileReadPreview
		? fileReadStructuredWithoutDuplicatePreview(structuredRecord)
		: (followup.structured as JsonValue);
	const redactedStructured = redactJson(structuredForRedaction, [
		"input",
		inputIndex,
		"tool_result",
		"structured",
	]);
	const replacement = deduplicatesGraphInspectRendering
		? DUPLICATE_GRAPH_INSPECT_RENDERING_REDACTION
		: deduplicatesFileMutationStructured
			? DUPLICATE_FILE_MUTATION_STRUCTURED_REDACTION
			: deduplicatesShellStructured
				? DUPLICATE_SHELL_STRUCTURED_REDACTION
				: deduplicatesAgentSpawnStructured
					? DUPLICATE_AGENT_SPAWN_STRUCTURED_REDACTION
					: JSON.stringify(redactedStructured);
	if (typeof replacement !== "string") {
		failAuthoringShape(
			`ModelRequest.input[${inputIndex}].tool_result.structured lost its JSON rendering.`,
		);
	}
	const textReplacements: AuthoringTextReplacement[] = [
		{
			start: structuredStart,
			end: structuredStart + structuredJson!.length,
			replacement,
		},
	];
	if (deduplicatesGraphInspectRendering) {
		const modelText = String(followup.modelText);
		textReplacements.push({
			start: item.text.length - modelText.length,
			end: item.text.length,
			replacement: "",
		});
	}
	return {
		text_replacements: textReplacements,
		deduplicates_file_read_preview: deduplicatesFileReadPreview,
		deduplicates_agent_spawn_structured:
			deduplicatesAgentSpawnStructured,
		deduplicates_shell_structured: deduplicatesShellStructured,
		deduplicates_file_mutation_structured: deduplicatesFileMutationStructured,
		deduplicates_graph_inspect_rendering: deduplicatesGraphInspectRendering,
	};
}

function isCurrentFileMutationResult(
	toolId: unknown,
	structured: Readonly<Record<string, unknown>>,
): boolean {
	// fileWriteHandler and fileUpdateHandler retain source/diff strings in typed
	// data. JSON escaping can push their exact rendered copy over the text bound.
	// Remove only that copy; every typed field and the complete modelText remain.
	const optionalKeys = ["before_hash", "diff_inline", "diff_artifact_id"];
	const requiredKeys = toolId === "tool:file.write"
		? ["path", "created", "bytes_written", "after_hash"]
		: toolId === "tool:file.update"
			? ["path", "replacement_count", "changed_ranges", "before_hash", "after_hash"]
			: undefined;
	if (
		!requiredKeys ||
		!requiredKeys.every((key) => objectHasOwnIntrinsic(structured, key)) ||
		!objectKeysIntrinsic(structured).every((key) =>
			requiredKeys.includes(key) || optionalKeys.includes(key),
		) ||
		typeof structured.path !== "string" ||
		typeof structured.after_hash !== "string" ||
		optionalKeys.some((key) =>
			objectHasOwnIntrinsic(structured, key) && typeof structured[key] !== "string",
		)
	) return false;
	if (toolId === "tool:file.write") {
		return typeof structured.created === "boolean" &&
			Number.isSafeInteger(structured.bytes_written) &&
			(structured.bytes_written as number) >= 0;
	}
	return Number.isSafeInteger(structured.replacement_count) &&
		(structured.replacement_count as number) > 0 &&
		arrayIsArrayIntrinsic(structured.changed_ranges) &&
		structured.changed_ranges.every((range) => isRecord(range) &&
			hasExactKeys(range, ["replacement_index", "occurrence", "start_offset", "old_length", "new_length"]) &&
			objectEntriesIntrinsic(range).every(([key, value]) =>
				Number.isSafeInteger(value) && (value as number) >= (key === "occurrence" ? 1 : 0),
			),
		);
}

function isCurrentForegroundShellResult(
	structured: Readonly<Record<string, unknown>>,
): boolean {
	// Matches realShellStructuredResult's foreground payload.
	// Only its exact builder-rendered Structured copy is removed. Typed fields,
	// summary, and the entire status-prefixed modelText retain all unique facts.
	return hasExactKeys(structured, [
		"mode", "command_display", "cwd", "shell", "exit_code",
		"stdout_preview", "stderr_preview", "stdout_bytes", "stderr_bytes",
		"stdout_truncated", "stderr_truncated", "timed_out", "duration_ms", "signal",
	]) &&
		structured.mode === "foreground" &&
		typeof structured.command_display === "string" &&
		(structured.cwd === null || typeof structured.cwd === "string") &&
		(structured.shell === null || typeof structured.shell === "string" || typeof structured.shell === "boolean") &&
		(structured.exit_code === null || Number.isSafeInteger(structured.exit_code)) &&
		(structured.signal === null || typeof structured.signal === "string") &&
		typeof structured.stdout_preview === "string" &&
		typeof structured.stderr_preview === "string" &&
		["stdout_bytes", "stderr_bytes", "duration_ms"].every((key) =>
			Number.isSafeInteger(structured[key]) && (structured[key] as number) >= 0,
		) &&
		["stdout_truncated", "stderr_truncated", "timed_out"].every((key) =>
			typeof structured[key] === "boolean",
		);
}

const GRAPH_INSPECT_RESULT_KEYS = [
	"graph",
	"graph_id",
	"status",
	"selected_kind",
	"selected_preview_id",
	"selected_version_id",
	"selected_snapshot_id",
	"snapshot_event_seq",
	"selected_version",
	"recent_revisions",
	"total_revision_count",
	"truncated",
] as const;

function isQualifiedOversizedGraphInspectResult(
	renderedText: string,
	followup: Readonly<Record<string, unknown>>,
	structured: Readonly<Record<string, unknown>>,
	authority: InternalRecordingNormalizationAuthority,
): boolean {
	if (
		followup.toolId !== "tool:graph.inspect" ||
		followup.ok !== true ||
		typeof followup.modelText !== "string" ||
		Buffer.byteLength(renderedText, "utf8") <= POLICY.max_text_bytes ||
		!hasExactBuilderToolCallAuthority(renderedText, followup, authority) ||
		(!hasExactKeys(structured, GRAPH_INSPECT_RESULT_KEYS) &&
			!hasExactKeys(structured, [...GRAPH_INSPECT_RESULT_KEYS, "selected_preview"])) ||
		!isRecord(followup.toolArguments) ||
		!graphInspectSelectionMatches(followup.toolArguments, structured) ||
		!graphInspectBehavioralCopiesMatch(followup.modelText, structured)
	) {
		return false;
	}
	return true;
}

function hasExactBuilderToolCallAuthority(
	renderedText: string,
	followup: Readonly<Record<string, unknown>>,
	authority: InternalRecordingNormalizationAuthority,
): boolean {
	if (
		authority.source !== "llm_context_builder" ||
		typeof followup.toolId !== "string" ||
		typeof followup.toolCallId !== "string" ||
		followup.toolCallId.trim().length === 0
	) {
		return false;
	}
	const start = `Tool: ${followup.toolId}\nTool call id: `.length;
	const end = start + followup.toolCallId.length;
	return authority.text_spans.some(
		(span) =>
			span.rule_id === "rendered_runtime_reference" &&
			span.start === start &&
			span.end === end &&
			renderedText.slice(start, end) === followup.toolCallId,
	);
}

function graphInspectSelectionMatches(
	args: Readonly<Record<string, unknown>>,
	structured: Readonly<Record<string, unknown>>,
): boolean {
	const argumentKeys = objectKeysIntrinsic(args).sort();
	if (
		!isNonblankString(args.graph_id) ||
		(!hasExactStringKeys(argumentKeys, ["graph_id"]) &&
			!hasExactStringKeys(argumentKeys, ["graph_id", "graph_preview_id"]) &&
			!hasExactStringKeys(argumentKeys, ["graph_id", "graph_version_id"])) ||
		("graph_preview_id" in args && !isNonblankString(args.graph_preview_id)) ||
		("graph_version_id" in args && !isNonblankString(args.graph_version_id)) ||
		!isRecord(structured.graph) ||
		structured.graph.graph_id !== args.graph_id ||
		structured.graph_id !== args.graph_id ||
		!Number.isSafeInteger(structured.snapshot_event_seq) ||
		(structured.snapshot_event_seq as number) < 0
	) return false;
	const graph = structured.graph;
	const preview = structured.selected_preview;
	const version = structured.selected_version;
	// reads omit an unavailable Preview and expose the selected immutable
	// Snapshot independently. A historical Preview may coexist with a later Snapshot.
	if (
		(preview !== undefined && (!isRecord(preview) ||
			preview.graph_id !== args.graph_id || !isNonblankString(preview.graph_preview_id))) ||
		(version !== null && (!isRecord(version) ||
			version.graph_id !== args.graph_id || !isNonblankString(version.graph_version_id)))
	) return false;
	const previewId = isRecord(preview) ? preview.graph_preview_id : null;
	const versionId = isRecord(version) ? version.graph_version_id : null;
	if (
		structured.selected_preview_id !== previewId ||
		structured.selected_version_id !== versionId ||
		structured.selected_snapshot_id !== versionId ||
		structured.selected_kind !== (preview ? "preview" : version ? "version" : "none") ||
		structured.status !== (isRecord(preview) && !preview.confirmed_graph_version_id
			? "unconfirmed" : "confirmed") ||
		(graph.latest_preview_id !== undefined && !isNonblankString(graph.latest_preview_id)) ||
		(graph.selected_snapshot_id !== undefined && !isNonblankString(graph.selected_snapshot_id))
	) return false;
	if ("graph_version_id" in args) {
		if (versionId !== args.graph_version_id || preview !== undefined) return false;
	} else {
		if (versionId !== (graph.selected_snapshot_id ?? null)) return false;
		if ("graph_preview_id" in args) {
			if (previewId !== args.graph_preview_id) return false;
		} else if (previewId !== (graph.latest_preview_id ?? null)) return false;
	}
	if (
		!arrayIsArrayIntrinsic(structured.recent_revisions) ||
		structured.recent_revisions.length > 24 ||
		!structured.recent_revisions.every((revision) =>
			isRecord(revision) && (revision.kind === "preview"
				? revision.graph_id === args.graph_id && isNonblankString(revision.graph_preview_id)
				: revision.kind === "snapshot" && isNonblankString(revision.graph_snapshot_id)),
		) ||
		!Number.isSafeInteger(structured.total_revision_count) ||
		(structured.total_revision_count as number) < structured.recent_revisions.length ||
		typeof structured.truncated !== "boolean" ||
		structured.truncated !== ((structured.total_revision_count as number) > structured.recent_revisions.length)
	) return false;
	return true;
}

function graphInspectBehavioralCopiesMatch(
	modelText: string,
	structured: Readonly<Record<string, unknown>>,
): boolean {
	try {
		if (
			jsonNestingExceeds(modelText, POLICY.max_json_depth) ||
			hasDuplicateJsonMemberName(modelText)
		) {
			return false;
		}
		const parsed = JSON.parse(modelText) as unknown;
		const parsedSnapshot = snapshotPlainJson(
			parsed,
			"$graph_inspect.modelText",
		);
		const structuredSnapshot = snapshotPlainJson(
			structured,
			"$graph_inspect.structured",
		);
		return (
			normalizedAuthoringProofJson(parsedSnapshot) ===
			normalizedAuthoringProofJson(structuredSnapshot)
		);
	} catch {
		return false;
	}
}

function hasExactStringKeys(
	actual: readonly string[],
	expected: readonly string[],
): boolean {
	return (
		actual.length === expected.length &&
		expected.every((key, index) => actual[index] === key)
	);
}

function isNonblankString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function fileReadStructuredWithoutDuplicatePreview(
	structured: Readonly<Record<string, unknown>>,
): JsonValue {
	const output = Object.create(null) as Record<string, JsonValue>;
	for (const [key, value] of objectEntriesIntrinsic(structured)) {
		output[key] =
			key === "preview"
				? DUPLICATE_FILE_READ_PREVIEW_REDACTION
				: (value as JsonValue);
	}
	return output;
}

function countLinesBeginningWith(text: string, prefix: string): number {
	let count = text.startsWith(prefix) ? 1 : 0;
	for (let index = 0; index < text.length; index += 1) {
		const character = text[index];
		if (
			(character === "\n" || character === "\r") &&
			text.startsWith(prefix, index + 1)
		) {
			count += 1;
		}
	}
	return count;
}

function typedProvenanceTextReplacement(
	item: Readonly<Record<string, unknown>>,
): AuthoringTextReplacement | undefined {
	if (!isRecord(item.provenance) || typeof item.text !== "string") {
		return undefined;
	}
	if (typeof item.provenance.policy_id === "string") {
		const value = item.provenance.policy_id;
		const prefix = "Effective Ability Policy: ";
		if (
			item.kind === "context" &&
			item.title === "Policy-filtered abilities" &&
			item.layer === "policy_filtered_abilities" &&
			item.provenance.component === "guards" &&
			item.text.startsWith(`${prefix}${value}\n`)
		) {
			return {
				start: prefix.length,
				end: prefix.length + value.length,
				replacement: REDACTED,
			};
		}
		if (value.length > 0 && item.text.includes(value)) {
			failAuthoringShape(
				"A rendered policy provenance value lacks its exact typed structural position.",
			);
		}
	}
	if (
		item.provenance.component === "skills" &&
		typeof item.provenance.ref === "string"
	) {
		return loadedSkillReferenceReplacement(item.text, item.provenance.ref);
	}
	return undefined;
}

function loadedSkillReferenceReplacement(
	text: string,
	reference: string,
): AuthoringTextReplacement | undefined {
	const lines = text.split("\n");
	if (!lines[0]?.startsWith("Loaded skill: ")) {
		if (reference.length > 0 && text.includes(reference)) {
			failAuthoringShape(
				"A loaded-skill content reference lacks its exact typed header position.",
			);
		}
		return undefined;
	}
	const headerEnd = lines.findIndex((line, index) => index >= 1 && line === "");
	if (headerEnd < 0) {
		failAuthoringShape("A loaded-skill item lacks its exact builder header boundary.");
	}
	let lineStart = 0;
	const matchingReferences: AuthoringTextReplacement[] = [];
	let explicitReferenceCount = 0;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index]!;
		const prefix = line.startsWith("Skill revision: ")
			? "Skill revision: "
			: line.startsWith("Content ref: ")
				? "Content ref: "
				: undefined;
		if (index < headerEnd && prefix !== undefined) {
			explicitReferenceCount += 1;
			if (line === `${prefix}${reference}`) {
				matchingReferences.push({
					start: lineStart + prefix.length,
					end: lineStart + prefix.length + reference.length,
					replacement: REDACTED,
				});
			}
		}
		lineStart += line.length + 1;
	}
	if (matchingReferences.length === 1 && explicitReferenceCount === 1) {
		return matchingReferences[0];
	}
	if (matchingReferences.length > 0 || explicitReferenceCount > 0) {
		failAuthoringShape(
			"A loaded-skill reference must have one unique exact Skill revision or legacy Content ref header.",
		);
	}
	if (lines[0] === `Loaded skill: ${reference}`) {
		return {
			start: "Loaded skill: ".length,
			end: "Loaded skill: ".length + reference.length,
			replacement: REDACTED,
		};
	}
	failAuthoringShape(
		"A loaded-skill content reference cannot be correlated with one exact builder header.",
	);
}

function redactAuthoringTextPositions(
	request: Record<string, unknown>,
	plansByIndex: ReadonlyMap<number, AuthoringTextRedactionPlan>,
): void {
	if (!arrayIsArrayIntrinsic(request.input)) return;
	for (const [index, plan] of plansByIndex) {
		const item = request.input[index];
		if (!isRecord(item) || typeof item.text !== "string") {
			failAuthoringShape(
				`Normalized ModelRequest.input[${index}] lost its authoritative text item.`,
			);
		}
		const mapped = mapAuthoringTextReplacements(
			plan.source_text,
			item.text,
			plan.replacements,
		);
		let redacted = "";
		let cursor = 0;
		for (const replacement of mapped) {
			redacted +=
				item.text.slice(cursor, replacement.start) + replacement.replacement;
			cursor = replacement.end;
		}
		item.text = redacted + item.text.slice(cursor);
	}
}

function redactDuplicatedFileReadStructuredPreviews(
	request: Record<string, unknown>,
	inputIndices: ReadonlySet<number>,
): void {
	if (inputIndices.size === 0) return;
	if (!arrayIsArrayIntrinsic(request.input)) {
		failAuthoringShape(
			"The normalized ModelRequest lost its File-read result inputs.",
		);
	}
	for (const index of inputIndices) {
		const item = request.input[index];
		if (!isRecord(item) || !isRecord(item.tool_result)) {
			failAuthoringShape(
				`Normalized ModelRequest.input[${index}] lost its File-read tool result.`,
			);
		}
		const followup = item.tool_result;
		if (
			followup.toolId !== "tool:file.read" ||
			typeof followup.modelText !== "string" ||
			!isRecord(followup.structured) ||
			typeof followup.structured.preview !== "string" ||
			followup.structured.preview.length === 0 ||
			followup.structured.preview !== followup.modelText
		) {
			failAuthoringShape(
				`Normalized ModelRequest.input[${index}] lost its exact duplicated File-read preview.`,
			);
		}
		followup.structured.preview = DUPLICATE_FILE_READ_PREVIEW_REDACTION;
	}
}

function mapAuthoringTextReplacements(
	sourceText: string,
	normalizedText: string,
	replacements: readonly AuthoringTextReplacement[],
): readonly AuthoringTextReplacement[] {
	if (sourceText === normalizedText) return replacements;
	const first = replacements[0];
	if (!first) return [];
	const prefix = sourceText.slice(0, first.start);
	if (!normalizedText.startsWith(prefix)) {
		failAuthoringShape(
			"Normalized structural text no longer matches its authoritative prefix.",
		);
	}
	const solutions: AuthoringTextReplacement[][] = [];
	const visit = (
		index: number,
		cursor: number,
		mapped: AuthoringTextReplacement[],
	): void => {
		if (solutions.length > 1) return;
		const replacement = replacements[index]!;
		if (index === replacements.length - 1) {
			const suffix = sourceText.slice(replacement.end);
			if (!normalizedText.endsWith(suffix)) return;
			const end = normalizedText.length - suffix.length;
			if (end < cursor) return;
			solutions.push([
				...mapped,
				{ start: cursor, end, replacement: replacement.replacement },
			]);
			return;
		}
		const next = replacements[index + 1]!;
		const literal = sourceText.slice(replacement.end, next.start);
		if (literal.length === 0) {
			failAuthoringShape(
				"Adjacent structural redaction spans cannot be mapped after normalization.",
			);
		}
		let occurrence = normalizedText.indexOf(literal, cursor);
		while (occurrence >= 0) {
			visit(index + 1, occurrence + literal.length, [
				...mapped,
				{
					start: cursor,
					end: occurrence,
					replacement: replacement.replacement,
				},
			]);
			if (solutions.length > 1) return;
			occurrence = normalizedText.indexOf(literal, occurrence + 1);
		}
	};
	visit(0, prefix.length, []);
	if (solutions.length !== 1) {
		failAuthoringShape(
			"Authoritative structural positions cannot be mapped unambiguously after request normalization.",
		);
	}
	return solutions[0]!;
}

type ExactKeyList<
	T extends object,
	Keys extends readonly string[],
> = Exclude<Extract<keyof T, string>, Keys[number]> extends never
	? Exclude<Keys[number], Extract<keyof T, string>> extends never
		? Keys
		: never
	: never;

function defineExactKeys<T extends object>() {
	return <const Keys extends readonly string[]>(
		keys: ExactKeyList<T, Keys>,
	): Keys => keys;
}

type ModelToolSource = NonNullable<ModelToolSpec["source"]>;
type ModelToolAnnotations = NonNullable<ModelToolSpec["annotations"]>;
type ModelProviderExecution = NonNullable<ModelToolSpec["provider_execution"]>;
type ModelProviderExecutionFilters = NonNullable<
	ModelProviderExecution["filters"]
>;
type ModelInference = NonNullable<ModelRequest["inference"]>;

const MODEL_REQUEST_KEYS = defineExactKeys<ModelRequest>()([
	"model",
	"limits",
	"input",
	"tools",
	"tool_choice",
	"output_contract",
	"inference",
	"provenance",
	"recording",
]);
const MODEL_PROVIDER_REF_KEYS = defineExactKeys<ModelProviderRef>()([
	"provider_id",
	"model_id",
]);
const MODEL_INPUT_ITEM_KEYS = defineExactKeys<ModelInputItem>()([
	"kind",
	"role_hint",
	"message_phase",
	"layer",
	"title",
	"text",
	"provenance",
	"priority",
	"tool_result",
	"content",
	"reasoning",
]);
const CONTEXT_ITEM_PROVENANCE_KEYS =
	defineExactKeys<ContextItemProvenance>()([
		"component",
		"ref",
		"policy_id",
	]);
const TOOL_RESULT_FOLLOWUP_KEYS =
	defineExactKeys<ToolResultFollowupSnapshot>()([
		"resultItemId",
		"toolCallId",
		"toolInvocationId",
		"toolId",
		"ok",
		"summary",
		"modelText",
		"structured",
		"contentRefs",
		"images",
		"toolArguments",
		"providerMetadata",
	]);
const MODEL_TOOL_SPEC_KEYS = defineExactKeys<ModelToolSpec>()([
	"id",
	"display_name",
	"description",
	"manual",
	"spec_version",
	"namespace",
	"phase",
	"input_schema",
	"kind",
	"mutating",
	"provider_execution",
	"source",
	"annotations",
]);
const MODEL_TOOL_SOURCE_KEYS = defineExactKeys<ModelToolSource>()([
	"component",
	"ref",
]);
const MODEL_TOOL_ANNOTATION_KEYS = defineExactKeys<ModelToolAnnotations>()([
	"read_only",
	"mutating",
	"requires_captain_actor",
	"framework_control",
	"creates_waiting_input",
	"deferred_completion",
	"parallel_safe",
]);
const MODEL_PROVIDER_EXECUTION_KEYS =
	defineExactKeys<ModelProviderExecution>()([
		"kind",
		"provider_id",
		"tool_type",
		"external_web_access",
		"filters",
	]);
const MODEL_PROVIDER_EXECUTION_FILTER_KEYS =
	defineExactKeys<ModelProviderExecutionFilters>()([
		"allowed_domains",
	]);
const MODEL_OUTPUT_CONTRACT_KEYS = defineExactKeys<ModelOutputContract>()([
	"result_text_required",
	"input_request_tool",
	"completion_tools",
	"result_contract_text",
	"structured_result_hint",
]);
const MODEL_REQUEST_PROVENANCE_KEYS =
	defineExactKeys<ModelRequestProvenance>()([
		"session_id",
		"conversation_id",
		"turn_id",
		"flow_run_id",
		"node_run_id",
		"graph_version_id",
		"graph_node_id",
		"actor_id",
	]);
const MODEL_RECORDING_METADATA_KEYS =
	defineExactKeys<ModelRecordingMetadata>()(["request_match_key"]);
const MODEL_INFERENCE_KEYS = defineExactKeys<ModelInference>()([
	"temperature",
	"max_tokens",
	"reasoning_effort",
]);

const MODEL_INPUT_KINDS = [
	"instruction",
	"context",
	"history",
	"handoff",
	"tool_result",
	"repair",
	"output_contract",
	"reasoning",
] as const satisfies readonly ModelInputItem["kind"][];

const MODEL_CONTEXT_LAYERS = [
	"base_instructions",
	"actor_definition",
	"session_project_context",
	"node_tasks",
	"graph_run_frame",
	"owning_actor_history",
	"policy_filtered_abilities",
	"output_contract",
] as const satisfies readonly ModelInputItem["layer"][];

const MODEL_TOOL_KINDS = [
	"builtin",
	"file",
	"search",
	"shell",
	"framework",
	"mcp",
	"skill_loader",
	"agent",
	"teammate",
	"introspection",
	"web",
	"image",
] as const satisfies readonly ModelToolSpec["kind"][];

const MODEL_COMPLETION_TOOLS = [
	"tool:ai_node.complete",
	"tool:ai_node.fail",
] as const satisfies readonly ModelOutputContract["completion_tools"][number][];

function validateModelRequestSnapshot(
	request: Readonly<Record<string, unknown>>,
	options: Readonly<{
		allowed_oversized_input_text_indices?: ReadonlySet<number>;
		allowed_oversized_tool_result_model_text_indices?: ReadonlySet<number>;
	}> = {},
): Readonly<Record<string, JsonValue>> {
	assertAuthoringKeys(
		request,
		["input", "model", "provenance"],
		MODEL_REQUEST_KEYS,
		"ModelRequest",
	);
	if (
		!isRecord(request.model) ||
		!hasExactKeys(request.model, MODEL_PROVIDER_REF_KEYS) ||
		!isBoundedRequestText(request.model.provider_id, true) ||
		!isBoundedRequestText(request.model.model_id, true)
	) {
		failAuthoringShape("ModelRequest.model does not match ModelProviderRef.");
	}
	if (!arrayIsArrayIntrinsic(request.input) || request.input.length === 0) {
		failAuthoringShape("ModelRequest.input must be one nonempty ModelInputItem array.");
	}
	for (const [index, item] of request.input.entries()) {
		validateModelInputItemSnapshot(
			item,
			index,
			options.allowed_oversized_input_text_indices?.has(index) === true,
			options.allowed_oversized_tool_result_model_text_indices?.has(index) ===
				true,
		);
	}
	if ("tools" in request) {
		if (!arrayIsArrayIntrinsic(request.tools)) {
			failAuthoringShape("ModelRequest.tools must be a ModelToolSpec array when present.");
		}
		const toolIds = new Set<string>();
		for (const [index, tool] of request.tools.entries()) {
			const toolId = validateModelToolSpecSnapshot(tool, index);
			if (toolIds.has(toolId)) {
				failAuthoringShape("ModelRequest.tools contains a duplicate tool id.");
			}
			toolIds.add(toolId);
		}
	}
	if (!isRecord(request.output_contract)) {
		failAuthoringShape(
			"The authoring handoff requires ModelRequest.output_contract.",
		);
	}
	validateModelOutputContractSnapshot(request.output_contract);
	validateModelRequestProvenanceSnapshot(request.provenance);
	if ("tool_choice" in request && !isOneOf(request.tool_choice, ["auto", "none"])) {
		failAuthoringShape("ModelRequest.tool_choice must be auto or none when present.");
	}
	if ("inference" in request) validateModelInferenceSnapshot(request.inference);
	if ("recording" in request) validateModelRecordingSnapshot(request.recording);
	return request as Readonly<Record<string, JsonValue>>;
}

function validateModelInputItemSnapshot(
	value: unknown,
	index: number,
	allowOversizedInputText = false,
	allowOversizedToolResultModelText = false,
): void {
	if (!isRecord(value)) {
		failAuthoringShape(`ModelRequest.input[${index}] must be a ModelInputItem object.`);
	}
	assertAuthoringKeys(
		value,
		["kind", "layer", "priority", "text"],
		MODEL_INPUT_ITEM_KEYS,
		`ModelRequest.input[${index}]`,
	);
	if (
		!isOneOf(value.kind, MODEL_INPUT_KINDS) ||
		!isOneOf(value.layer, MODEL_CONTEXT_LAYERS) ||
		(!isBoundedRequestText(value.text, false) &&
			!(
				allowOversizedInputText &&
				typeof value.text === "string"
			)) ||
		!isFiniteRequestNumber(value.priority)
	) {
		failAuthoringShape(`ModelRequest.input[${index}] has an invalid required field.`);
	}
	if (
		"role_hint" in value &&
		!isOneOf(value.role_hint, [
			"system",
			"developer",
			"user",
			"assistant",
			"tool",
		])
	) {
		failAuthoringShape(`ModelRequest.input[${index}].role_hint is invalid.`);
	}
	if ("title" in value && !isBoundedRequestText(value.title, false)) {
		failAuthoringShape(`ModelRequest.input[${index}].title must be text.`);
	}
	if ("content" in value) {
		try {
			// Only the two explicit identity fields can contain recording markers.
			const content = Array.isArray(value.content)
				? value.content.map((part) => {
						if (!isRecord(part) || part.type !== "image") return part;
						const copy = { ...part };
						for (const key of ["artifact_id", "source_item_id"] as const) {
							if (typeof copy[key] === "string" && /^(artifact|item|conversation_item)_<generated>$/.test(copy[key])) {
								copy[key] = copy[key].replace("<generated>", "normalized");
							}
						}
						return copy;
					})
				: value.content;
			const parsed = parseModelInputContent(content);
			const invalidImageRole = parsed.some((part) => part.type === "image") &&
				((value.role_hint !== "user" && value.role_hint !== undefined) ||
					value.layer === "policy_filtered_abilities");
			if (value.kind === "tool_result" || "tool_result" in value || invalidImageRole) {
				throw new Error("Invalid image role.");
			}
		} catch {
			failAuthoringShape(`ModelRequest.input[${index}].content is invalid.`);
		}
	}
	if ("provenance" in value) {
		validateContextItemProvenanceSnapshot(value.provenance, index);
	}
	if ("tool_result" in value) {
		validateToolResultFollowupSnapshot(
			value.tool_result,
			index,
			allowOversizedToolResultModelText,
		);
	}
}

function validateContextItemProvenanceSnapshot(
	value: unknown,
	index: number,
): void {
	if (!isRecord(value)) {
		failAuthoringShape(`ModelRequest.input[${index}].provenance must be an object.`);
	}
	assertAuthoringKeys(
		value,
		["component"],
		CONTEXT_ITEM_PROVENANCE_KEYS,
		`ModelRequest.input[${index}].provenance`,
	);
	if (
		!isOneOf(value.component, [
			"llm-context",
			"guards",
			"flow",
			"graph",
			"messages",
			"config",
			"storage",
			"skills",
		]) ||
		("ref" in value && !isBoundedRequestText(value.ref, false)) ||
		("policy_id" in value && !isBoundedRequestText(value.policy_id, false))
	) {
		failAuthoringShape(`ModelRequest.input[${index}].provenance is invalid.`);
	}
}

function validateToolResultFollowupSnapshot(
	value: unknown,
	index: number,
	allowOversizedToolResultModelText = false,
): void {
	if (!isRecord(value)) {
		failAuthoringShape(`ModelRequest.input[${index}].tool_result must be an object.`);
	}
	assertAuthoringKeys(
		value,
		["ok", "toolId"],
		TOOL_RESULT_FOLLOWUP_KEYS,
		`ModelRequest.input[${index}].tool_result`,
	);
	if (
		!isBoundedRequestText(value.toolId, true) ||
		typeof value.ok !== "boolean" ||
		("toolCallId" in value && !isBoundedRequestText(value.toolCallId, true)) ||
		("summary" in value && !isBoundedRequestText(value.summary, false)) ||
		("modelText" in value &&
			!isBoundedRequestText(value.modelText, false) &&
			!(
				allowOversizedToolResultModelText &&
				typeof value.modelText === "string"
			)) ||
		("contentRefs" in value &&
			(!arrayIsArrayIntrinsic(value.contentRefs) ||
				!value.contentRefs.every((entry) => isBoundedRequestText(entry, false)))) ||
		("providerMetadata" in value && !isRecord(value.providerMetadata))
	) {
		failAuthoringShape(`ModelRequest.input[${index}].tool_result is invalid.`);
	}
}

function assertPublicAuthoringTextBounds(
	value: JsonValue,
	allowedGraphInspectModelTextIndices: ReadonlySet<number>,
	allowedRuntimeHistoryTextIndices: ReadonlySet<number>,
	path: readonly (string | number)[] = [],
): void {
	if (typeof value === "string") {
		if (
			Buffer.byteLength(value, "utf8") > POLICY.max_text_bytes &&
			!(path.length === 3 && path[0] === "input" && typeof path[1] === "number" &&
				allowedRuntimeHistoryTextIndices.has(path[1]) && path[2] === "text" &&
				Buffer.byteLength(value, "utf8") <= POLICY.max_handoff_bytes) &&
			!(
				path.length === 4 &&
				path[0] === "input" &&
				typeof path[1] === "number" &&
				allowedGraphInspectModelTextIndices.has(path[1]) &&
				path[2] === "tool_result" &&
				path[3] === "modelText"
			)
		) {
			failAuthoringShape(
				"The public ModelRequest contains oversized residual text.",
			);
		}
		return;
	}
	if (arrayIsArrayIntrinsic(value)) {
		for (const [index, entry] of value.entries()) {
			assertPublicAuthoringTextBounds(
				entry,
				allowedGraphInspectModelTextIndices,
				allowedRuntimeHistoryTextIndices,
				[...path, index],
			);
		}
		return;
	}
	if (value === null || typeof value !== "object") return;
	for (const [key, entry] of objectEntriesIntrinsic(value)) {
		assertPublicAuthoringTextBounds(
			entry,
			allowedGraphInspectModelTextIndices,
			allowedRuntimeHistoryTextIndices,
			[...path, key],
		);
	}
}

function validateModelToolSpecSnapshot(value: unknown, index: number): string {
	if (!isRecord(value)) {
		failAuthoringShape(`ModelRequest.tools[${index}] must be a ModelToolSpec object.`);
	}
	assertAuthoringKeys(
		value,
		["description", "id", "input_schema", "kind"],
		MODEL_TOOL_SPEC_KEYS,
		`ModelRequest.tools[${index}]`,
	);
	if (
		!isBoundedRequestText(value.id, true) ||
		!isBoundedRequestText(value.description, false) ||
		!isOneOf(value.kind, MODEL_TOOL_KINDS) ||
		("display_name" in value && !isBoundedRequestText(value.display_name, false)) ||
		("manual" in value && !isBoundedRequestText(value.manual, false)) ||
		("namespace" in value && !isBoundedRequestText(value.namespace, false)) ||
		("spec_version" in value && !isFiniteRequestNumber(value.spec_version)) ||
		("phase" in value && !isOneOf(value.phase, ["phase1", "phase2", "deferred"])) ||
		("mutating" in value && typeof value.mutating !== "boolean")
	) {
		failAuthoringShape(`ModelRequest.tools[${index}] has an invalid field.`);
	}
	if ("source" in value) validateModelToolSourceSnapshot(value.source, index);
	if ("provider_execution" in value) {
		validateModelProviderExecutionSnapshot(value.provider_execution, index);
	}
	if ("annotations" in value) {
		validateModelToolAnnotationsSnapshot(value.annotations, index);
	}
	return value.id;
}

function validateModelProviderExecutionSnapshot(
	value: unknown,
	index: number,
): void {
	if (!isRecord(value)) {
		failAuthoringShape(
			`ModelRequest.tools[${index}].provider_execution must be an object.`,
		);
	}
	assertAuthoringKeys(
		value,
		["external_web_access", "kind", "provider_id", "tool_type"],
		MODEL_PROVIDER_EXECUTION_KEYS,
		`ModelRequest.tools[${index}].provider_execution`,
	);
	if (
		value.kind !== "provider_hosted" ||
		value.provider_id !== "openai" ||
		value.tool_type !== "web_search" ||
		typeof value.external_web_access !== "boolean"
	) {
		failAuthoringShape(
			`ModelRequest.tools[${index}].provider_execution is invalid.`,
		);
	}
	if ("filters" in value) {
		validateModelProviderExecutionFiltersSnapshot(value.filters, index);
	}
}

function validateModelProviderExecutionFiltersSnapshot(
	value: unknown,
	index: number,
): void {
	if (!isRecord(value)) {
		failAuthoringShape(
			`ModelRequest.tools[${index}].provider_execution.filters must be an object.`,
		);
	}
	assertAuthoringKeys(
		value,
		[],
		MODEL_PROVIDER_EXECUTION_FILTER_KEYS,
		`ModelRequest.tools[${index}].provider_execution.filters`,
	);
	for (const domains of [value.allowed_domains]) {
		if (
			domains !== undefined &&
			(!Array.isArray(domains) ||
				domains.length > 100 ||
				domains.some((domain) => !isBoundedRequestText(domain, true)))
		) {
			failAuthoringShape(
				`ModelRequest.tools[${index}].provider_execution.filters is invalid.`,
			);
		}
	}
}

function validateModelToolSourceSnapshot(value: unknown, index: number): void {
	if (!isRecord(value)) {
		failAuthoringShape(`ModelRequest.tools[${index}].source must be an object.`);
	}
	assertAuthoringKeys(
		value,
		["component"],
		MODEL_TOOL_SOURCE_KEYS,
		`ModelRequest.tools[${index}].source`,
	);
	if (
		!isOneOf(value.component, [
			"tools",
			"mcp",
			"skills",
			"agents",
			"framework",
			"introspection",
			"config",
		]) ||
		("ref" in value && !isBoundedRequestText(value.ref, false))
	) {
		failAuthoringShape(`ModelRequest.tools[${index}].source is invalid.`);
	}
}

function validateModelToolAnnotationsSnapshot(
	value: unknown,
	index: number,
): void {
	if (!isRecord(value)) {
		failAuthoringShape(`ModelRequest.tools[${index}].annotations must be an object.`);
	}
	assertAuthoringKeys(
		value,
		[],
		MODEL_TOOL_ANNOTATION_KEYS,
		`ModelRequest.tools[${index}].annotations`,
	);
	if (Object.values(value).some((entry) => typeof entry !== "boolean")) {
		failAuthoringShape(`ModelRequest.tools[${index}].annotations is invalid.`);
	}
}

function validateModelOutputContractSnapshot(
	value: Readonly<Record<string, unknown>>,
): void {
	assertAuthoringKeys(
		value,
		[
			"completion_tools",
			"input_request_tool",
			"result_contract_text",
			"result_text_required",
		],
		MODEL_OUTPUT_CONTRACT_KEYS,
		"ModelRequest.output_contract",
	);
	if (
		value.result_text_required !== true ||
		value.input_request_tool !== "tool:user.input_request" ||
		!isBoundedRequestText(value.result_contract_text, false) ||
		!arrayIsArrayIntrinsic(value.completion_tools) ||
		!value.completion_tools.every((tool) =>
			isOneOf(tool, MODEL_COMPLETION_TOOLS),
		) ||
		new Set(value.completion_tools).size !== value.completion_tools.length
	) {
		failAuthoringShape("ModelRequest.output_contract is invalid.");
	}
}

function validateModelRequestProvenanceSnapshot(value: unknown): void {
	if (!isRecord(value)) {
		failAuthoringShape("ModelRequest.provenance must be an object.");
	}
	assertAuthoringKeys(
		value,
		[],
		MODEL_REQUEST_PROVENANCE_KEYS,
		"ModelRequest.provenance",
	);
	if (Object.values(value).some((entry) => !isBoundedRequestText(entry, false))) {
		failAuthoringShape("ModelRequest.provenance contains a non-text identity.");
	}
}

function validateModelInferenceSnapshot(value: unknown): void {
	if (!isRecord(value)) {
		failAuthoringShape("ModelRequest.inference must be an object.");
	}
	assertAuthoringKeys(
		value,
		[],
		MODEL_INFERENCE_KEYS,
		"ModelRequest.inference",
	);
	if (Object.values(value).some((entry) => !isFiniteRequestNumber(entry))) {
		failAuthoringShape("ModelRequest.inference contains a non-finite value.");
	}
}

function validateModelRecordingSnapshot(value: unknown): void {
	if (!isRecord(value)) {
		failAuthoringShape("ModelRequest.recording must be an object.");
	}
	assertAuthoringKeys(
		value,
		[],
		MODEL_RECORDING_METADATA_KEYS,
		"ModelRequest.recording",
	);
	if (
		"request_match_key" in value &&
		!isBoundedRequestText(value.request_match_key, false)
	) {
		failAuthoringShape("ModelRequest.recording.request_match_key must be text.");
	}
}

function assertAuthoringKeys(
	value: Readonly<Record<string, unknown>>,
	required: readonly string[],
	allowedKeys: readonly string[],
	label: string,
): void {
	const allowed = new Set(allowedKeys);
	if (
		required.some((key) => !objectHasOwnIntrinsic(value, key)) ||
		objectKeysIntrinsic(value).some((key) => !allowed.has(key))
	) {
		failAuthoringShape(`${label} contains missing or unknown fields.`);
	}
}

function isBoundedRequestText(value: unknown, nonblank: boolean): value is string {
	return (
		typeof value === "string" &&
		(!nonblank || value.trim().length > 0) &&
		Buffer.byteLength(value, "utf8") <= POLICY.max_text_bytes
	);
}

function isFiniteRequestNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function failAuthoringShape(message: string): never {
	fail("AUTHORING_CALLER_SHAPE", message);
}

const REDACTED = "[REDACTED]" as const;
const SENSITIVE_KEYS = new Set([
	"api_key",
	"api_token",
	"authorization",
	"credential",
	"credentials",
	"password",
	"provider",
	"provider_id",
	"model",
	"model_id",
	"secret",
	"token",
	"access_token",
	"refresh_token",
	"session_id",
	"conversation_id",
	"turn_id",
	"model_call_id",
	"operation_id",
	"actor_id",
	"flow_run_id",
	"node_run_id",
	"graph_version_id",
	"graph_node_id",
	"tool_call_id",
	"tool_invocation_id",
	"message_id",
	"content_ref",
	"project_root",
	"workspace_root",
	"hash",
	"sha256",
	"id",
]);

type JsonPathPart = string | number;

const GENERATED_CAPTAIN_GRAPH_PREVIEW_WEB_CLIENT_COMMAND_ID =
	/(?<![A-Za-z0-9_])graph_preview_client_command_web_[0-9]+_[a-z0-9]*\.graph_preview(?![A-Za-z0-9_])/gu;
const GENERATED_GRAPH_PREVIEW_WEB_CLIENT_COMMAND_ID =
	/(?<![A-Za-z0-9_])graph_preview_client_command_web_[0-9]+_[a-z0-9]*(?![A-Za-z0-9_])/gu;
const GENERATED_WEB_CLIENT_COMMAND_ID =
	/(?<![A-Za-z0-9_])client_command_web_[0-9]+_[a-z0-9]*(?![A-Za-z0-9_])/gu;
const GENERATED_GRAPH_VERSION_HASH_ID =
	/(?<![A-Za-z0-9_])graph_version_[0-9a-f]{24}(?![A-Za-z0-9_])/gu;
const GENERATED_NIMBLINGS_STORAGE_ID =
	/(?<![A-Za-z0-9_])[a-z][a-z0-9]*(?:_[a-z0-9]+)*_[0-9a-f]{32}(?![A-Za-z0-9_])/gu;
const GENERATED_IN_MEMORY_RUNTIME_ID =
	/(?<![A-Za-z0-9_])(?:message|model_call|operation|tool_invocation)_[0-9a-f]{16}(?![A-Za-z0-9_])/gu;
const GENERATED_EFFECTIVE_POLICY_ID =
	/(?<![A-Za-z0-9_])policy_effective_[A-Za-z][A-Za-z0-9_-]{0,127}_[a-z0-9]{1,6}(?![A-Za-z0-9_-])/gu;

function redactJson(
	value: JsonValue,
	path: readonly JsonPathPart[] = [],
): JsonValue {
	if (isStructuredToolResultRootPath(path)) {
		return redactStructuredToolResult(value);
	}
	if (isProtectedAuthoringPath(path)) return cloneJsonValue(value);
	if (shouldRedactAuthoringPath(path)) return REDACTED;
	if (typeof value === "string") return redactString(value);
	if (value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (arrayIsArrayIntrinsic(value)) {
		return deepFreeze(
			value.map((entry, index) => redactJson(entry, [...path, index])),
		);
	}
	const output = Object.create(null) as Record<string, JsonValue>;
	for (const [childKey, child] of objectEntriesIntrinsic(value)) {
		output[childKey] = redactJson(child, [...path, childKey]);
	}
	return deepFreeze(output);
}

function isStructuredToolResultRootPath(
	path: readonly JsonPathPart[],
): boolean {
	return (
		path.length === 4 &&
		path[0] === "input" &&
		typeof path[1] === "number" &&
		path[2] === "tool_result" &&
		path[3] === "structured"
	);
}

function redactStructuredToolResult(value: JsonValue): JsonValue {
	if (typeof value === "string") {
		return redactGeneratedRuntimeIdentities(redactString(value));
	}
	if (value === null || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	if (arrayIsArrayIntrinsic(value)) {
		return deepFreeze(value.map((entry) => redactStructuredToolResult(entry)));
	}
	const output = Object.create(null) as Record<string, JsonValue>;
	for (const [key, child] of objectEntriesIntrinsic(value)) {
		output[key] = redactStructuredToolResult(child);
	}
	return deepFreeze(output);
}

/** Generated runtime ids leave the authoring export as [REDACTED]; comparisons apply the same rule. */
export function redactGeneratedRuntimeIdentities(value: string): string {
	return value
		.replace(GENERATED_CAPTAIN_GRAPH_PREVIEW_WEB_CLIENT_COMMAND_ID, REDACTED)
		.replace(GENERATED_GRAPH_PREVIEW_WEB_CLIENT_COMMAND_ID, REDACTED)
		.replace(GENERATED_WEB_CLIENT_COMMAND_ID, REDACTED)
		.replace(GENERATED_GRAPH_VERSION_HASH_ID, REDACTED)
		.replace(GENERATED_NIMBLINGS_STORAGE_ID, REDACTED)
		.replace(GENERATED_IN_MEMORY_RUNTIME_ID, REDACTED)
		.replace(GENERATED_EFFECTIVE_POLICY_ID, REDACTED);
}

function isProtectedAuthoringPath(path: readonly JsonPathPart[]): boolean {
	// This content fingerprint distinguishes image inputs; it is not provider provenance.
	if (path.length === 5 && path[0] === "input" && typeof path[1] === "number" &&
		path[2] === "content" && typeof path[3] === "number" && path[4] === "sha256") {
		return true;
	}
	return (
		path[0] === "output_contract" ||
		(path[0] === "tools" &&
			typeof path[1] === "number" &&
			(path[2] === "input_schema" || path[2] === "provider_execution"))
	);
}

function shouldRedactAuthoringPath(path: readonly JsonPathPart[]): boolean {
	const key = path.at(-1);
	if (typeof key !== "string") {
		return (
			path[0] === "input" &&
			typeof path[1] === "number" &&
			path[2] === "tool_result" &&
			path[3] === "contentRefs"
		);
	}
	if (path.length === 1 && key === "model") return false;
	if (
		(path[0] === "tools" &&
			typeof path[1] === "number" &&
			key === "id" &&
			path.length === 3) ||
		(path[0] === "input" &&
			typeof path[1] === "number" &&
			path[2] === "tool_result" &&
			key === "toolId")
	) {
		return false;
	}
	if (path[0] === "provenance" && path.length === 2) return true;
	if (
		path[0] === "input" &&
		typeof path[1] === "number" &&
		path[2] === "provenance" &&
		(key === "ref" || key === "policy_id")
	) {
		return true;
	}
	if (
		path[0] === "input" &&
		typeof path[1] === "number" &&
		path[2] === "tool_result" &&
		key === "toolCallId"
	) {
		return true;
	}
	return isSensitiveKey(key);
}

function isSensitiveKey(key: string): boolean {
	const normalized = key
		.trim()
		.replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
		.toLowerCase()
		.replaceAll("-", "_");
	const sensitiveSuffixes = [
		"_api_key",
		"_api_token",
		"_credential",
		"_credentials",
		"_password",
		"_provider",
		"_provider_id",
		"_model",
		"_model_id",
		"_secret",
		"_token",
		"_session_id",
		"_conversation_id",
		"_turn_id",
		"_model_call_id",
		"_operation_id",
		"_actor_id",
		"_flow_run_id",
		"_node_run_id",
		"_graph_version_id",
		"_graph_node_id",
		"_tool_call_id",
		"_tool_invocation_id",
		"_message_id",
		"_content_ref",
		"_project_root",
		"_workspace_root",
	] as const;
	return (
		SENSITIVE_KEYS.has(normalized) ||
		sensitiveSuffixes.some((suffix) => normalized.endsWith(suffix)) ||
		normalized.endsWith("_id") ||
		normalized.endsWith("_sha256") ||
		normalized.endsWith("_hash")
	);
}

function redactString(value: string): string {
	return value
		.replace(/\bBearer\s+[^\s"']+/giu, "Bearer [REDACTED]")
		.replace(/\bsk-[A-Za-z0-9_-]{4,}\b/gu, REDACTED)
		.replace(
			/((?:[A-Za-z][A-Za-z0-9]*[_-])*(?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/giu,
			`$1${REDACTED}`,
		);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || arrayIsArrayIntrinsic(value)) return false;
	const prototype = objectGetPrototypeOfIntrinsic(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
	value: Readonly<Record<string, unknown>>,
	expected: readonly string[],
): boolean {
	const actual = objectKeysIntrinsic(value).sort();
	const normalized = [...expected].sort();
	return actual.length === normalized.length && actual.every((key, index) => key === normalized[index]);
}

function isOneOf<const T extends readonly string[]>(
	value: unknown,
	allowed: T,
): value is T[number] {
	return typeof value === "string" && allowed.includes(value);
}

function isSafeKey(value: unknown): value is string {
	return (
		typeof value === "string" &&
		SAFE_KEY.test(value) &&
		value !== "." &&
		value !== ".." &&
		!value.includes("..") &&
		!value.includes("\0")
	);
}

function isSafeRelativePath(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		!value ||
		value.length > 1_024 ||
		value.includes("\0") ||
		value.includes("\\") ||
		value.startsWith("/")
	) {
		return false;
	}
	const components = value.split("/");
	return components.every(
		(component) =>
			component.length > 0 &&
			component !== "." &&
			component !== ".." &&
			!component.includes(".."),
	);
}

function isForbiddenSeedPath(value: string): boolean {
	const components = value.toLowerCase().split("/");
	const basename = components.at(-1) ?? "";
	const stem = basename.replace(/\.[^.]+$/u, "");
	const extension = basename.slice(stem.length);
	const providerConfigSubject =
		/^(?:anthropic|credentials?|llm|models?|openai|providers?|secrets?)$/u;
	const configDirectory = components
		.slice(0, -1)
		.some((component) =>
			/^(?:\.config|config|configuration|settings)$/u.test(component),
		);
	const sensitiveConfigStem =
		/^(?:credentials?|secrets?)$/u.test(stem) ||
		/^(?:(?:anthropic|credentials?|llm|models?|openai|providers?|secrets?)[-_.](?:config|settings)|(?:config|settings)[-_.](?:anthropic|credentials?|llm|models?|openai|providers?|secrets?))$/u.test(
			stem,
		) ||
		(providerConfigSubject.test(stem) &&
			(configDirectory ||
				/^\.(?:conf|config|ini|json|toml|ya?ml)$/u.test(extension)));
	return (
		components.includes(".nimblings") ||
		basename === ".env" ||
		basename.startsWith(".env.") ||
		sensitiveConfigStem ||
		basename === "scenario.json" ||
		basename === "conversation.jsonl" ||
		basename === "metadata.json" ||
		/^(?:expected[-_.]|tool[-_.]?results?|guard[-_.]?results?|runtime[-_.]?state|recording[-_.]?)/u.test(
			basename,
		)
	);
}

function containsCredentialMaterial(value: string): boolean {
	return (
		/\bBearer\s+[^\s"']+/iu.test(value) ||
		/\bsk-[A-Za-z0-9_-]{4,}\b/u.test(value) ||
		/(?:^|[\r\n,;{])[\t ]*(?:export[\t ]+)?["']?(?:[A-Z][A-Z0-9]*[_-])*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD)["']?[\t ]*[:=]/mu.test(
			value,
		) ||
		/(?:^|[\r\n,{])[\t ]*["']?(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:api[_-]?key|token|secret|password)["']?[\t ]*[:=]/imu.test(
			value,
		)
	);
}

function isPositiveOrdinal(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 1 &&
		value <= 1_000_000
	);
}

function isTimeout(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 1 &&
		value <= 180_000
	);
}

function isBoundedNonblankText(value: string): boolean {
	return value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= POLICY.max_text_bytes;
}

function decodeUtf8(buffer: Buffer, file: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		fail("INVALID_UTF8", "Normalized Scenario files must contain valid UTF-8.", { file });
	}
}

function jsonNestingExceeds(input: string, maximum: number): boolean {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (const character of input) {
		if (inString) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') inString = true;
		else if (character === "{" || character === "[") {
			depth += 1;
			if (depth > maximum) return true;
		} else if (character === "}" || character === "]") {
			depth = Math.max(0, depth - 1);
		}
	}
	return false;
}

function hasDuplicateJsonMemberName(input: string): boolean {
	let cursor = 0;
	let duplicate = false;
	const skipWhitespace = (): void => {
		while (cursor < input.length && /\s/u.test(input[cursor] ?? "")) cursor += 1;
	};
	const parseString = (): string => {
		const start = cursor;
		if (input[cursor] !== '"') throw new Error("invalid JSON string");
		cursor += 1;
		let escaped = false;
		while (cursor < input.length) {
			const character = input[cursor] ?? "";
			cursor += 1;
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') return JSON.parse(input.slice(start, cursor)) as string;
		}
		throw new Error("unterminated JSON string");
	};
	const parsePrimitive = (): void => {
		const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(
			input.slice(cursor),
		);
		if (!match) throw new Error("invalid JSON primitive");
		cursor += match[0].length;
	};
	const parseValue = (): void => {
		skipWhitespace();
		const token = input[cursor];
		if (token === '"') {
			parseString();
			return;
		}
		if (token === "{") {
			cursor += 1;
			skipWhitespace();
			const keys = new Set<string>();
			if (input[cursor] === "}") {
				cursor += 1;
				return;
			}
			while (cursor < input.length) {
				skipWhitespace();
				const key = parseString();
				if (keys.has(key)) duplicate = true;
				keys.add(key);
				skipWhitespace();
				if (input[cursor] !== ":") throw new Error("missing JSON colon");
				cursor += 1;
				parseValue();
				skipWhitespace();
				if (input[cursor] === "}") {
					cursor += 1;
					return;
				}
				if (input[cursor] !== ",") throw new Error("missing JSON comma");
				cursor += 1;
			}
			throw new Error("unterminated JSON object");
		}
		if (token === "[") {
			cursor += 1;
			skipWhitespace();
			if (input[cursor] === "]") {
				cursor += 1;
				return;
			}
			while (cursor < input.length) {
				parseValue();
				skipWhitespace();
				if (input[cursor] === "]") {
					cursor += 1;
					return;
				}
				if (input[cursor] !== ",") throw new Error("missing JSON comma");
				cursor += 1;
			}
			throw new Error("unterminated JSON array");
		}
		parsePrimitive();
	};
	try {
		parseValue();
		skipWhitespace();
		return cursor === input.length && duplicate;
	} catch {
		return false;
	}
}

function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
	for (const key of reflectOwnKeysIntrinsic(value as object)) {
		deepFreeze((value as Record<PropertyKey, unknown>)[key]);
	}
	return Object.freeze(value);
}

function fail(
	code: ScenarioInputDiagnosticCode,
	message: string,
	context: Omit<ScenarioInputDiagnostic, "code" | "message"> = {},
): never {
	throw new ScenarioInputError([
		{
			code,
			...context,
			message: message.length <= 240 ? message : `${message.slice(0, 237)}...`,
		},
	]);
}

type AuthoredGraph = { aiNodeIds: string[]; nodeIds: ReadonlySet<string>; source: string | undefined };

/**
 * The nodes a Captain graph.create/update call writes, and the Graph source text it leaves, the way the graph tools read
 * it: a replacement update applies to the previous call's source, and an update keeps existing node IDs. Whether a call fits the tools the model
 * actually saw is checked when it is replayed.
 */
function authoredGraph(args: JsonValue, previous: AuthoredGraph | undefined): AuthoredGraph | undefined {
	const fromRevision = (revision: AuthoredGraphRevision): AuthoredGraph => {
		const exported = exportGraphSource(revision);
		return {
			aiNodeIds: revision.draft_graph.nodes.filter((node) => node.kind === "AINode").map((node) => node.graph_node_id),
			nodeIds: new Set(revision.draft_graph.nodes.map((node) => node.graph_node_id)),
			source: exported.ok ? exported.text : undefined,
		};
	};
	let text: string | undefined;
	const create = GraphSourceCreateArgsSchema.safeParse(args);
	if (create.success) text = create.data.source;
	else {
		const update = GraphSourceUpdateArgsSchema.safeParse(args);
		if (!update.success || !previous) return undefined;
		if (update.data.source !== undefined) text = update.data.source;
		else if (previous.source !== undefined) {
			const applied = applyGraphSourceReplacements(previous.source, update.data.replacements ?? []);
			if (!applied.ok) return undefined;
			text = applied.text;
		}
	}
	if (text === undefined) return undefined;
	const parsed = parseGraphSource(text, create.success ? {} : { retainedNodeIds: previous?.nodeIds });
	// The saved revision keeps the text as written, which the next replacements apply to.
	return parsed.ok ? { ...fromRevision(parsed.revision), source: text } : undefined;
}
