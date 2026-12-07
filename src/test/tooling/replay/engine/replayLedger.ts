import { backgroundAgentAdmissionWaitMatches } from "./backgroundAgentCausality";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { CONTEXT_COMPACTION_REQUEST_PROMPT } from "../../../../prompts";
import { validateJsonSchemaLite, SHELL_EXIT_NOTICE_ID_PREFIX, REMINDER_NOTICE_ID_PREFIX } from "../../../../core";
import type {
	ModelAdapterCallContext,
	ModelCallPersistence,
	ModelCallPersistenceEvent,
	ModelRequest,
	ModelResponse,
} from "../../../../model";
import { type SessionDbHandle, stableJson } from "../../../../storage";
import type { ActionTimeoutContext } from "./waitObserver";
import { isReplayAsyncWait } from "./scenarioAsyncContracts";
import { automaticCaptainTurnSource, readAutomaticCaptainTurnProof } from "./runtimeNoticeAuthority";
import { admitRuntimeReferences, runtimeReferences } from "./runtimeReferenceManifest";
import { buildResponseProvenanceReport, scenarioResponseProvenance } from "./responseProvenance";
import {
	type HistoricalModelCallRevalidator,
	type ModelCallChannelResolution,
	ModelCallChannelResolverError,
	resolveModelCallChannel,
	resolveScenarioToolInvocation,
	revalidateHistoricalModelCallChannel,
	withHistoricalModelCallRevalidator,
} from "./modelCallChannelResolver";
import {
	type AuthoringWaitingResponse,
	isAuthenticAuthoringWaitingResponse,
	type LoadedScenarioInput,
	parseScenarioInputDocuments,
	type ScenarioChannel,
} from "./scenarioInput";

export type ReplayTerminalStatus =
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type ReplayLedgerErrorCode =
	| "ARTIFACT_PATH_INVALID"
	| "SIDECAR_ALREADY_EXISTS"
	| "SIDECAR_NOT_FOUND"
	| "SIDECAR_NOT_REGULAR"
	| "SIDECAR_SCHEMA_INVALID"
	| "RUN_NOT_FOUND"
	| "RUN_ID_INVALID"
	| "RUN_NOT_RUNNING"
	| "RUN_FAILED"
	| "RUN_COMPLETION_INVALID"
	| "SCENARIO_INPUT_CHANGED"
	| "MODEL_CALL_ROUTE_INVALID"
	| "PRODUCT_MODEL_CALL_INVALID"
	| "PRODUCT_ROUTE_CHANGED"
	| "ROUTE_PROJECTION_MISMATCH"
	| "RESPONSE_MISSING"
	| "RESPONSE_ALREADY_CLAIMED"
	| "RESPONSE_TERMINAL"
	| "DUPLICATE_MODEL_CALL"
	| "RESPONSE_COORDINATE_CONFLICT"
	| "TOOL_NOT_VISIBLE"
	| "REQUEST_PURPOSE_MISMATCH"
	| "TOOL_VISIBLE_AMBIGUOUS"
	| "TOOL_ARGUMENT_SCHEMA_INVALID"
	| "PRODUCT_TERMINAL_MISSING"
	| "PRODUCT_TERMINAL_CONFLICT"
	| "SIDECAR_FINALIZATION_CONFLICT"
	| "CLAIMED_WITHOUT_PRODUCT_TERMINAL"
	| "UNEXPLAINED_CLAIMED_RESPONSE"
	| "ILLEGAL_STATE_REGRESSION"
	| "CAUSAL_LINK_INVALID"
	| "EXPORT_PATH_INVALID";

export class ReplayLedgerError extends Error {
	readonly code: ReplayLedgerErrorCode;
	readonly details: Readonly<Record<string, unknown>>;

	constructor(
		code: ReplayLedgerErrorCode,
		message: string,
		details: Readonly<Record<string, unknown>> = {},
	) {
		super(message);
		this.name = "ReplayLedgerError";
		this.code = code;
		this.details = deepFreeze({ ...details });
	}
}

/** Deterministic seams used only by the focused sidecar tests. */
export type ReplayLedgerFaults = Readonly<{
	after_initialization_response_insert?: () => void;
	before_claim_transaction?: () => void | Promise<void>;
	after_claim_commit?: () => void | Promise<void>;
	before_sidecar_finalization?: () => void;
	after_route_terminal_update?: () => void;
	after_sidecar_finalization_commit?: () => void;
}>;

export type InitializeReplayLedgerInput = Readonly<{
	artifact_path: string;
	run_id: string;
	scenario_input: LoadedScenarioInput;
	now?: () => string;
	faults?: ReplayLedgerFaults;
}>;

export type OpenReplayLedgerInput = Readonly<{
	artifact_path: string;
	run_id: string;
	product_db: SessionDbHandle;
	now?: () => string;
	faults?: ReplayLedgerFaults;
}>;

export type ReplayResponseClaimInput = Readonly<{
	scenario_input: LoadedScenarioInput;
	request: ModelRequest;
	call_context: ModelAdapterCallContext;
	product_db: SessionDbHandle;
}>;

export type ReplayClaimedResponse = Readonly<{
	entry_id: string;
	channel_id: string;
	turn_ordinal: number;
	call_ordinal: number;
	response: Readonly<ModelResponse>;
}>;

export type ReplayFinalizationResult = Readonly<{
	kind: "finalized" | "already_finalized";
	model_call_id: string;
	terminal_status: ReplayTerminalStatus;
	terminal_at: string;
}>;

declare const authoringTimeoutMissingCallBoundaryBrand: unique symbol;

export type AuthoringTimeoutMissingCallBoundary = Readonly<{
	[authoringTimeoutMissingCallBoundaryBrand]: never;
}>;

declare const authoringActionMissingCallBoundaryBrand: unique symbol;

export type AuthoringActionMissingCallBoundary = Readonly<{
	[authoringActionMissingCallBoundaryBrand]: never;
}>;

export type AuthoringWaitRegistryEvidence = Readonly<{
	model_call_id: string;
	operation_id: string;
	request_ref: string;
	coordinate: Readonly<{
		channel_id: string;
		turn_ordinal: number;
		call_ordinal: number;
	}>;
	waiting: AuthoringWaitingResponse;
}>;

type AuthoringTimeoutMissingCallDetails = Readonly<{
	ledger: ReplayLedger;
	context: ActionTimeoutContext;
	identity_fingerprint: string;
	model_call_id: string;
	operation_id: string;
	request_ref: string;
	coordinate: AuthoringWaitRegistryEvidence["coordinate"];
}>;

type AuthoringActionMissingCallDetails =
	AuthoringTimeoutMissingCallDetails;

const authoringTimeoutMissingCallDetails = new WeakMap<
	object,
	AuthoringTimeoutMissingCallDetails
>();
const authoringActionMissingCallDetails = new WeakMap<
	object,
	AuthoringActionMissingCallDetails
>();

type ReplayRunRow = {
	run_id: string;
	scenario_id: string;
	input_schema_version: number;
	input_state: string;
	status: "initializing" | "running" | "completed" | "failed";
	started_at: string;
	finished_at: string | null;
	failure_code: string | null;
	scenario_snapshot_json: string;
	conversation_snapshot_jsonl: string;
	response_provenance_json?: string | null;
	runtime_references_json?: string | null;
};

type ReplayResponseRow = {
	run_id: string;
	scenario_id: string;
	entry_id: string;
	source_line: number;
	channel_id: string;
	turn_ordinal: number;
	call_ordinal: number;
	response_json: string;
	state:
		| "available"
		| "claimed"
		| "completed"
		| "failed"
		| "cancelled"
		| "interrupted";
	claimed_at: string | null;
	terminal_at: string | null;
	failure_code: string | null;
};

type ReplayRouteRow = {
	run_id: string;
	scenario_id: string;
	model_call_id: string;
	operation_id: string;
	request_ref: string;
	model_call_created_event_seq: number;
	channel_id: string | null;
	channel_kind: ScenarioChannel["kind"] | null;
	graph_id: string | null;
	graph_version_id: string | null;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_node_id: string | null;
	node_attempt: number | null;
	actor_id: string | null;
	actor_discriminator: "actor_default_ai_node" | null;
	conversation_id: string | null;
	turn_id: string | null;
	agent_spawn_id: string | null;
	child_turn_id: string | null;
	child_input_item_id: string | null;
	parent_channel_id: string | null;
	parent_turn_ordinal: number | null;
	parent_call_ordinal: number | null;
	parent_model_call_id: string | null;
	spawn_tool_invocation_id: string | null;
	spawn_model_tool_call_id: string | null;
	child_actor_id: string | null;
	child_conversation_id: string | null;
	teammate_id: string | null;
	same_actor_as_channel_id: string | null;
	reused_actor_id: string | null;
	prior_agent_spawn_id: string | null;
	route_source: "captain" | "graph_node" | "spawn_lineage" | "teammate_direct" | null;
	turn_ordinal: number | null;
	call_ordinal: number | null;
	response_entry_id: string | null;
	resolution_json: string | null;
	route_status: "matched" | "missing" | "ambiguous" | "invalid";
	terminal_status: "pending" | ReplayTerminalStatus;
	failure_code: string | null;
	terminal_failure_code: string | null;
	observed_at: string;
	terminal_at: string | null;
	product_terminal_event_seq: number | null;
	product_terminal_event_type: string | null;
	terminal_error_json: string | null;
};

const MATCHED_ROUTE_PROJECTION_KEYS = [
	"run_id",
	"scenario_id",
	"model_call_id",
	"operation_id",
	"request_ref",
	"model_call_created_event_seq",
	"channel_id",
	"channel_kind",
	"graph_id",
	"graph_version_id",
	"flow_run_id",
	"node_run_id",
	"graph_node_id",
	"node_attempt",
	"actor_id",
	"actor_discriminator",
	"conversation_id",
	"turn_id",
	"agent_spawn_id",
	"child_turn_id",
	"child_input_item_id",
	"parent_channel_id",
	"parent_turn_ordinal",
	"parent_call_ordinal",
	"parent_model_call_id",
	"spawn_tool_invocation_id",
	"spawn_model_tool_call_id",
	"child_actor_id",
	"child_conversation_id",
	"teammate_id",
	"same_actor_as_channel_id",
	"reused_actor_id",
	"prior_agent_spawn_id",
	"route_source",
	"turn_ordinal",
	"call_ordinal",
	"response_entry_id",
	"resolution_json",
	"route_status",
] as const satisfies readonly (keyof ReplayRouteRow)[];

type MatchedRouteProjection = Readonly<
	Pick<ReplayRouteRow, (typeof MATCHED_ROUTE_PROJECTION_KEYS)[number]>
>;

type ProductModelCallEvidence = Readonly<{
	model_call_id: string;
	operation_id: string;
	request_ref: string;
	created_event_seq: number;
	last_event_seq: number;
	operation_status: string;
	outcome: string | null;
	response_ref: string | null;
	error_json: string | null;
}>;

type ProductTerminalEvidence = Readonly<{
	terminal_status: ReplayTerminalStatus;
	terminal_at: string;
	terminal_failure_code: string | null;
	terminal_error_json: string | null;
	product_terminal_event_seq: number;
	product_terminal_event_type: "operation.terminal";
}>;

const SCHEMA_SQL = `
CREATE TABLE replay_runs (
  run_id TEXT PRIMARY KEY CHECK (length(trim(run_id)) > 0),
  scenario_id TEXT NOT NULL CHECK (length(trim(scenario_id)) > 0),
  input_schema_version INTEGER NOT NULL CHECK (input_schema_version = 1),
  input_state TEXT NOT NULL CHECK (
    input_state IN ('design_seed', 'authoring', 'strict_ready')
  ),
  status TEXT NOT NULL CHECK (
    status IN ('initializing', 'running', 'completed', 'failed')
  ),
  started_at TEXT NOT NULL CHECK (length(trim(started_at)) > 0),
  finished_at TEXT NULL,
  failure_code TEXT NULL,
  scenario_snapshot_json TEXT NOT NULL CHECK (json_valid(scenario_snapshot_json) = 1),
  conversation_snapshot_jsonl TEXT NOT NULL,
  runtime_references_json TEXT NULL CHECK (runtime_references_json IS NULL OR json_valid(runtime_references_json) = 1),
  response_provenance_json TEXT NULL CHECK (response_provenance_json IS NULL OR json_valid(response_provenance_json) = 1),
  UNIQUE (run_id, scenario_id),
  CHECK (
    (status IN ('initializing', 'running') AND finished_at IS NULL AND failure_code IS NULL) OR
    (status = 'completed' AND finished_at IS NOT NULL AND failure_code IS NULL) OR
    (status = 'failed' AND finished_at IS NOT NULL AND length(trim(failure_code)) > 0)
  )
);

CREATE TABLE replay_channels (
  run_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  channel_id TEXT NOT NULL CHECK (length(trim(channel_id)) > 0),
  channel_kind TEXT NOT NULL CHECK (
    channel_kind IN ('captain', 'graph_ai_node', 'spawned_agent', 'teammate_direct')
  ),
  actor_key TEXT NOT NULL CHECK (length(trim(actor_key)) > 0),
  parent_channel_id TEXT NULL,
  parent_turn_ordinal INTEGER NULL CHECK (parent_turn_ordinal > 0),
  parent_call_ordinal INTEGER NULL CHECK (parent_call_ordinal > 0),
  same_actor_as_channel_id TEXT NULL,
  graph_binding_id TEXT NULL,
  graph_node_id TEXT NULL,
  spawn_tool_call_id TEXT NULL,
  expected_actor_kind TEXT NULL CHECK (
    expected_actor_kind IS NULL OR
    expected_actor_kind IN ('captain', 'ordinary', 'nimbling', 'teammate')
  ),
  expected_teammate_id TEXT NULL,
  status TEXT NOT NULL CHECK (status IN ('declared', 'observed', 'invalid')),
  failure_code TEXT NULL,
  created_at TEXT NOT NULL,
  verified_at TEXT NULL,
  PRIMARY KEY (run_id, channel_id),
  FOREIGN KEY (run_id, scenario_id)
    REFERENCES replay_runs(run_id, scenario_id),
  FOREIGN KEY (run_id, parent_channel_id)
    REFERENCES replay_channels(run_id, channel_id)
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (run_id, same_actor_as_channel_id)
    REFERENCES replay_channels(run_id, channel_id)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (
    (expected_teammate_id IS NULL) OR
    (length(trim(expected_teammate_id)) > 0 AND expected_actor_kind = 'teammate')
  ),
  CHECK (
    (
      channel_kind = 'captain' AND channel_id = 'captain' AND actor_key = 'captain' AND
      parent_channel_id IS NULL AND parent_turn_ordinal IS NULL AND
      parent_call_ordinal IS NULL AND same_actor_as_channel_id IS NULL AND
      graph_binding_id IS NULL AND graph_node_id IS NULL AND
      spawn_tool_call_id IS NULL AND
      expected_actor_kind IS NULL AND expected_teammate_id IS NULL
    ) OR (
      channel_kind = 'graph_ai_node' AND
      length(trim(graph_binding_id)) > 0 AND
      length(trim(graph_node_id)) > 0 AND
      parent_channel_id IS NULL AND parent_turn_ordinal IS NULL AND
      parent_call_ordinal IS NULL AND same_actor_as_channel_id IS NULL AND
      spawn_tool_call_id IS NULL
    ) OR (
      channel_kind = 'teammate_direct' AND expected_actor_kind = 'teammate' AND expected_teammate_id IS NOT NULL AND
      parent_channel_id IS NULL AND parent_turn_ordinal IS NULL AND parent_call_ordinal IS NULL AND
      same_actor_as_channel_id IS NULL AND graph_binding_id IS NULL AND graph_node_id IS NULL AND spawn_tool_call_id IS NULL
    ) OR (
      channel_kind = 'spawned_agent' AND graph_binding_id IS NULL AND
      graph_node_id IS NULL AND
      length(trim(parent_channel_id)) > 0 AND parent_turn_ordinal > 0 AND
      parent_call_ordinal > 0 AND length(trim(spawn_tool_call_id)) > 0
    )
  )
);

CREATE TABLE replay_response_entries (
  run_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  entry_id TEXT NOT NULL CHECK (length(trim(entry_id)) > 0),
  source_line INTEGER NOT NULL CHECK (source_line > 0),
  channel_id TEXT NOT NULL,
  turn_ordinal INTEGER NOT NULL CHECK (turn_ordinal > 0),
  call_ordinal INTEGER NOT NULL CHECK (call_ordinal > 0),
  response_json TEXT NOT NULL CHECK (json_valid(response_json) = 1),
  state TEXT NOT NULL CHECK (
    state IN (
      'available', 'claimed', 'completed', 'failed', 'cancelled', 'interrupted'
    )
  ),
  claimed_at TEXT NULL,
  terminal_at TEXT NULL,
  failure_code TEXT NULL,
  PRIMARY KEY (run_id, entry_id),
  UNIQUE (run_id, channel_id, turn_ordinal, call_ordinal),
  UNIQUE (
    run_id, scenario_id, entry_id, channel_id, turn_ordinal, call_ordinal
  ),
  FOREIGN KEY (run_id, scenario_id)
    REFERENCES replay_runs(run_id, scenario_id),
  FOREIGN KEY (run_id, channel_id)
    REFERENCES replay_channels(run_id, channel_id),
  CHECK (
    (state = 'available' AND claimed_at IS NULL AND terminal_at IS NULL AND failure_code IS NULL) OR
    (state = 'claimed' AND claimed_at IS NOT NULL AND terminal_at IS NULL AND failure_code IS NULL) OR
    (state = 'completed' AND claimed_at IS NOT NULL AND terminal_at IS NOT NULL AND failure_code IS NULL) OR
    (state = 'failed' AND claimed_at IS NOT NULL AND terminal_at IS NOT NULL AND length(trim(failure_code)) > 0) OR
    (state IN ('cancelled', 'interrupted') AND claimed_at IS NOT NULL AND terminal_at IS NOT NULL AND failure_code IS NULL)
  )
);

CREATE TABLE replay_model_call_routes (
  run_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  model_call_id TEXT NOT NULL CHECK (length(trim(model_call_id)) > 0),
  operation_id TEXT NOT NULL CHECK (length(trim(operation_id)) > 0),
  request_ref TEXT NOT NULL CHECK (length(trim(request_ref)) > 0),
  model_call_created_event_seq INTEGER NOT NULL CHECK (model_call_created_event_seq > 0),
  channel_id TEXT NULL,
  channel_kind TEXT NULL CHECK (
    channel_kind IS NULL OR channel_kind IN ('captain', 'graph_ai_node', 'spawned_agent', 'teammate_direct')
  ),
  graph_id TEXT NULL,
  graph_version_id TEXT NULL,
  flow_run_id TEXT NULL,
  node_run_id TEXT NULL,
  graph_node_id TEXT NULL,
  node_attempt INTEGER NULL CHECK (node_attempt > 0),
  actor_id TEXT NULL,
  actor_discriminator TEXT NULL CHECK (
    actor_discriminator IS NULL OR actor_discriminator = 'actor_default_ai_node'
  ),
  conversation_id TEXT NULL,
  turn_id TEXT NULL,
  agent_spawn_id TEXT NULL,
  child_turn_id TEXT NULL,
  child_input_item_id TEXT NULL,
  parent_channel_id TEXT NULL,
  parent_turn_ordinal INTEGER NULL CHECK (parent_turn_ordinal > 0),
  parent_call_ordinal INTEGER NULL CHECK (parent_call_ordinal > 0),
  parent_model_call_id TEXT NULL,
  spawn_tool_invocation_id TEXT NULL,
  spawn_model_tool_call_id TEXT NULL,
  child_actor_id TEXT NULL,
  child_conversation_id TEXT NULL,
  teammate_id TEXT NULL,
  same_actor_as_channel_id TEXT NULL,
  reused_actor_id TEXT NULL,
  prior_agent_spawn_id TEXT NULL,
  route_source TEXT NULL CHECK (
    route_source IS NULL OR route_source IN ('captain', 'graph_node', 'spawn_lineage', 'teammate_direct')
  ),
  turn_ordinal INTEGER NULL CHECK (turn_ordinal > 0),
  call_ordinal INTEGER NULL CHECK (call_ordinal > 0),
  response_entry_id TEXT NULL,
  resolution_json TEXT NULL CHECK (resolution_json IS NULL OR json_valid(resolution_json) = 1),
  route_status TEXT NOT NULL CHECK (
    route_status IN ('matched', 'missing', 'ambiguous', 'invalid')
  ),
  terminal_status TEXT NOT NULL CHECK (
    terminal_status IN ('pending', 'completed', 'failed', 'cancelled', 'interrupted')
  ),
  failure_code TEXT NULL,
  terminal_failure_code TEXT NULL,
  observed_at TEXT NOT NULL,
  terminal_at TEXT NULL,
  product_terminal_event_seq INTEGER NULL CHECK (product_terminal_event_seq > 0),
  product_terminal_event_type TEXT NULL CHECK (
    product_terminal_event_type IS NULL OR product_terminal_event_type = 'operation.terminal'
  ),
  terminal_error_json TEXT NULL CHECK (
    terminal_error_json IS NULL OR json_valid(terminal_error_json) = 1
  ),
  PRIMARY KEY (run_id, model_call_id),
  FOREIGN KEY (run_id, scenario_id)
    REFERENCES replay_runs(run_id, scenario_id),
  FOREIGN KEY (run_id, channel_id)
    REFERENCES replay_channels(run_id, channel_id),
  FOREIGN KEY (
    run_id, scenario_id, response_entry_id,
    channel_id, turn_ordinal, call_ordinal
  ) REFERENCES replay_response_entries(
    run_id, scenario_id, entry_id,
    channel_id, turn_ordinal, call_ordinal
  ),
  CHECK (
    (
      route_status = 'matched' AND response_entry_id IS NOT NULL AND
      channel_id IS NOT NULL AND channel_kind IS NOT NULL AND
      turn_ordinal IS NOT NULL AND call_ordinal IS NOT NULL AND
      resolution_json IS NOT NULL AND
      ((actor_id IS NOT NULL AND actor_discriminator IS NULL) OR
       (actor_id IS NULL AND actor_discriminator = 'actor_default_ai_node')) AND
      conversation_id IS NOT NULL AND turn_id IS NOT NULL
    ) OR
    (route_status <> 'matched' AND response_entry_id IS NULL)
  ),
  CHECK (
    route_status <> 'matched' OR
    (
      ((channel_kind = 'captain' AND route_source = 'captain') OR (channel_kind = 'teammate_direct' AND route_source = 'teammate_direct')) AND
      actor_id IS NOT NULL AND actor_discriminator IS NULL AND
      graph_id IS NULL AND graph_version_id IS NULL AND flow_run_id IS NULL AND
      node_run_id IS NULL AND graph_node_id IS NULL AND node_attempt IS NULL AND
      agent_spawn_id IS NULL AND child_turn_id IS NULL AND
      child_input_item_id IS NULL AND parent_channel_id IS NULL AND
      parent_turn_ordinal IS NULL AND parent_call_ordinal IS NULL AND
      parent_model_call_id IS NULL AND spawn_tool_invocation_id IS NULL AND
      spawn_model_tool_call_id IS NULL AND child_actor_id IS NULL AND
      child_conversation_id IS NULL AND teammate_id IS NULL AND
      same_actor_as_channel_id IS NULL AND
      reused_actor_id IS NULL AND prior_agent_spawn_id IS NULL
    ) OR (
      channel_kind = 'graph_ai_node' AND route_source = 'graph_node' AND
      graph_id IS NOT NULL AND graph_version_id IS NOT NULL AND flow_run_id IS NOT NULL AND
      node_run_id IS NOT NULL AND graph_node_id IS NOT NULL AND node_attempt IS NOT NULL AND
      agent_spawn_id IS NULL AND child_turn_id IS NULL AND
      child_input_item_id IS NULL AND parent_channel_id IS NULL AND
      parent_turn_ordinal IS NULL AND parent_call_ordinal IS NULL AND
      parent_model_call_id IS NULL AND spawn_tool_invocation_id IS NULL AND
      spawn_model_tool_call_id IS NULL AND child_actor_id IS NULL AND
      child_conversation_id IS NULL AND teammate_id IS NULL AND
      same_actor_as_channel_id IS NULL AND
      reused_actor_id IS NULL AND prior_agent_spawn_id IS NULL
    ) OR (
      channel_kind = 'spawned_agent' AND route_source = 'spawn_lineage' AND
      actor_id IS NOT NULL AND actor_discriminator IS NULL AND
      agent_spawn_id IS NOT NULL AND child_turn_id IS NOT NULL AND
      child_input_item_id IS NOT NULL AND parent_channel_id IS NOT NULL AND
      parent_turn_ordinal IS NOT NULL AND parent_call_ordinal IS NOT NULL AND
      parent_model_call_id IS NOT NULL AND spawn_tool_invocation_id IS NOT NULL AND
      spawn_model_tool_call_id IS NOT NULL AND child_actor_id IS NOT NULL AND
      child_conversation_id IS NOT NULL AND
      (
        (graph_id IS NULL AND graph_version_id IS NULL AND flow_run_id IS NULL AND node_run_id IS NULL AND
         graph_node_id IS NULL AND node_attempt IS NULL) OR
        (graph_id IS NOT NULL AND graph_version_id IS NOT NULL AND flow_run_id IS NOT NULL AND node_run_id IS NOT NULL AND
         graph_node_id IS NOT NULL AND node_attempt IS NOT NULL)
      )
    )
  ),
  CHECK (teammate_id IS NULL OR length(trim(teammate_id)) > 0),
  CHECK (
    (
      same_actor_as_channel_id IS NULL AND reused_actor_id IS NULL AND
      prior_agent_spawn_id IS NULL
    ) OR (
      same_actor_as_channel_id IS NOT NULL AND reused_actor_id IS NOT NULL AND
      prior_agent_spawn_id IS NOT NULL AND
      length(trim(same_actor_as_channel_id)) > 0 AND
      length(trim(reused_actor_id)) > 0 AND
      length(trim(prior_agent_spawn_id)) > 0
    )
  ),
  CHECK (
    channel_kind <> 'spawned_agent' OR
    (
      agent_spawn_id = spawn_tool_invocation_id AND
      (
        same_actor_as_channel_id IS NULL OR
        (
          reused_actor_id = child_actor_id AND
          prior_agent_spawn_id <> agent_spawn_id
        )
      )
    )
  ),
  CHECK (
    (terminal_status = 'pending' AND terminal_at IS NULL AND
     product_terminal_event_seq IS NULL AND
     product_terminal_event_type IS NULL AND terminal_failure_code IS NULL AND
     terminal_error_json IS NULL) OR
    (terminal_status = 'completed' AND terminal_at IS NOT NULL AND
     product_terminal_event_seq IS NOT NULL AND
     product_terminal_event_type = 'operation.terminal' AND
     terminal_failure_code IS NULL AND terminal_error_json IS NULL) OR
    (terminal_status = 'failed' AND terminal_at IS NOT NULL AND
     product_terminal_event_seq IS NOT NULL AND
     product_terminal_event_type = 'operation.terminal' AND
     length(trim(terminal_failure_code)) > 0) OR
    (terminal_status = 'cancelled' AND terminal_at IS NOT NULL AND
     product_terminal_event_seq IS NOT NULL AND
     product_terminal_event_type = 'operation.terminal' AND
     terminal_failure_code IS NULL AND terminal_error_json IS NULL) OR
    (terminal_status = 'interrupted' AND terminal_at IS NOT NULL AND
     product_terminal_event_seq IS NOT NULL AND
     product_terminal_event_type = 'operation.terminal' AND
     terminal_failure_code IS NULL AND terminal_error_json IS NULL)
  )
);

CREATE UNIQUE INDEX replay_one_model_call_per_response
  ON replay_model_call_routes(run_id, response_entry_id)
  WHERE response_entry_id IS NOT NULL;

CREATE TABLE replay_causal_links (
  run_id TEXT NOT NULL,
  link_id TEXT NOT NULL CHECK (length(trim(link_id)) > 0),
  link_kind TEXT NOT NULL CHECK (length(trim(link_kind)) > 0),
  source_kind TEXT NOT NULL CHECK (length(trim(source_kind)) > 0),
  source_id TEXT NOT NULL CHECK (length(trim(source_id)) > 0),
  target_kind TEXT NOT NULL CHECK (length(trim(target_kind)) > 0),
  target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
  status TEXT NOT NULL CHECK (status IN ('verified', 'failed')),
  verified_event_seq INTEGER NULL CHECK (verified_event_seq > 0),
  failure_code TEXT NULL,
  PRIMARY KEY (run_id, link_id),
  FOREIGN KEY (run_id) REFERENCES replay_runs(run_id),
  CHECK (
    (status = 'verified' AND failure_code IS NULL) OR
    (status = 'failed' AND verified_event_seq IS NULL AND length(trim(failure_code)) > 0)
  )
);
`;

export function initializeReplayLedger(
	input: InitializeReplayLedgerInput,
): ReplayLedger {
	assertRunId(input.run_id);
	assertNewArtifactPath(input.artifact_path);
	const snapshots = normalizedSnapshots(input.scenario_input);
	mkdirSync(dirname(input.artifact_path), { recursive: true });
	const sqlite = openSidecarConnection(input.artifact_path);
	try {
		sqlite.exec(SCHEMA_SQL);
		beginImmediate(sqlite);
		try {
			const now = (input.now ?? defaultNow)();
			sqlite
				.query(
					`INSERT INTO replay_runs (
					   run_id, scenario_id, input_schema_version, input_state,
					   status, started_at, scenario_snapshot_json,
					   conversation_snapshot_jsonl, response_provenance_json, runtime_references_json
					 ) VALUES (
					   @run_id, @scenario_id, 1, @input_state,
					   'initializing', @started_at, @scenario_snapshot_json,
					   @conversation_snapshot_jsonl, @response_provenance_json, @runtime_references_json
					 )`,
				)
				.run({
					run_id: input.run_id,
					scenario_id: snapshots.loaded.scenario.scenario_id,
					input_state: snapshots.loaded.scenario.input_state,
					started_at: now,
					scenario_snapshot_json: snapshots.scenario,
					conversation_snapshot_jsonl: snapshots.conversation,
					runtime_references_json: JSON.stringify(runtimeReferences(snapshots.loaded)),
					response_provenance_json: scenarioResponseProvenance(snapshots.loaded) ? JSON.stringify(scenarioResponseProvenance(snapshots.loaded)) : null,
				});
			for (const channel of snapshots.loaded.scenario.channels) {
				insertChannel(sqlite, input.run_id, snapshots.loaded, channel, now);
			}
			for (const [index, entry] of snapshots.loaded.conversation.entries()) {
				if (entry.kind !== "model_response") continue;
				sqlite
					.query(
						`INSERT INTO replay_response_entries (
						   run_id, scenario_id, entry_id, source_line, channel_id,
						   turn_ordinal, call_ordinal, response_json, state
						 ) VALUES (
						   @run_id, @scenario_id, @entry_id, @source_line, @channel_id,
						   @turn_ordinal, @call_ordinal, @response_json, 'available'
						 )`,
					)
					.run({
						run_id: input.run_id,
						scenario_id: snapshots.loaded.scenario.scenario_id,
						entry_id: entry.entry_id,
						source_line: index + 1,
						channel_id: entry.channel_id,
						turn_ordinal: entry.turn_ordinal,
						call_ordinal: entry.call_ordinal,
						response_json: stableJson(entry),
					});
				input.faults?.after_initialization_response_insert?.();
			}
			const running = sqlite
				.query(
					`UPDATE replay_runs SET status = 'running'
					 WHERE run_id = ? AND status = 'initializing'`,
				)
				.run(input.run_id);
			if (running.changes !== 1) {
				throw new ReplayLedgerError(
					"SIDECAR_SCHEMA_INVALID",
					"Replay sidecar initialization did not advance exactly one run.",
				);
			}
			commit(sqlite);
		} catch (error) {
			rollback(sqlite);
			throw error;
		}
		return new ReplayLedger({
			artifactPath: input.artifact_path,
			runId: input.run_id,
			sqlite,
			frozenScenarioInput: snapshots.loaded,
			scenarioSnapshot: snapshots.scenario,
			conversationSnapshot: snapshots.conversation,
			now: input.now ?? defaultNow,
			faults: input.faults,
		});
	} catch (error) {
		sqlite.close();
		throw error;
	}
}

export function openReplayLedger(input: OpenReplayLedgerInput): ReplayLedger {
	assertRunId(input.run_id);
	assertExistingArtifactPath(input.artifact_path);
	const sqlite = openSidecarConnection(input.artifact_path);
	try {
		const run = readRun(sqlite, input.run_id);
		const frozen = parseScenarioInputDocuments(
			run.scenario_snapshot_json,
			run.conversation_snapshot_jsonl,
			"request-comparison",
			() => run.response_provenance_json ? JSON.parse(run.response_provenance_json) : undefined,
		);
		if (run.runtime_references_json) admitRuntimeReferences(frozen, JSON.parse(run.runtime_references_json));
		const ledger = new ReplayLedger({
			artifactPath: input.artifact_path,
			runId: input.run_id,
			sqlite,
			frozenScenarioInput: frozen,
			scenarioSnapshot: run.scenario_snapshot_json,
			conversationSnapshot: run.conversation_snapshot_jsonl,
			now: input.now ?? defaultNow,
			faults: input.faults,
			productDb: input.product_db,
		});
		ledger.reconcileOnOpen(input.product_db);
		return ledger;
	} catch (error) {
		sqlite.close();
		throw error;
	}
}

export class ReplayLedger {
	readonly artifactPath: string;
	readonly runId: string;
	readonly frozenScenarioInput: LoadedScenarioInput;
	private readonly sqlite: Database;
	private readonly scenarioSnapshot: string;
	private readonly conversationSnapshot: string;
	private readonly now: () => string;
	private readonly faults?: ReplayLedgerFaults;
	private productDb?: SessionDbHandle;
	private closed = false;

	constructor(input: {
		artifactPath: string;
		runId: string;
		sqlite: Database;
		frozenScenarioInput: LoadedScenarioInput;
		scenarioSnapshot: string;
		conversationSnapshot: string;
		now: () => string;
		faults?: ReplayLedgerFaults;
		productDb?: SessionDbHandle;
	}) {
		this.artifactPath = input.artifactPath;
		this.runId = input.runId;
		this.sqlite = input.sqlite;
		this.frozenScenarioInput = input.frozenScenarioInput;
		this.scenarioSnapshot = input.scenarioSnapshot;
		this.conversationSnapshot = input.conversationSnapshot;
		this.now = input.now;
		this.faults = input.faults;
		this.productDb = input.productDb;
	}

	captureAuthoringTimeoutMissingCallBoundary(
		context: ActionTimeoutContext,
		productDb: SessionDbHandle,
	): AuthoringTimeoutMissingCallBoundary | undefined {
		const details = readAuthoringTimeoutMissingCallDetails({
			ledger: this,
			context,
			productDb,
			routes: this.readAuthoringTimeoutRoutes(),
			boundary: "timeout_grace",
		});
		if (!details) return undefined;
		const boundary = Object.freeze(Object.create(null));
		authoringTimeoutMissingCallDetails.set(boundary, details);
		return boundary as AuthoringTimeoutMissingCallBoundary;
	}

	authoringTimeoutMissingCallMatchesRegistry(
		boundary: AuthoringTimeoutMissingCallBoundary,
		record: AuthoringWaitRegistryEvidence,
		productDb: SessionDbHandle,
	): boolean {
		const captured = authoringTimeoutMissingCallDetails.get(
			boundary as object,
		);
		return this.authoringMissingCallMatchesRegistry(
			captured,
			record,
			productDb,
			"timeout_grace",
		);
	}

	captureAuthoringActionMissingCallBoundary(
		context: ActionTimeoutContext,
		productDb: SessionDbHandle,
	): AuthoringActionMissingCallBoundary | undefined {
		const details = readAuthoringTimeoutMissingCallDetails({
			ledger: this,
			context,
			productDb,
			routes: this.readAuthoringTimeoutRoutes(),
			boundary: "action_wait",
		});
		if (!details) return undefined;
		const boundary = Object.freeze(Object.create(null));
		authoringActionMissingCallDetails.set(boundary, details);
		return boundary as AuthoringActionMissingCallBoundary;
	}

	authoringActionMissingCallMatchesRegistry(
		boundary: AuthoringActionMissingCallBoundary,
		record: AuthoringWaitRegistryEvidence,
		productDb: SessionDbHandle,
	): boolean {
		const captured = authoringActionMissingCallDetails.get(
			boundary as object,
		);
		return this.authoringMissingCallMatchesRegistry(
			captured,
			record,
			productDb,
			"action_wait",
		);
	}

	private authoringMissingCallMatchesRegistry(
		captured: AuthoringTimeoutMissingCallDetails | undefined,
		record: AuthoringWaitRegistryEvidence,
		productDb: SessionDbHandle,
		boundary: "action_wait" | "timeout_grace",
	): boolean {
		if (!captured || captured.ledger !== this) return false;
		const current = readAuthoringTimeoutMissingCallDetails({
			ledger: this,
			context: captured.context,
			productDb,
			routes: this.readAuthoringTimeoutRoutes(),
			boundary,
		});
		if (
			!current ||
			current.identity_fingerprint !== captured.identity_fingerprint ||
			current.model_call_id !== record.model_call_id ||
			current.operation_id !== record.operation_id ||
			current.request_ref !== record.request_ref ||
			current.coordinate.channel_id !== record.coordinate.channel_id ||
			current.coordinate.turn_ordinal !== record.coordinate.turn_ordinal ||
			current.coordinate.call_ordinal !== record.coordinate.call_ordinal ||
			record.waiting.scenario_id !==
				this.frozenScenarioInput.scenario.scenario_id ||
			record.waiting.coordinate.channel_id !== record.coordinate.channel_id ||
			record.waiting.coordinate.turn_ordinal !==
				record.coordinate.turn_ordinal ||
			record.waiting.coordinate.call_ordinal !== record.coordinate.call_ordinal
		) {
			return false;
		}
		return isAuthenticAuthoringWaitingResponse(record.waiting);
	}

	private readAuthoringTimeoutRoutes(): ReplayRouteRow[] {
		this.assertOpen();
		return this.sqlite
			.query(
				`SELECT * FROM replay_model_call_routes
				 WHERE run_id = ?
				 ORDER BY model_call_created_event_seq, model_call_id`,
			)
			.all(this.runId) as ReplayRouteRow[];
	}

	async claimResponse(
		input: ReplayResponseClaimInput,
	): Promise<ReplayClaimedResponse> {
		this.assertOpen();
		this.productDb = input.product_db;
		this.assertCallerInputFrozen(input.scenario_input);
		this.assertRunRunning();

		let resolution: ModelCallChannelResolution;
		try {
			resolution = resolveModelCallChannel({
				scenario_input: this.frozenScenarioInput,
				request: input.request,
				call_context: input.call_context,
				db: input.product_db,
			});
		} catch (error) {
			this.recordUnresolvedRouteFailure(input, error);
			throw new ReplayLedgerError(
				"MODEL_CALL_ROUTE_INVALID",
				"The exact product ModelCall could not resolve to one normalized channel.",
				resolverDetails(error),
			);
		}
		let product: ProductModelCallEvidence;
		try {
			product = readExactProductCall(
				input.product_db,
				resolution.model_call_id,
				resolution.operation_id,
			);
		} catch (error) {
			this.failRun("PRODUCT_MODEL_CALL_INVALID", this.now());
			throw error;
		}
		const response = responseAtCoordinate(
			this.frozenScenarioInput,
			resolution,
		);
		if (!response) {
			this.recordResolvedFailure(
				resolution,
				product,
				"missing",
				"RESPONSE_MISSING",
			);
			throw new ReplayLedgerError(
				"RESPONSE_MISSING",
				"No frozen response exists at the exact resolved channel coordinate.",
				coordinateDetails(resolution, product),
			);
		}

		try {
			const purpose = input.request.input.at(-1)?.title === CONTEXT_COMPACTION_REQUEST_PROMPT().title
				? "context_compaction" : "conversation";
			if ((response.request_purpose ?? "conversation") !== purpose) throw new ReplayLedgerError(
				"REQUEST_PURPOSE_MISMATCH",
				`Replay response ${response.entry_id} expects ${response.request_purpose ?? "conversation"}, but the actual ModelRequest is ${purpose}. Re-author at this exact request.`,
			);
			validateResponseTools(response, input.request);
		} catch (error) {
			if (!(error instanceof ReplayLedgerError)) throw error;
			this.recordResolvedFailure(resolution, product, "invalid", error.code);
			throw error;
		}

		await this.faults?.before_claim_transaction?.();
		const claimedAt = this.now();
		let deferredError: ReplayLedgerError | undefined;
		beginImmediate(this.sqlite);
		try {
			const run = readRun(this.sqlite, this.runId);
			if (run.status !== "running") {
				deferredError = new ReplayLedgerError(
					run.status === "failed" ? "RUN_FAILED" : "RUN_NOT_RUNNING",
					"The Replay run is not eligible for another response claim.",
					{ status: run.status },
				);
			} else {
				const current = readResponseAtCoordinate(
					this.sqlite,
					this.runId,
					resolution,
				);
				if (!current) {
					insertRoute(
						this.sqlite,
						this.runId,
						this.frozenScenarioInput.scenario.scenario_id,
						resolution,
						product,
						"missing",
						undefined,
						"RESPONSE_MISSING",
						claimedAt,
					);
					markRunFailed(
						this.sqlite,
						this.runId,
						"RESPONSE_MISSING",
						claimedAt,
					);
					deferredError = new ReplayLedgerError(
						"RESPONSE_MISSING",
						"The frozen response coordinate disappeared before its atomic claim.",
					);
				} else if (current.state !== "available") {
					const code: ReplayLedgerErrorCode =
						current.state === "claimed"
							? "RESPONSE_ALREADY_CLAIMED"
							: "RESPONSE_TERMINAL";
					markExistingOrInsertFailureRoute(
						this.sqlite,
						this.runId,
						this.frozenScenarioInput.scenario.scenario_id,
						resolution,
						product,
						code,
						claimedAt,
					);
					markRunFailed(this.sqlite, this.runId, code, claimedAt);
					deferredError = new ReplayLedgerError(
						code,
						current.state === "claimed"
							? "The exact response coordinate is already claimed."
							: "The exact response coordinate is already terminal.",
						{ state: current.state },
					);
				} else if (
					readRoute(this.sqlite, this.runId, resolution.model_call_id)
				) {
					this.sqlite
						.query(
							`UPDATE replay_model_call_routes SET failure_code = ?
							 WHERE run_id = ? AND model_call_id = ?`,
						)
						.run("DUPLICATE_MODEL_CALL", this.runId, resolution.model_call_id);
					markRunFailed(
						this.sqlite,
						this.runId,
						"DUPLICATE_MODEL_CALL",
						claimedAt,
					);
					deferredError = new ReplayLedgerError(
						"DUPLICATE_MODEL_CALL",
						"The exact ModelCall already owns a durable sidecar route.",
					);
				} else {
					const updated = this.sqlite
						.query(
							`UPDATE replay_response_entries
							 SET state = 'claimed', claimed_at = @claimed_at
							 WHERE run_id = @run_id AND channel_id = @channel_id
							   AND turn_ordinal = @turn_ordinal AND call_ordinal = @call_ordinal
							   AND state = 'available'`,
						)
						.run({
							claimed_at: claimedAt,
							run_id: this.runId,
							channel_id: resolution.channel_id,
							turn_ordinal: resolution.turn_ordinal,
							call_ordinal: resolution.call_ordinal,
						});
					if (updated.changes !== 1) {
						throw new ReplayLedgerError(
							"RESPONSE_COORDINATE_CONFLICT",
							"The atomic available-to-claimed CAS did not change exactly one response.",
						);
					}
					const inserted = insertRoute(
						this.sqlite,
						this.runId,
						this.frozenScenarioInput.scenario.scenario_id,
						resolution,
						product,
						"matched",
						current.entry_id,
						undefined,
						claimedAt,
					);
					if (inserted !== 1) {
						throw new ReplayLedgerError(
							"RESPONSE_COORDINATE_CONFLICT",
							"The atomic claim did not insert exactly one matched route.",
						);
					}
					const insertedRoute = readRoute(
						this.sqlite,
						this.runId,
						resolution.model_call_id,
					);
					if (!insertedRoute) {
						throw routeProjectionError(
							"The inserted matched route could not be read back for exact projection equality.",
						);
					}
					assertNormalizedMatchedRouteProjection({
						route: insertedRoute,
						runId: this.runId,
						scenario: this.frozenScenarioInput,
						productDb: input.product_db,
					});
					this.sqlite
						.query(
							`UPDATE replay_channels
							 SET status = 'observed', verified_at = COALESCE(verified_at, @verified_at)
							 WHERE run_id = @run_id AND channel_id = @channel_id
							   AND status IN ('declared', 'observed')`,
						)
						.run({
							verified_at: claimedAt,
							run_id: this.runId,
							channel_id: resolution.channel_id,
						});
				}
			}
			commit(this.sqlite);
		} catch (error) {
			rollback(this.sqlite);
			if (error instanceof ReplayLedgerError) {
				markRunFailedOutsideTransaction(
					this.sqlite,
					this.runId,
					error.code,
					this.now(),
				);
				throw error;
			}
			markRunFailedOutsideTransaction(
				this.sqlite,
				this.runId,
				"RESPONSE_COORDINATE_CONFLICT",
				this.now(),
			);
			throw new ReplayLedgerError(
				"RESPONSE_COORDINATE_CONFLICT",
				"The sidecar rejected the matched route/response transaction.",
				{ cause: errorMessage(error) },
			);
		}
		if (deferredError) throw deferredError;

		await this.faults?.after_claim_commit?.();
		try {
			const frozenRoute = readRoute(
				this.sqlite,
				this.runId,
				resolution.model_call_id,
			);
			if (!frozenRoute) {
				throw routeProjectionError(
					"The committed matched route disappeared before post-claim validation.",
				);
			}
			const projectedResolution = assertNormalizedMatchedRouteProjection({
				route: frozenRoute,
				runId: this.runId,
				scenario: this.frozenScenarioInput,
				productDb: input.product_db,
			});
			const revalidated = resolveModelCallChannel({
				scenario_input: this.frozenScenarioInput,
				request: input.request,
				call_context: input.call_context,
				db: input.product_db,
			});
			const after = readExactProductCall(
				input.product_db,
				resolution.model_call_id,
				resolution.operation_id,
			);
			if (
				stableJson(revalidated) !== stableJson(projectedResolution) ||
				after.request_ref !== product.request_ref ||
				after.created_event_seq !== product.created_event_seq
			) {
				throw new Error(
					"The exact product route changed after sidecar commit.",
				);
			}
		} catch (error) {
			const projectionFailure =
				error instanceof ReplayLedgerError &&
				error.code === "ROUTE_PROJECTION_MISMATCH";
			this.failClaimedRoute(
				resolution.model_call_id,
				projectionFailure ? error.code : "PRODUCT_ROUTE_CHANGED",
				this.now(),
			);
			if (projectionFailure) throw error;
			throw new ReplayLedgerError(
				"PRODUCT_ROUTE_CHANGED",
				"Post-claim product route revalidation failed; the response remains consumed.",
				resolverDetails(error),
			);
		}

		return deepFreeze({
			entry_id: response.entry_id,
			channel_id: response.channel_id,
			turn_ordinal: response.turn_ordinal,
			call_ordinal: response.call_ordinal,
			response: response.response,
		});
	}

	/** A rejected claim consumed no response; its durable model failure must keep the original diagnostic. */
	isRejectedModelCall(modelCallId: string, operationId: string): boolean {
		this.assertOpen();
		const route = readRoute(this.sqlite, this.runId, modelCallId);
		return route?.operation_id === operationId &&
			route.route_status !== "matched" && Boolean(route.failure_code);
	}

	finalizeModelCall(
		input: Readonly<{
			model_call_id: string;
			operation_id: string;
			product_db: SessionDbHandle;
		}>,
	): ReplayFinalizationResult {
		return this.finalizeModelCallInternal(input);
	}

	private finalizeModelCallInternal(
		input: Readonly<{
			model_call_id: string;
			operation_id: string;
			product_db: SessionDbHandle;
		}>,
		historicalRevalidator?: HistoricalModelCallRevalidator,
	): ReplayFinalizationResult {
		this.assertOpen();
		this.productDb = input.product_db;
		const route = readRoute(this.sqlite, this.runId, input.model_call_id);
		if (
			!route ||
			route.operation_id !== input.operation_id ||
			route.route_status !== "matched"
		) {
			throw new ReplayLedgerError(
				"PRODUCT_TERMINAL_CONFLICT",
				"Terminal finalization requires the exact previously matched ModelCall route.",
			);
		}
		let resolution: ModelCallChannelResolution;
		try {
			resolution = assertNormalizedMatchedRouteProjection({
				route,
				runId: this.runId,
				scenario: this.frozenScenarioInput,
				productDb: input.product_db,
			});
			this.revalidateHistorical(
				input.product_db,
				route,
				resolution,
				historicalRevalidator,
			);
		} catch (error) {
			const failureCode =
				error instanceof ReplayLedgerError &&
				error.code === "ROUTE_PROJECTION_MISMATCH"
					? "ROUTE_PROJECTION_MISMATCH"
					: "PRODUCT_ROUTE_CHANGED";
			this.failClaimedRoute(route.model_call_id, failureCode, this.now());
			throw error;
		}
		let terminal: ProductTerminalEvidence | undefined;
		try {
			terminal = readProductTerminal(input.product_db, route);
		} catch (error) {
			this.failClaimedRoute(
				route.model_call_id,
				"PRODUCT_TERMINAL_CONFLICT",
				this.now(),
			);
			throw error;
		}
		if (!terminal) {
			throw new ReplayLedgerError(
				"PRODUCT_TERMINAL_MISSING",
				"The exact product ModelCall has no durable terminal event yet.",
			);
		}

		if (route.terminal_status !== "pending") {
			this.assertExactFinalization(route, terminal);
			return deepFreeze({
				kind: "already_finalized",
				model_call_id: route.model_call_id,
				terminal_status: terminal.terminal_status,
				terminal_at: terminal.terminal_at,
			});
		}

		this.faults?.before_sidecar_finalization?.();
		beginImmediate(this.sqlite);
		try {
			const currentRun = readRun(this.sqlite, this.runId);
			const currentRoute = readRoute(
				this.sqlite,
				this.runId,
				route.model_call_id,
			);
			if (!currentRoute) {
				throw new ReplayLedgerError(
					"SIDECAR_FINALIZATION_CONFLICT",
					"The matched route disappeared before its terminal CAS.",
				);
			}
			assertNormalizedMatchedRouteProjection({
				route: currentRoute,
				runId: this.runId,
				scenario: this.frozenScenarioInput,
				productDb: input.product_db,
			});
			if (currentRoute.terminal_status !== "pending") {
				const currentResponse = readResponseByEntry(
					this.sqlite,
					this.runId,
					currentRoute.response_entry_id!,
				);
				commit(this.sqlite);
				this.assertExactFinalization(currentRoute, terminal, currentResponse);
				return deepFreeze({
					kind: "already_finalized",
					model_call_id: currentRoute.model_call_id,
					terminal_status: terminal.terminal_status,
					terminal_at: terminal.terminal_at,
				});
			}
			if (currentRun.status !== "running" && currentRun.status !== "failed") {
				throw new ReplayLedgerError(
					"SIDECAR_FINALIZATION_CONFLICT",
					"A pending route cannot finalize outside one running Replay run.",
					{ status: currentRun.status },
				);
			}
			if (stableJson(currentRoute) !== stableJson(route)) {
				throw new ReplayLedgerError(
					"SIDECAR_FINALIZATION_CONFLICT",
					"The pending route changed after its exact product revalidation.",
				);
			}
			const currentResponse = readResponseByEntry(
				this.sqlite,
				this.runId,
				currentRoute.response_entry_id!,
			);
			if (!currentResponse || currentResponse.state !== "claimed") {
				throw new ReplayLedgerError(
					"SIDECAR_FINALIZATION_CONFLICT",
					"The response left claimed state before its terminal CAS.",
				);
			}
			const routeUpdate = this.sqlite
				.query(
					`UPDATE replay_model_call_routes
					 SET terminal_status = @terminal_status,
					     terminal_at = @terminal_at,
					     terminal_failure_code = @terminal_failure_code,
					     product_terminal_event_seq = @product_terminal_event_seq,
					     product_terminal_event_type = @product_terminal_event_type,
					     terminal_error_json = @terminal_error_json
					 WHERE run_id = @run_id AND model_call_id = @model_call_id
					   AND terminal_status = 'pending'`,
				)
				.run({
					...terminal,
					run_id: this.runId,
					model_call_id: currentRoute.model_call_id,
				});
			if (routeUpdate.changes !== 1) {
				throw new ReplayLedgerError(
					"SIDECAR_FINALIZATION_CONFLICT",
					"Route finalization did not change exactly one pending row.",
				);
			}
			this.faults?.after_route_terminal_update?.();
			const responseUpdate = this.sqlite
				.query(
					`UPDATE replay_response_entries
					 SET state = @terminal_status,
					     terminal_at = @terminal_at,
					     failure_code = @terminal_failure_code
					 WHERE run_id = @run_id AND entry_id = @entry_id
					   AND state = 'claimed'`,
				)
				.run({
					terminal_status: terminal.terminal_status,
					terminal_at: terminal.terminal_at,
					terminal_failure_code: terminal.terminal_failure_code,
					run_id: this.runId,
					entry_id: currentRoute.response_entry_id!,
				});
			if (responseUpdate.changes !== 1) {
				throw new ReplayLedgerError(
					"SIDECAR_FINALIZATION_CONFLICT",
					"Response finalization did not change exactly one claimed row.",
				);
			}
			updateRunTerminalSummary(this.sqlite, this.runId, terminal.terminal_at);
			commit(this.sqlite);
		} catch (error) {
			rollback(this.sqlite);
			if (
				error instanceof ReplayLedgerError &&
				error.code === "ROUTE_PROJECTION_MISMATCH"
			) {
				this.failClaimedRoute(route.model_call_id, error.code, this.now());
				throw error;
			}
			if (
				error instanceof ReplayLedgerError &&
				error.code === "SIDECAR_FINALIZATION_CONFLICT"
			) {
				this.failRun(error.code, this.now());
			}
			throw error;
		}
		this.faults?.after_sidecar_finalization_commit?.();
		return deepFreeze({
			kind: "finalized",
			model_call_id: route.model_call_id,
			terminal_status: terminal.terminal_status,
			terminal_at: terminal.terminal_at,
		});
	}

	reconcileOnOpen(productDb: SessionDbHandle): void {
		this.assertOpen();
		this.productDb = productDb;
		const run = readRun(this.sqlite, this.runId);
		if (run.status === "failed") {
			throw new ReplayLedgerError(
				"RUN_FAILED",
				"The existing Replay sidecar is durably failed and cannot resume.",
				{ failure_code: run.failure_code },
			);
		}
		const unexplained = this.sqlite
			.query(
				`SELECT r.entry_id FROM replay_response_entries r
				 LEFT JOIN replay_model_call_routes m
				   ON m.run_id = r.run_id AND m.response_entry_id = r.entry_id
				  AND m.route_status = 'matched'
				 WHERE r.run_id = ? AND r.state = 'claimed' AND m.model_call_id IS NULL
				 ORDER BY r.entry_id`,
			)
			.all(this.runId) as Array<{ entry_id: string }>;
		if (unexplained.length > 0) {
			this.failRun("UNEXPLAINED_CLAIMED_RESPONSE", this.now());
			throw new ReplayLedgerError(
				"UNEXPLAINED_CLAIMED_RESPONSE",
				"The sidecar contains a claimed response without one matched route.",
				{ entry_ids: unexplained.map((row) => row.entry_id) },
			);
		}

		const routes = this.sqlite
			.query(
				`SELECT * FROM replay_model_call_routes
				 WHERE run_id = ? ORDER BY model_call_created_event_seq, model_call_id`,
			)
			.all(this.runId) as ReplayRouteRow[];
		withHistoricalModelCallRevalidator(
			{
				scenario_input: this.frozenScenarioInput,
				db: productDb,
			},
			(historicalRevalidator) => {
				for (const route of routes) {
					if (route.route_status !== "matched") {
						this.failRun(
							route.failure_code ?? "ILLEGAL_STATE_REGRESSION",
							this.now(),
						);
						throw new ReplayLedgerError(
							"ILLEGAL_STATE_REGRESSION",
							"A non-matched durable route cannot belong to a resumable run.",
						);
					}
					let resolution: ModelCallChannelResolution;
					try {
						resolution = assertNormalizedMatchedRouteProjection({
							route,
							runId: this.runId,
							scenario: this.frozenScenarioInput,
							productDb,
						});
						this.revalidateHistorical(
							productDb,
							route,
							resolution,
							historicalRevalidator,
						);
					} catch (error) {
						const failureCode =
							error instanceof ReplayLedgerError &&
							error.code === "ROUTE_PROJECTION_MISMATCH"
								? "ROUTE_PROJECTION_MISMATCH"
								: "PRODUCT_ROUTE_CHANGED";
						this.failClaimedRoute(route.model_call_id, failureCode, this.now());
						throw error;
					}
					const terminal = readProductTerminal(productDb, route);
					const response = readResponseByEntry(
						this.sqlite,
						this.runId,
						route.response_entry_id!,
					);
					if (!response) {
						this.failRun("ILLEGAL_STATE_REGRESSION", this.now());
						throw new ReplayLedgerError(
							"ILLEGAL_STATE_REGRESSION",
							"A matched route lost its exact response row.",
						);
					}
					if (route.terminal_status === "pending") {
						if (response.state !== "claimed") {
							this.failRun("ILLEGAL_STATE_REGRESSION", this.now());
							throw new ReplayLedgerError(
								"ILLEGAL_STATE_REGRESSION",
								"A pending route no longer has one claimed response.",
							);
						}
						if (!terminal) {
							this.failClaimedRoute(
								route.model_call_id,
								"CLAIMED_WITHOUT_PRODUCT_TERMINAL",
								this.now(),
							);
							throw new ReplayLedgerError(
								"CLAIMED_WITHOUT_PRODUCT_TERMINAL",
								"Restart found a claimed response whose exact product ModelCall never reached terminal.",
							);
						}
						this.finalizeModelCallInternal(
							{
								model_call_id: route.model_call_id,
								operation_id: route.operation_id,
								product_db: productDb,
							},
							historicalRevalidator,
						);
						continue;
					}
					if (!terminal) {
						this.failRun("PRODUCT_TERMINAL_CONFLICT", this.now());
						throw new ReplayLedgerError(
							"PRODUCT_TERMINAL_CONFLICT",
							"A terminal sidecar pair no longer has an exact product terminal.",
						);
					}
					this.assertExactFinalization(route, terminal, response);
				}
			},
		);
	}

	completeSuccessfulAuthoringRun(): void {
		this.assertOpen();
		const run = readRun(this.sqlite, this.runId);
		if (run.status === "completed") return;
		if (run.status === "failed") {
			throw new ReplayLedgerError(
				"RUN_FAILED",
				"A failed Replay run cannot be completed.",
				{ failure_code: run.failure_code },
			);
		}
		if (run.status !== "running" || run.input_state === "strict_ready") {
			throw new ReplayLedgerError(
				"RUN_COMPLETION_INVALID",
				"Only a running authoring ledger may be explicitly completed.",
			);
		}
		const responses = this.sqlite
			.query(
				`SELECT COUNT(*) AS total,
				        SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END) AS completed
				 FROM replay_response_entries WHERE run_id = ?`,
			)
			.get(this.runId) as { total: number; completed: number | null };
		const routes = this.sqlite
			.query(
				`SELECT COUNT(*) AS total,
				        SUM(CASE WHEN route_status = 'matched'
				                      AND terminal_status = 'completed'
				                      AND failure_code IS NULL
				                 THEN 1 ELSE 0 END) AS completed
				 FROM replay_model_call_routes WHERE run_id = ?`,
			)
			.get(this.runId) as { total: number; completed: number | null };
		if (
			responses.total < 1 ||
			responses.completed !== responses.total ||
			routes.total !== responses.total ||
			routes.completed !== routes.total
		) {
			throw new ReplayLedgerError(
				"RUN_COMPLETION_INVALID",
				"Authoring completion requires every frozen response and exact product route to be completed.",
				{ response_count: responses.total, route_count: routes.total },
			);
		}
		const completed = this.sqlite
			.query(
				`UPDATE replay_runs
				 SET status = 'completed', finished_at = ?, failure_code = NULL
				 WHERE run_id = ? AND status = 'running'
				   AND input_state IN ('design_seed', 'authoring')`,
			)
			.run(this.now(), this.runId);
		if (completed.changes !== 1) {
			throw new ReplayLedgerError(
				"RUN_COMPLETION_INVALID",
				"Authoring ledger completion did not update exactly one running run.",
			);
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.sqlite.close();
	}

	bindPostQuiescenceProductDb(productDb: SessionDbHandle): void {
		this.assertOpen();
		const prior = this.productDb?.session;
		if (
			prior &&
			(prior.session_id !== productDb.session.session_id ||
				prior.db_path !== productDb.session.db_path)
		) {
			throw new ReplayLedgerError(
				"PRODUCT_MODEL_CALL_INVALID",
				"Post-quiescence export may rebind only the exact previously selected Session database.",
				{
					expected_session_id: prior.session_id,
					expected_db_path: prior.db_path,
					actual_session_id: productDb.session.session_id,
					actual_db_path: productDb.session.db_path,
				},
			);
		}
		this.productDb = productDb;
	}

	readRowsForExport(): Readonly<{
		run: ReplayRunRow;
		channels: readonly Record<string, unknown>[];
		responses: readonly Record<string, unknown>[];
		routes: readonly Record<string, unknown>[];
		causalLinks: readonly Record<string, unknown>[];
	}> {
		this.assertOpen();
		const routes = this.sqlite
			.query(
				`SELECT * FROM replay_model_call_routes
				 WHERE run_id = ? ORDER BY model_call_created_event_seq, model_call_id`,
			)
			.all(this.runId) as ReplayRouteRow[];
		if (
			routes.some((route) => route.route_status === "matched") &&
			!this.productDb
		) {
			throw new ReplayLedgerError(
				"PRODUCT_MODEL_CALL_INVALID",
				"Matched route export requires its exact product database authority.",
			);
		}
		if (routes.some((route) => route.route_status === "matched")) {
			withHistoricalModelCallRevalidator(
				{
					scenario_input: this.frozenScenarioInput,
					db: this.productDb!,
				},
				(historicalRevalidator) => {
					for (const route of routes) {
						if (route.route_status !== "matched") continue;
						try {
							const resolution = assertNormalizedMatchedRouteProjection({
								route,
								runId: this.runId,
								scenario: this.frozenScenarioInput,
								productDb: this.productDb!,
							});
							this.revalidateHistorical(
								this.productDb!,
								route,
								resolution,
								historicalRevalidator,
							);
						} catch (error) {
							const projectionFailure =
								error instanceof ReplayLedgerError &&
								error.code === "ROUTE_PROJECTION_MISMATCH";
							this.failClaimedRoute(
								route.model_call_id,
								projectionFailure
									? "ROUTE_PROJECTION_MISMATCH"
									: "PRODUCT_ROUTE_CHANGED",
								this.now(),
							);
							if (projectionFailure) throw error;
							throw new ReplayLedgerError(
								"PRODUCT_ROUTE_CHANGED",
								"Public export rejected a route that no longer matches product authority.",
								resolverDetails(error),
							);
						}
					}
				},
			);
		}
		return deepFreeze({
			run: { ...readRun(this.sqlite, this.runId) },
			channels: this.sqlite
				.query(
					`SELECT * FROM replay_channels
					 WHERE run_id = ? ORDER BY channel_id`,
				)
				.all(this.runId) as Record<string, unknown>[],
			responses: this.sqlite
				.query(
					`SELECT * FROM replay_response_entries
					 WHERE run_id = ? ORDER BY channel_id, turn_ordinal, call_ordinal, entry_id`,
				)
				.all(this.runId) as Record<string, unknown>[],
			routes,
			causalLinks: this.sqlite
				.query(
					`SELECT * FROM replay_causal_links
					 WHERE run_id = ? ORDER BY link_id`,
				)
				.all(this.runId) as Record<string, unknown>[],
		});
	}

	insertCausalLink(input: ReplayCausalLinkInput): void {
		this.assertOpen();
		for (const [field, value] of Object.entries({
			link_id: input.link_id,
			link_kind: input.link_kind,
			source_kind: input.source_kind,
			source_id: input.source_id,
			target_kind: input.target_kind,
			target_id: input.target_id,
		})) {
			if (!nonblank(value)) {
				throw new ReplayLedgerError(
					"CAUSAL_LINK_INVALID",
					`Replay causal link ${field} must be nonblank.`,
				);
			}
		}
		if (
			(input.status === "verified" && input.failure_code !== undefined) ||
			(input.status === "failed" &&
				(!nonblank(input.failure_code) ||
					input.verified_event_seq !== undefined)) ||
			(input.verified_event_seq !== undefined &&
				(!Number.isSafeInteger(input.verified_event_seq) ||
					input.verified_event_seq < 1))
		) {
			throw new ReplayLedgerError(
				"CAUSAL_LINK_INVALID",
				"Replay causal link status, event sequence, and failure code disagree.",
			);
		}
		try {
			this.sqlite
				.query(
					`INSERT INTO replay_causal_links (
					   run_id, link_id, link_kind, source_kind, source_id,
					   target_kind, target_id, status, verified_event_seq, failure_code
					 ) VALUES (
					   @run_id, @link_id, @link_kind, @source_kind, @source_id,
					   @target_kind, @target_id, @status, @verified_event_seq, @failure_code
					 )`,
				)
				.run({
					run_id: this.runId,
					link_id: input.link_id,
					link_kind: input.link_kind,
					source_kind: input.source_kind,
					source_id: input.source_id,
					target_kind: input.target_kind,
					target_id: input.target_id,
					status: input.status,
					verified_event_seq: input.verified_event_seq ?? null,
					failure_code: input.failure_code ?? null,
				});
		} catch (error) {
			throw new ReplayLedgerError(
				"CAUSAL_LINK_INVALID",
				"The constrained Replay causal link could not be persisted.",
				{ cause: errorMessage(error) },
			);
		}
	}

	private assertCallerInputFrozen(input: LoadedScenarioInput): void {
		let snapshots: ReturnType<typeof normalizedSnapshots>;
		try {
			snapshots = normalizedSnapshots(input);
		} catch (error) {
			this.failRun("SCENARIO_INPUT_CHANGED", this.now());
			throw new ReplayLedgerError(
				"SCENARIO_INPUT_CHANGED",
				"The caller supplied non-normalized or changed Scenario input.",
				{ cause: errorMessage(error) },
			);
		}
		if (
			snapshots.scenario !== this.scenarioSnapshot ||
			snapshots.conversation !== this.conversationSnapshot
		) {
			this.failRun("SCENARIO_INPUT_CHANGED", this.now());
			throw new ReplayLedgerError(
				"SCENARIO_INPUT_CHANGED",
				"The caller Scenario differs from the frozen sidecar snapshot.",
			);
		}
	}

	private assertRunRunning(): void {
		const run = readRun(this.sqlite, this.runId);
		if (run.status !== "running") {
			throw new ReplayLedgerError(
				run.status === "failed" ? "RUN_FAILED" : "RUN_NOT_RUNNING",
				"The Replay run is not in running state.",
				{ status: run.status },
			);
		}
	}

	private recordUnresolvedRouteFailure(
		input: ReplayResponseClaimInput,
		error: unknown,
	): void {
		const context = input.call_context;
		const failureCode =
			error instanceof ModelCallChannelResolverError
				? error.code
				: "MODEL_CALL_ROUTE_INVALID";
		beginImmediate(this.sqlite);
		try {
			const product = tryReadExactProductCall(
				input.product_db,
				context.model_call_id,
				context.operation_id,
			);
			if (
				product &&
				!readRoute(this.sqlite, this.runId, context.model_call_id)
			) {
				insertUnresolvedRoute(
					this.sqlite,
					this.runId,
					this.frozenScenarioInput.scenario.scenario_id,
					product,
					error instanceof ModelCallChannelResolverError &&
						error.code.includes("AMBIGUOUS")
						? "ambiguous"
						: "invalid",
					failureCode,
					this.now(),
				);
			}
			markRunFailed(this.sqlite, this.runId, failureCode, this.now());
			commit(this.sqlite);
		} catch (persistenceError) {
			rollback(this.sqlite);
			throw new ReplayLedgerError(
				"SIDECAR_SCHEMA_INVALID",
				"The unresolved route failure could not be recorded durably.",
				{
					failure_code: failureCode,
					cause: errorMessage(persistenceError),
				},
			);
		}
	}

	private recordResolvedFailure(
		resolution: ModelCallChannelResolution,
		product: ProductModelCallEvidence,
		status: "missing" | "ambiguous" | "invalid",
		failureCode: string,
	): void {
		beginImmediate(this.sqlite);
		try {
			if (!readRoute(this.sqlite, this.runId, resolution.model_call_id)) {
				insertRoute(
					this.sqlite,
					this.runId,
					this.frozenScenarioInput.scenario.scenario_id,
					resolution,
					product,
					status,
					undefined,
					failureCode,
					this.now(),
				);
			}
			markRunFailed(this.sqlite, this.runId, failureCode, this.now());
			commit(this.sqlite);
		} catch (persistenceError) {
			rollback(this.sqlite);
			throw new ReplayLedgerError(
				"SIDECAR_SCHEMA_INVALID",
				"The resolved route failure could not be recorded durably.",
				{
					failure_code: failureCode,
					cause: errorMessage(persistenceError),
				},
			);
		}
	}

	private revalidateHistorical(
		productDb: SessionDbHandle,
		route: ReplayRouteRow,
		resolution: ModelCallChannelResolution,
		historicalRevalidator?: HistoricalModelCallRevalidator,
	): void {
		try {
			if (historicalRevalidator) {
				historicalRevalidator.revalidate({
					model_call_id: route.model_call_id,
					operation_id: route.operation_id,
					expected_resolution: resolution,
				});
			} else {
				revalidateHistoricalModelCallChannel({
					scenario_input: this.frozenScenarioInput,
					model_call_id: route.model_call_id,
					operation_id: route.operation_id,
					expected_resolution: resolution,
					db: productDb,
				});
			}
			const product = readExactProductCall(
				productDb,
				route.model_call_id,
				route.operation_id,
			);
			if (
				product.request_ref !== route.request_ref ||
				product.created_event_seq !== route.model_call_created_event_seq
			) {
				throw new Error("Historical product request identity changed.");
			}
		} catch (error) {
			throw new ReplayLedgerError(
				"PRODUCT_ROUTE_CHANGED",
				"Historical product route reconstruction no longer equals the frozen route.",
				resolverDetails(error),
			);
		}
	}

	private assertExactFinalization(
		route: ReplayRouteRow,
		terminal: ProductTerminalEvidence,
		response = readResponseByEntry(
			this.sqlite,
			this.runId,
			route.response_entry_id!,
		),
	): void {
		const exact =
			route.terminal_status === terminal.terminal_status &&
			route.terminal_at === terminal.terminal_at &&
			route.terminal_failure_code === terminal.terminal_failure_code &&
			route.product_terminal_event_seq ===
				terminal.product_terminal_event_seq &&
			route.product_terminal_event_type ===
				terminal.product_terminal_event_type &&
			route.terminal_error_json === terminal.terminal_error_json &&
			response?.state === terminal.terminal_status &&
			response.terminal_at === terminal.terminal_at &&
			response.failure_code === terminal.terminal_failure_code;
		if (exact) return;
		this.failRun("SIDECAR_FINALIZATION_CONFLICT", this.now());
		throw new ReplayLedgerError(
			"SIDECAR_FINALIZATION_CONFLICT",
			"Repeated finalization does not exactly match route, response, and product terminal authority.",
		);
	}

	private failClaimedRoute(
		modelCallId: string,
		failureCode: string,
		at: string,
	): void {
		beginImmediate(this.sqlite);
		try {
			this.sqlite
				.query(
					`UPDATE replay_model_call_routes SET failure_code = ?
					 WHERE run_id = ? AND model_call_id = ?`,
				)
				.run(failureCode, this.runId, modelCallId);
			markRunFailed(this.sqlite, this.runId, failureCode, at);
			commit(this.sqlite);
		} catch (error) {
			rollback(this.sqlite);
			throw error;
		}
	}

	private failRun(failureCode: string, at: string): void {
		markRunFailedOutsideTransaction(this.sqlite, this.runId, failureCode, at);
	}

	private assertOpen(): void {
		if (this.closed) {
			throw new ReplayLedgerError(
				"SIDECAR_SCHEMA_INVALID",
				"The Replay sidecar connection is already closed.",
			);
		}
	}
}

export function createReplayLedgerModelCallPersistence(
	input: Readonly<{
		delegate: ModelCallPersistence;
		ledger: ReplayLedger | (() => ReplayLedger);
		product_db: SessionDbHandle | (() => SessionDbHandle);
		skip_sidecar_finalization?: (event: ModelCallPersistenceEvent) => boolean;
	}>,
): ModelCallPersistence {
	return {
		allocateIds: (allocation) => input.delegate.allocateIds(allocation),
		writeArtifact: (content) => input.delegate.writeArtifact(content),
		async appendEvent(event: ModelCallPersistenceEvent): Promise<void> {
			await input.delegate.appendEvent(event);
			if (
				event.event_type !== "model.model_call.completed" &&
				event.event_type !== "model.model_call.failed" &&
				event.event_type !== "model.model_call.cancelled" &&
				event.event_type !== "model.model_call.interrupted"
			) return;
			if (input.skip_sidecar_finalization?.(event) === true) return;
			const ledger =
				typeof input.ledger === "function" ? input.ledger() : input.ledger;
			if (event.event_type === "model.model_call.failed" &&
				ledger.isRejectedModelCall(event.model_call_id, event.operation_id)) return;
			ledger.finalizeModelCall({
				model_call_id: event.model_call_id,
				operation_id: event.operation_id,
				product_db:
					typeof input.product_db === "function"
						? input.product_db()
						: input.product_db,
			});
		},
	};
}

export type ReplayCausalLinkInput = Readonly<{
	ledger: ReplayLedger;
	link_id: string;
	link_kind: string;
	source_kind: string;
	source_id: string;
	target_kind: string;
	target_id: string;
	status: "verified" | "failed";
	verified_event_seq?: number;
	failure_code?: string;
}>;

export function recordReplayCausalLink(input: ReplayCausalLinkInput): void {
	input.ledger.insertCausalLink(input);
}

export type ReplayLedgerExportResult = Readonly<{
	output_directory: string;
	files: readonly [
		"channel-routes.json",
		"recording-consumption.json",
		"causal-links.json",
	];
}>;

export function exportReplayLedger(
	input: Readonly<{
		ledger: ReplayLedger;
		output_directory: string;
	}>,
): ReplayLedgerExportResult {
	if (!nonblank(input.output_directory)) {
		throw new ReplayLedgerError(
			"EXPORT_PATH_INVALID",
			"Replay ledger export requires a nonblank output directory.",
		);
	}
	const rows = input.ledger.readRowsForExport();
	const routeFailure =
		rows.run.status === "failed" ||
		rows.channels.some((row) => row.status === "invalid") ||
		rows.routes.some(
			(row) => row.route_status !== "matched" || row.failure_code !== null,
		);
	const routesComplete =
		rows.run.status === "completed" &&
		rows.responses.length > 0 &&
		rows.routes.length === rows.responses.length &&
		rows.routes.every(
			(row) =>
				row.route_status === "matched" && row.terminal_status === "completed",
		) &&
		rows.responses.every((row) => row.state === "completed");
	const channelRoutes = {
		schema_version: 1,
		run_id: rows.run.run_id,
		scenario_id: rows.run.scenario_id,
		response_ledger_status: rows.run.status,
		result: routeFailure
			? "failed"
			: routesComplete
				? "routes_complete"
				: "incomplete",
		channels: rows.channels,
		routes: rows.routes,
	};
	const consumptionResult =
		rows.run.status === "failed" ||
		rows.responses.some((row) =>
			["failed", "cancelled", "interrupted"].includes(String(row.state)),
		)
			? "failed"
			: rows.run.status === "completed" &&
					rows.responses.length > 0 &&
					rows.responses.every((row) => row.state === "completed")
				? "responses_complete"
				: "incomplete";
	const provenance = scenarioResponseProvenance(input.ledger.frozenScenarioInput);
	const recordingConsumption = {
		...(provenance ? { response_provenance: buildResponseProvenanceReport(provenance, rows.responses) } : {}),
		schema_version: 1,
		run_id: rows.run.run_id,
		scenario_id: rows.run.scenario_id,
		response_ledger_status: rows.run.status,
		result: consumptionResult,
		counts: responseStateCounts(rows.responses),
		responses: rows.responses,
	};
	const causalResult = rows.causalLinks.some((row) => row.status === "failed")
		? "failed"
		: "incomplete";
	const causalLinks = {
		schema_version: 1,
		run_id: rows.run.run_id,
		scenario_id: rows.run.scenario_id,
		response_ledger_status: rows.run.status,
		result: causalResult,
		links: rows.causalLinks,
	};
	const files = [
		"channel-routes.json",
		"recording-consumption.json",
		"causal-links.json",
	] as const;
	mkdirSync(input.output_directory, { recursive: true });
	for (const [filename, value] of [
		[files[0], channelRoutes],
		[files[1], recordingConsumption],
		[files[2], causalLinks],
	] as const) {
		writeFileSync(
			join(input.output_directory, filename),
			`${JSON.stringify(value, null, 2)}\n`,
			"utf8",
		);
	}
	return deepFreeze({ output_directory: input.output_directory, files });
}

function insertChannel(
	sqlite: Database,
	runId: string,
	scenario: LoadedScenarioInput,
	channel: ScenarioChannel,
	createdAt: string,
): void {
	sqlite
		.query(
			`INSERT INTO replay_channels (
			   run_id, scenario_id, channel_id, channel_kind, actor_key,
			   parent_channel_id, parent_turn_ordinal, parent_call_ordinal,
			   same_actor_as_channel_id, graph_binding_id, graph_node_id,
			   spawn_tool_call_id,
			   expected_actor_kind, expected_teammate_id,
			   status, created_at
			 ) VALUES (
			   @run_id, @scenario_id, @channel_id, @channel_kind, @actor_key,
			   @parent_channel_id, @parent_turn_ordinal, @parent_call_ordinal,
			   @same_actor_as_channel_id, @graph_binding_id, @graph_node_id,
			   @spawn_tool_call_id,
			   @expected_actor_kind, @expected_teammate_id,
			   'declared', @created_at
			 )`,
		)
		.run({
			run_id: runId,
			scenario_id: scenario.scenario.scenario_id,
			channel_id: channel.channel_id,
			channel_kind: channel.kind,
			actor_key: channel.actor_key,
			parent_channel_id:
				channel.kind === "spawned_agent" ? channel.parent_channel_id : null,
			parent_turn_ordinal:
				channel.kind === "spawned_agent" ? channel.parent_turn_ordinal : null,
			parent_call_ordinal:
				channel.kind === "spawned_agent" ? channel.parent_call_ordinal : null,
			same_actor_as_channel_id:
				channel.kind === "spawned_agent"
					? (channel.same_actor_as_channel_id ?? null)
					: null,
			graph_binding_id:
				channel.kind === "graph_ai_node" ? channel.graph_binding_id : null,
			graph_node_id:
				channel.kind === "graph_ai_node" ? channel.graph_node_id : null,
			spawn_tool_call_id:
				channel.kind === "spawned_agent" ? channel.spawn_tool_call_id : null,
			expected_actor_kind:
				channel.kind === "captain" ? null : (channel.expected_actor_kind ?? null),
			expected_teammate_id:
				channel.kind === "captain"
					? null
					: (channel.expected_teammate_id ?? null),
			created_at: createdAt,
		});
}

function normalizedMatchedRouteProjection(
	input: Readonly<{
		runId: string;
		scenarioId: string;
		resolution: ModelCallChannelResolution;
		product: ProductModelCallEvidence;
		responseEntryId: string | undefined;
	}>,
): MatchedRouteProjection {
	if (
		!isExactLedgerResolution(input.resolution) ||
		!nonblank(input.responseEntryId)
	) {
		throw routeProjectionError(
			"A matched route cannot project a malformed resolution or response identity.",
		);
	}
	const graph = input.resolution.graph;
	const spawn = input.resolution.spawn;
	return {
		run_id: input.runId,
		scenario_id: input.scenarioId,
		model_call_id: input.resolution.model_call_id,
		operation_id: input.resolution.operation_id,
		request_ref: input.product.request_ref,
		model_call_created_event_seq: input.product.created_event_seq,
		channel_id: input.resolution.channel_id,
		channel_kind: input.resolution.channel_kind,
		graph_id: graph?.graph_id ?? null,
		graph_version_id: graph?.graph_version_id ?? null,
		flow_run_id: graph?.flow_run_id ?? null,
		node_run_id: graph?.node_run_id ?? null,
		graph_node_id: graph?.graph_node_id ?? null,
		node_attempt: graph?.node_attempt ?? null,
		actor_id: input.resolution.actor_id,
		actor_discriminator: input.resolution.actor_discriminator,
		conversation_id: input.resolution.conversation_id,
		turn_id: input.resolution.turn_id,
		agent_spawn_id: spawn?.agent_spawn_id ?? null,
		child_turn_id: spawn?.child_turn_id ?? null,
		child_input_item_id: spawn?.child_input_item_id ?? null,
		parent_channel_id: spawn?.parent_channel_id ?? null,
		parent_turn_ordinal: spawn?.parent_turn_ordinal ?? null,
		parent_call_ordinal: spawn?.parent_call_ordinal ?? null,
		parent_model_call_id: spawn?.parent_model_call_id ?? null,
		spawn_tool_invocation_id: spawn?.tool_invocation_id ?? null,
		spawn_model_tool_call_id: spawn?.spawn_tool_call_id ?? null,
		child_actor_id: spawn?.child_actor_id ?? null,
		child_conversation_id: spawn?.child_conversation_id ?? null,
		teammate_id: spawn?.teammate_id ?? null,
		same_actor_as_channel_id:
			spawn?.reused_actor?.same_actor_as_channel_id ?? null,
		reused_actor_id: spawn?.reused_actor?.actor_id ?? null,
		prior_agent_spawn_id: spawn?.reused_actor?.prior_agent_spawn_id ?? null,
		route_source:
			(input.resolution.channel_kind === "captain" || input.resolution.channel_kind === "teammate_direct")
				? input.resolution.channel_kind
				: input.resolution.channel_kind === "graph_ai_node"
					? "graph_node"
					: "spawn_lineage",
		turn_ordinal: input.resolution.turn_ordinal,
		call_ordinal: input.resolution.call_ordinal,
		response_entry_id: input.responseEntryId,
		resolution_json: stableJson(input.resolution),
		route_status: "matched",
	};
}

function assertNormalizedMatchedRouteProjection(
	input: Readonly<{
		route: ReplayRouteRow;
		runId: string;
		scenario: LoadedScenarioInput;
		productDb: SessionDbHandle;
	}>,
): ModelCallChannelResolution {
	const resolution = parseNormalizedResolution(input.route.resolution_json);
	const product = readExactProductCall(
		input.productDb,
		resolution.model_call_id,
		resolution.operation_id,
	);
	const response = responseAtCoordinate(input.scenario, resolution);
	if (!response) {
		throw routeProjectionError(
			"A matched route's normalized resolution lost its frozen response coordinate.",
			{ model_call_id: input.route.model_call_id },
		);
	}
	const expected = normalizedMatchedRouteProjection({
		runId: input.runId,
		scenarioId: input.scenario.scenario.scenario_id,
		resolution,
		product,
		responseEntryId: response.entry_id,
	});
	const actual = Object.fromEntries(
		MATCHED_ROUTE_PROJECTION_KEYS.map((key) => [key, input.route[key]]),
	) as MatchedRouteProjection;
	const differingFields = MATCHED_ROUTE_PROJECTION_KEYS.filter(
		(key) => !Object.is(actual[key], expected[key]),
	);
	if (differingFields.length > 0) {
		throw routeProjectionError(
			"Persisted flattened route evidence is not the exact normalized resolution projection.",
			{
				model_call_id: input.route.model_call_id,
				differing_fields: differingFields,
			},
		);
	}
	return resolution;
}

function insertRoute(
	sqlite: Database,
	runId: string,
	scenarioId: string,
	resolution: ModelCallChannelResolution,
	product: ProductModelCallEvidence,
	status: "matched" | "missing" | "ambiguous" | "invalid",
	responseEntryId: string | undefined,
	failureCode: string | undefined,
	observedAt: string,
): number {
	const graph = resolution.graph;
	const spawn = resolution.spawn;
	const matchedProjection =
		status === "matched"
			? normalizedMatchedRouteProjection({
					runId,
					scenarioId,
					resolution,
					product,
					responseEntryId,
				})
			: undefined;
	return sqlite
		.query(
			`INSERT INTO replay_model_call_routes (
			   run_id, scenario_id, model_call_id, operation_id,
			   request_ref, model_call_created_event_seq,
			   channel_id, channel_kind,
			   graph_id, graph_version_id, flow_run_id, node_run_id, graph_node_id, node_attempt,
				   actor_id, actor_discriminator, conversation_id, turn_id,
			   agent_spawn_id, child_turn_id, child_input_item_id, parent_channel_id,
			   parent_turn_ordinal, parent_call_ordinal, parent_model_call_id,
			   spawn_tool_invocation_id, spawn_model_tool_call_id,
			   child_actor_id, child_conversation_id, teammate_id,
			   same_actor_as_channel_id, reused_actor_id, prior_agent_spawn_id,
			   route_source, turn_ordinal, call_ordinal, response_entry_id,
			   resolution_json, route_status, terminal_status, failure_code, observed_at
			 ) VALUES (
			   @run_id, @scenario_id, @model_call_id, @operation_id,
			   @request_ref, @model_call_created_event_seq,
			   @channel_id, @channel_kind,
			   @graph_id, @graph_version_id, @flow_run_id, @node_run_id, @graph_node_id, @node_attempt,
				   @actor_id, @actor_discriminator, @conversation_id, @turn_id,
			   @agent_spawn_id, @child_turn_id, @child_input_item_id, @parent_channel_id,
			   @parent_turn_ordinal, @parent_call_ordinal, @parent_model_call_id,
			   @spawn_tool_invocation_id, @spawn_model_tool_call_id,
			   @child_actor_id, @child_conversation_id, @teammate_id,
			   @same_actor_as_channel_id, @reused_actor_id, @prior_agent_spawn_id,
			   @route_source, @turn_ordinal, @call_ordinal, @response_entry_id,
			   @resolution_json, @route_status, 'pending', @failure_code, @observed_at
			 )`,
		)
		.run({
			...(matchedProjection ?? {
				run_id: runId,
				scenario_id: scenarioId,
				model_call_id: resolution.model_call_id,
				operation_id: resolution.operation_id,
				request_ref: product.request_ref,
				model_call_created_event_seq: product.created_event_seq,
				channel_id: resolution.channel_id,
				channel_kind: resolution.channel_kind,
				graph_id: graph?.graph_id ?? null,
				graph_version_id: graph?.graph_version_id ?? null,
				flow_run_id: graph?.flow_run_id ?? null,
				node_run_id: graph?.node_run_id ?? null,
				graph_node_id: graph?.graph_node_id ?? null,
				node_attempt: graph?.node_attempt ?? null,
				actor_id: resolution.actor_id,
				actor_discriminator: resolution.actor_discriminator,
				conversation_id: resolution.conversation_id,
				turn_id: resolution.turn_id,
				agent_spawn_id: spawn?.agent_spawn_id ?? null,
				child_turn_id: spawn?.child_turn_id ?? null,
				child_input_item_id: spawn?.child_input_item_id ?? null,
				parent_channel_id: spawn?.parent_channel_id ?? null,
				parent_turn_ordinal: spawn?.parent_turn_ordinal ?? null,
				parent_call_ordinal: spawn?.parent_call_ordinal ?? null,
				parent_model_call_id: spawn?.parent_model_call_id ?? null,
				spawn_tool_invocation_id: spawn?.tool_invocation_id ?? null,
				spawn_model_tool_call_id: spawn?.spawn_tool_call_id ?? null,
				child_actor_id: spawn?.child_actor_id ?? null,
				child_conversation_id: spawn?.child_conversation_id ?? null,
				teammate_id: spawn?.teammate_id ?? null,
				same_actor_as_channel_id:
					spawn?.reused_actor?.same_actor_as_channel_id ?? null,
				reused_actor_id: spawn?.reused_actor?.actor_id ?? null,
				prior_agent_spawn_id: spawn?.reused_actor?.prior_agent_spawn_id ?? null,
				route_source:
					(resolution.channel_kind === "captain" || resolution.channel_kind === "teammate_direct")
						? resolution.channel_kind
						: resolution.channel_kind === "graph_ai_node"
							? "graph_node"
							: "spawn_lineage",
				turn_ordinal: resolution.turn_ordinal,
				call_ordinal: resolution.call_ordinal,
				response_entry_id: null,
				resolution_json: stableJson(resolution),
				route_status: status,
			}),
			failure_code: failureCode ?? null,
			observed_at: observedAt,
		}).changes;
}

function insertUnresolvedRoute(
	sqlite: Database,
	runId: string,
	scenarioId: string,
	product: ProductModelCallEvidence,
	status: "ambiguous" | "invalid",
	failureCode: string,
	observedAt: string,
): void {
	sqlite
		.query(
			`INSERT INTO replay_model_call_routes (
			   run_id, scenario_id, model_call_id, operation_id,
			   request_ref, model_call_created_event_seq,
			   route_status, terminal_status, failure_code, observed_at
			 ) VALUES (
			   @run_id, @scenario_id, @model_call_id, @operation_id,
			   @request_ref, @model_call_created_event_seq,
			   @route_status, 'pending', @failure_code, @observed_at
			 )`,
		)
		.run({
			run_id: runId,
			scenario_id: scenarioId,
			model_call_id: product.model_call_id,
			operation_id: product.operation_id,
			request_ref: product.request_ref,
			model_call_created_event_seq: product.created_event_seq,
			route_status: status,
			failure_code: failureCode,
			observed_at: observedAt,
		});
}

function markExistingOrInsertFailureRoute(
	sqlite: Database,
	runId: string,
	scenarioId: string,
	resolution: ModelCallChannelResolution,
	product: ProductModelCallEvidence,
	failureCode: string,
	observedAt: string,
): void {
	const existing = readRoute(sqlite, runId, resolution.model_call_id);
	if (existing) {
		sqlite
			.query(
				`UPDATE replay_model_call_routes SET failure_code = ?
				 WHERE run_id = ? AND model_call_id = ?`,
			)
			.run(failureCode, runId, resolution.model_call_id);
		return;
	}
	insertRoute(
		sqlite,
		runId,
		scenarioId,
		resolution,
		product,
		"invalid",
		undefined,
		failureCode,
		observedAt,
	);
}

function validateResponseTools(
	entry: ReturnType<typeof responseAtCoordinate> & {},
	request: ModelRequest,
): void {
	const tools = request.tools ?? [];
	for (const call of entry.response.tool_calls ?? []) {
		const visible = tools.filter((tool) => tool.id === call.tool_id);
		if (visible.length === 0) {
			throw new ReplayLedgerError(
				"TOOL_NOT_VISIBLE",
				"A frozen response tool is not visible in the exact actual request.",
				{ tool_id: call.tool_id, tool_call_id: call.tool_call_id },
			);
		}
		if (visible.length !== 1) {
			throw new ReplayLedgerError(
				"TOOL_VISIBLE_AMBIGUOUS",
				"A frozen response tool ID is duplicated in the exact actual request.",
				{ tool_id: call.tool_id, count: visible.length },
			);
		}
		const schemaFailure = validateJsonSchemaLite(
			call.arguments_json,
			visible[0]!.input_schema,
		);
		if (schemaFailure) {
			throw new ReplayLedgerError(
				"TOOL_ARGUMENT_SCHEMA_INVALID",
				"A frozen response tool call does not satisfy the exact visible input schema.",
				{
					tool_id: call.tool_id,
					tool_call_id: call.tool_call_id,
					schema_failure: schemaFailure,
				},
			);
		}
	}
}

function responseAtCoordinate(
	scenario: LoadedScenarioInput,
	resolution: ModelCallChannelResolution,
) {
	return scenario.model_responses.find(
		(entry) =>
			entry.channel_id === resolution.channel_id &&
			entry.turn_ordinal === resolution.turn_ordinal &&
			entry.call_ordinal === resolution.call_ordinal,
	);
}

function readExactProductCall(
	db: SessionDbHandle,
	modelCallId: string,
	operationId: string,
): ProductModelCallEvidence {
	const rows = db.sqlite
		.prepare(
			`SELECT call.model_call_id, call.model_call_id AS operation_id,
			        'model-call:' || call.model_call_id || ':' ||
			          (SELECT MIN(event.event_seq) FROM events event
			            WHERE event.operation_id=call.model_call_id AND event.event_type IN ('operation.starting', 'operation.running', 'operation.terminal')) AS request_ref,
			        (SELECT MIN(event.event_seq) FROM events event
			          WHERE event.operation_id=call.model_call_id AND event.event_type IN ('operation.starting', 'operation.running', 'operation.terminal')) AS created_event_seq,
			        (SELECT MAX(event.event_seq) FROM events event
			          WHERE event.operation_id=call.model_call_id AND event.event_type IN ('operation.starting', 'operation.running', 'operation.terminal')) AS last_event_seq,
			        operation.operation_status, operation.outcome,
			        call.error_json,
			        CASE WHEN call.response_first_item_id IS NULL THEN NULL
			             ELSE call.response_first_item_id || ':' || call.response_last_item_id
			        END AS response_ref
			   FROM model_calls call
			   JOIN operations operation ON operation.operation_id=call.model_call_id
			  WHERE call.model_call_id = ? AND call.model_call_id = ?`,
		)
		.all(modelCallId, operationId) as ProductModelCallEvidence[];
	if (rows.length !== 1) {
		throw new ReplayLedgerError(
			"PRODUCT_MODEL_CALL_INVALID",
			"Expected one exact authenticated product ModelCall row.",
			{
				model_call_id: modelCallId,
				operation_id: operationId,
				count: rows.length,
			},
		);
	}
	return deepFreeze({ ...rows[0]! });
}

function tryReadExactProductCall(
	db: SessionDbHandle,
	modelCallId: string,
	operationId: string,
): ProductModelCallEvidence | undefined {
	try {
		return readExactProductCall(db, modelCallId, operationId);
	} catch {
		return undefined;
	}
}

function readProductTerminal(
	db: SessionDbHandle,
	route: ReplayRouteRow,
): ProductTerminalEvidence | undefined {
	const call = readExactProductCall(
		db,
		route.model_call_id,
		route.operation_id,
	);
	if (
		call.operation_status === "starting" ||
		call.operation_status === "running"
	) {
		if (call.outcome !== null || call.response_ref !== null) {
			throw new ReplayLedgerError(
				"PRODUCT_TERMINAL_CONFLICT",
				"A starting product ModelCall contains terminal projection state.",
			);
		}
		return undefined;
	}
	const terminalStatus = terminalStatusForProductCall(call);
	const eventType = "operation.terminal";
	const rows = db.sqlite
		.prepare(
			`SELECT event_seq, event_type, occurred_at, operation_id, payload_json
			   FROM events
			  WHERE operation_id=? AND event_type='operation.terminal'`,
		)
		.all(route.operation_id) as Array<{
			event_seq: number;
			event_type: string;
			occurred_at: string;
			operation_id: string;
			payload_json: string;
		}>;
	if (rows.length !== 1) {
		throw new ReplayLedgerError(
			"PRODUCT_TERMINAL_CONFLICT",
			"The product terminal Operation event is missing or ambiguous.",
		);
	}
	const row = rows[0]!;
	const payload = recordValue(JSON.parse(row.payload_json));
	if (
		!payload ||
		row.event_seq !== call.last_event_seq ||
		row.operation_id !== call.operation_id ||
		payload.operation_status !== call.operation_status ||
		payload.outcome !== call.outcome ||
		(call.outcome === "success") !== (call.response_ref !== null)
	) {
		throw new ReplayLedgerError(
			"PRODUCT_TERMINAL_CONFLICT",
			"The product ModelCall row and registered terminal event disagree.",
		);
	}
	const errorValue =
		terminalStatus === "failed" && call.error_json
			? recordValue(JSON.parse(call.error_json))
			: undefined;
	if (terminalStatus === "failed" && !errorValue) {
		throw new ReplayLedgerError(
			"PRODUCT_TERMINAL_CONFLICT",
			"The failed or unknown product ModelCall has no normalized error fact.",
		);
	}
	const terminalErrorJson =
		terminalStatus === "failed" && errorValue ? stableJson(errorValue) : null;
	const terminalFailureCode =
		terminalStatus === "failed"
			? nonblank(errorValue?.code)
				? errorValue.code
				: call.outcome === "unknown"
					? "model_call_unknown"
					: "model_call_failed"
			: null;
	return deepFreeze({
		terminal_status: terminalStatus,
		terminal_at: row.occurred_at,
		terminal_failure_code: terminalFailureCode,
		terminal_error_json: terminalErrorJson,
		product_terminal_event_seq: row.event_seq,
		product_terminal_event_type: eventType,
	});
}

function terminalStatusForProductCall(
	call: ProductModelCallEvidence,
): ReplayTerminalStatus {
	if (call.operation_status === "finished" && call.outcome === "success") {
		return "completed";
	}
	if (
		(call.operation_status === "finished" ||
			call.operation_status === "crashed") &&
		(call.outcome === "failure" || call.outcome === "unknown")
	) {
		return "failed";
	}
	if (call.operation_status === "finished" && call.outcome === "cancelled") {
		return "cancelled";
	}
	if (
		(call.operation_status === "finished" ||
			call.operation_status === "crashed") &&
		call.outcome === "interrupted"
	) {
		return "interrupted";
	}
	throw new ReplayLedgerError(
		"PRODUCT_TERMINAL_CONFLICT",
		"The product ModelCall terminal status/outcome mapping is not normalized.",
		{ operation_status: call.operation_status, outcome: call.outcome },
	);
}

function normalizedSnapshots(input: LoadedScenarioInput): Readonly<{
	scenario: string;
	conversation: string;
	loaded: LoadedScenarioInput;
}> {
	const scenario = stableJson(input.scenario);
	const conversation = input.conversation
		.map((entry) => stableJson(entry))
		.join("\n");
	// This is a frozen, already admitted input, including request-comparison fixtures.
	// Public normalized admission remains in the CLI's default loader.
	const loaded = parseScenarioInputDocuments(scenario, conversation, "request-comparison", () => scenarioResponseProvenance(input));
	admitRuntimeReferences(loaded, runtimeReferences(input));
	return { scenario, conversation, loaded };
}

function readRun(sqlite: Database, runId: string): ReplayRunRow {
	let row: ReplayRunRow | undefined;
	try {
		row = sqlite
			.query("SELECT * FROM replay_runs WHERE run_id = ?")
			.get(runId) as ReplayRunRow | undefined;
	} catch (error) {
		throw new ReplayLedgerError(
			"SIDECAR_SCHEMA_INVALID",
			"The supplied SQLite file is not a Replay sidecar with the required schema.",
			{ cause: errorMessage(error) },
		);
	}
	if (!row) {
		throw new ReplayLedgerError(
			"RUN_NOT_FOUND",
			"The Replay sidecar does not contain the exact requested run.",
			{ run_id: runId },
		);
	}
	return row;
}

function readRoute(
	sqlite: Database,
	runId: string,
	modelCallId: string,
): ReplayRouteRow | undefined {
	return sqlite
		.query(
			`SELECT * FROM replay_model_call_routes
			 WHERE run_id = ? AND model_call_id = ?`,
		)
		.get(runId, modelCallId) as ReplayRouteRow | undefined;
}

function readResponseAtCoordinate(
	sqlite: Database,
	runId: string,
	resolution: ModelCallChannelResolution,
): ReplayResponseRow | undefined {
	return sqlite
		.query(
			`SELECT * FROM replay_response_entries
			 WHERE run_id = ? AND channel_id = ?
			   AND turn_ordinal = ? AND call_ordinal = ?`,
		)
		.get(
			runId,
			resolution.channel_id,
			resolution.turn_ordinal,
			resolution.call_ordinal,
		) as ReplayResponseRow | undefined;
}

function readResponseByEntry(
	sqlite: Database,
	runId: string,
	entryId: string,
): ReplayResponseRow | undefined {
	return sqlite
		.query(
			`SELECT * FROM replay_response_entries
			 WHERE run_id = ? AND entry_id = ?`,
		)
		.get(runId, entryId) as ReplayResponseRow | undefined;
}

const LEDGER_RESOLUTION_BASE_KEYS = [
	"channel_id",
	"channel_kind",
	"turn_ordinal",
	"call_ordinal",
	"model_call_id",
	"operation_id",
	"actor_id",
	"actor_discriminator",
	"conversation_id",
	"turn_id",
] as const;
const LEDGER_RESOLUTION_GRAPH_KEYS = [
	"graph_id",
	"graph_version_id",
	"flow_run_id",
	"node_run_id",
	"graph_node_id",
	"node_attempt",
] as const;
const LEDGER_RESOLUTION_SPAWN_KEYS = [
	"agent_spawn_id",
	"child_turn_id",
	"child_input_item_id",
	"parent_channel_id",
	"parent_turn_ordinal",
	"parent_call_ordinal",
	"parent_model_call_id",
	"tool_invocation_id",
	"spawn_tool_call_id",
	"child_actor_id",
	"child_conversation_id",
] as const;
const LEDGER_RESOLUTION_SPAWN_OPTIONAL_KEYS = [
	"teammate_id",
	"reused_actor",
] as const;
const LEDGER_RESOLUTION_REUSED_KEYS = [
	"same_actor_as_channel_id",
	"actor_id",
	"prior_agent_spawn_id",
] as const;

function parseNormalizedResolution(
	value: string | null,
): ModelCallChannelResolution {
	if (!nonblank(value)) {
		throw routeProjectionError(
			"A matched route lost its normalized resolution JSON.",
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch (error) {
		throw routeProjectionError(
			"A matched route contains malformed resolution JSON.",
			{
				cause: errorMessage(error),
			},
		);
	}
	if (!isExactLedgerResolution(parsed)) {
		throw routeProjectionError(
			"A matched route contains a non-closed resolution JSON shape.",
		);
	}
	if (stableJson(parsed) !== value) {
		throw routeProjectionError(
			"A matched route's resolution JSON bytes are not normalized.",
		);
	}
	return parsed;
}

function isExactLedgerResolution(
	value: unknown,
): value is ModelCallChannelResolution {
	if (!isPlainJsonRecord(value)) return false;
	const kind = value.channel_kind;
	if (
		kind !== "captain" &&
		kind !== "teammate_direct" &&
		kind !== "graph_ai_node" &&
		kind !== "spawned_agent"
	) {
		return false;
	}
	const required =
		(kind === "captain" || kind === "teammate_direct")
			? LEDGER_RESOLUTION_BASE_KEYS
			: kind === "graph_ai_node"
				? [...LEDGER_RESOLUTION_BASE_KEYS, "graph"]
				: [...LEDGER_RESOLUTION_BASE_KEYS, "spawn"];
	const allowed = kind === "spawned_agent" ? [...required, "graph"] : required;
	if (!hasRequiredAllowedKeys(value, required, allowed)) return false;
	if (
		![
			"channel_id",
			"model_call_id",
			"operation_id",
			"conversation_id",
			"turn_id",
		].every((key) => nonblank(value[key])) ||
		!((nonblank(value.actor_id) && value.actor_discriminator === null) ||
			(value.actor_id === null &&
				value.actor_discriminator === "actor_default_ai_node")) ||
		!positiveSafeInteger(value.turn_ordinal) ||
		!positiveSafeInteger(value.call_ordinal)
	) {
		return false;
	}
	if (kind === "graph_ai_node") return isExactLedgerGraph(value.graph);
	if (kind === "captain" || kind === "teammate_direct") return true;
	return (
		isExactLedgerSpawn(value.spawn) &&
		(!Object.hasOwn(value, "graph") || isExactLedgerGraph(value.graph))
	);
}

function isExactLedgerGraph(value: unknown): boolean {
	return (
		isPlainJsonRecord(value) &&
		hasExactKeys(value, LEDGER_RESOLUTION_GRAPH_KEYS) &&
		[
			"graph_id",
			"graph_version_id",
			"flow_run_id",
			"node_run_id",
			"graph_node_id",
		].every((key) => nonblank(value[key])) &&
		positiveSafeInteger(value.node_attempt)
	);
}

function isExactLedgerSpawn(value: unknown): boolean {
	if (
		!isPlainJsonRecord(value) ||
		!hasRequiredAllowedKeys(value, LEDGER_RESOLUTION_SPAWN_KEYS, [
			...LEDGER_RESOLUTION_SPAWN_KEYS,
			...LEDGER_RESOLUTION_SPAWN_OPTIONAL_KEYS,
		]) ||
		![
			"agent_spawn_id",
			"child_turn_id",
			"child_input_item_id",
			"parent_channel_id",
			"parent_model_call_id",
			"tool_invocation_id",
			"spawn_tool_call_id",
			"child_actor_id",
			"child_conversation_id",
		].every((key) => nonblank(value[key])) ||
		!positiveSafeInteger(value.parent_turn_ordinal) ||
		!positiveSafeInteger(value.parent_call_ordinal) ||
		value.agent_spawn_id !== value.tool_invocation_id
	) {
		return false;
	}
	const hasTeammateId = Object.hasOwn(value, "teammate_id");
	if (hasTeammateId && !nonblank(value.teammate_id)) {
		return false;
	}
	const hasReuse = Object.hasOwn(value, "reused_actor");
	if (!hasReuse) return true;
	const reused = value.reused_actor;
	return (
		isPlainJsonRecord(reused) &&
		hasExactKeys(reused, LEDGER_RESOLUTION_REUSED_KEYS) &&
		LEDGER_RESOLUTION_REUSED_KEYS.every((key) => nonblank(reused[key])) &&
		reused.actor_id === value.child_actor_id &&
		reused.prior_agent_spawn_id !== value.agent_spawn_id
	);
}

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(
	value: Record<string, unknown>,
	expected: readonly string[],
): boolean {
	const keys = Object.keys(value);
	return (
		keys.length === expected.length &&
		keys.every((key) => expected.includes(key)) &&
		expected.every((key) => Object.hasOwn(value, key))
	);
}

function hasRequiredAllowedKeys(
	value: Record<string, unknown>,
	required: readonly string[],
	allowed: readonly string[],
): boolean {
	return (
		Object.keys(value).every((key) => allowed.includes(key)) &&
		required.every((key) => Object.hasOwn(value, key))
	);
}

function positiveSafeInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && Number(value) > 0;
}

function routeProjectionError(
	message: string,
	details: Readonly<Record<string, unknown>> = {},
): ReplayLedgerError {
	return new ReplayLedgerError("ROUTE_PROJECTION_MISMATCH", message, details);
}

function updateRunTerminalSummary(
	sqlite: Database,
	runId: string,
	at: string,
): void {
	const run = readRun(sqlite, runId);
	const counts = sqlite
		.query(
			`SELECT
			   COUNT(*) AS total,
			   SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END) AS completed,
			   SUM(CASE WHEN state IN ('failed', 'cancelled', 'interrupted') THEN 1 ELSE 0 END) AS unsuccessful
			 FROM replay_response_entries WHERE run_id = ?`,
		)
		.get(runId) as { total: number; completed: number; unsuccessful: number };
	if (counts.unsuccessful > 0) {
		markRunFailed(sqlite, runId, "MODEL_CALL_TERMINAL_FAILURE", at);
		return;
	}
	if (
		run.input_state === "strict_ready" &&
		counts.total > 0 &&
		counts.completed === counts.total
	) {
		sqlite
			.query(
				`UPDATE replay_runs
				 SET status = 'completed', finished_at = ?, failure_code = NULL
				 WHERE run_id = ? AND status = 'running'`,
			)
			.run(at, runId);
	}
}

function markRunFailed(
	sqlite: Database,
	runId: string,
	failureCode: string,
	at: string,
): void {
	sqlite
		.query(
			`UPDATE replay_runs
			 SET status = 'failed', finished_at = COALESCE(finished_at, @finished_at),
			     failure_code = @failure_code
			 WHERE run_id = @run_id AND status <> 'failed'`,
		)
		.run({ run_id: runId, finished_at: at, failure_code: failureCode });
}

function markRunFailedOutsideTransaction(
	sqlite: Database,
	runId: string,
	failureCode: string,
	at: string,
): void {
	beginImmediate(sqlite);
	try {
		markRunFailed(sqlite, runId, failureCode, at);
		commit(sqlite);
	} catch (error) {
		rollback(sqlite);
		throw error;
	}
}

function openSidecarConnection(path: string): Database {
	const sqlite = new Database(path, { strict: true });
	sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
	const foreignKeys = sqlite.query("PRAGMA foreign_keys").get() as {
		foreign_keys: number;
	};
	if (foreignKeys.foreign_keys !== 1) {
		sqlite.close();
		throw new ReplayLedgerError(
			"SIDECAR_SCHEMA_INVALID",
			"Every Replay sidecar connection must enforce foreign keys.",
		);
	}
	return sqlite;
}

function assertNewArtifactPath(path: string): void {
	if (!nonblank(path) || path === ":memory:") {
		throw new ReplayLedgerError(
			"ARTIFACT_PATH_INVALID",
			"Replay sidecar initialization requires one filesystem artifact path.",
		);
	}
	if (existsSync(path)) {
		throw new ReplayLedgerError(
			"SIDECAR_ALREADY_EXISTS",
			"Replay sidecar initialization never replaces an existing artifact.",
		);
	}
}

function assertExistingArtifactPath(path: string): void {
	if (!nonblank(path) || path === ":memory:") {
		throw new ReplayLedgerError(
			"ARTIFACT_PATH_INVALID",
			"Replay sidecar reopen requires one filesystem artifact path.",
		);
	}
	if (!existsSync(path)) {
		throw new ReplayLedgerError(
			"SIDECAR_NOT_FOUND",
			"The Replay sidecar artifact does not exist.",
		);
	}
	const stat = lstatSync(path);
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new ReplayLedgerError(
			"SIDECAR_NOT_REGULAR",
			"The Replay sidecar must be one regular, non-symlink SQLite file.",
		);
	}
}

function assertRunId(runId: string): void {
	if (!nonblank(runId)) {
		throw new ReplayLedgerError(
			"RUN_ID_INVALID",
			"Replay run_id must be nonblank.",
		);
	}
}

function beginImmediate(sqlite: Database): void {
	sqlite.exec("BEGIN IMMEDIATE");
}

function commit(sqlite: Database): void {
	sqlite.exec("COMMIT");
}

function rollback(sqlite: Database): void {
	try {
		sqlite.exec("ROLLBACK");
	} catch {
		// The original failure remains authoritative when no transaction is active.
	}
}

/**
 * Whether an action belongs to the Graph whose Flow an authoring wait was captured for. A Run is aimed at
 * the Graph's Preview (or current GraphVersion); a queued message at a node's Conversation or Actor; an
 * answer to a question at the node that asked it. Only the action wait (not the preview wait) accepts the
 * latter two and the current GraphVersion.
 */
export function authoringActionTargetsBoundGraph(input: Readonly<{
	kind: string;
	target: Readonly<Record<string, unknown>>;
	binding_id: string;
	boundary: "action_wait" | "timeout_grace";
}>): boolean {
	const reference = "ref" in input.target ? (input.target.ref as Readonly<Record<string, any>>) : undefined;
	const nodeOf = (value: Readonly<Record<string, any>> | undefined) => value?.graph_binding_id as string | undefined;
	if (input.kind === "flow.continue_from") return input.boundary === "action_wait" && reference?.type === "graph_node" && reference.scope === "named" && reference.graph_binding_id === input.binding_id;
	if (input.kind === "conversation.message.submit") {
		const node = reference?.type === "conversation" ? reference.actor?.node : reference?.type === "actor" ? reference.node : undefined;
		return input.boundary === "action_wait" && nodeOf(node) === input.binding_id;
	}
	if (input.kind === "input.answer") {
		return input.boundary === "action_wait" && reference?.type === "pending_input" && nodeOf(reference.node) === input.binding_id;
	}
	if (reference?.type === "preview") return reference.scope === "latest" && reference.graph_binding_id === input.binding_id;
	if (reference?.type === "graph_version") {
		return input.boundary === "action_wait" && reference.scope === "current" && reference.graph_binding_id === input.binding_id;
	}
	return false;
}

/** Bind a graph-free wait to the still-running native call at its exact channel. */
function readAsyncAuthoringMissingCallDetails(input: {
	ledger: ReplayLedger; context: ActionTimeoutContext;
	productDb: SessionDbHandle; routes: readonly ReplayRouteRow[];
}): AuthoringTimeoutMissingCallDetails | undefined {
	try {
		const { ledger, context, productDb, routes } = input;
		const wait = context.wait_for;
		if (!isReplayAsyncWait(wait) || productDb.session.session_id !== context.state.session_id ||
			!Number.isFinite(context.wall_started_at_ms) || !Number.isFinite(context.wall_expires_at_ms) ||
			context.wall_started_at_ms >= context.wall_expires_at_ms) return undefined;
		const action = ledger.frozenScenarioInput.actions.find(action => action.action_id === context.action_id);
		if (!action || stableJson(action.wait_for) !== stableJson(wait)) return undefined;
		const pending = routes.filter(route => route.route_status !== "matched");
		if (pending.length !== 1) return undefined;
		const route = pending[0]!;
		if (route.run_id !== ledger.runId || route.scenario_id !== ledger.frozenScenarioInput.scenario.scenario_id ||
			route.route_status !== "missing" || route.failure_code !== "RESPONSE_MISSING" || route.terminal_status !== "pending" ||
			route.response_entry_id !== null || route.terminal_failure_code !== null || route.terminal_at !== null ||
			route.product_terminal_event_seq !== null || route.product_terminal_event_type !== null || route.terminal_error_json !== null ||
			routes.some(other => other !== route && (other.route_status !== "matched" || other.terminal_status !== "completed"))) return undefined;
		const resolution = revalidateHistoricalModelCallChannel({ scenario_input: ledger.frozenScenarioInput,
			model_call_id: route.model_call_id, operation_id: route.operation_id,
			expected_resolution: parseNormalizedResolution(route.resolution_json), db: productDb });
		let childOfWaitedSource = false;
		if (resolution.spawn && "source" in wait) {
			const source = resolveScenarioToolInvocation(productDb, ledger.frozenScenarioInput, wait.source);
			const native = productDb.sqlite.prepare("SELECT mode FROM agent_spawns WHERE agent_spawn_id=?")
				.get(source.tool_invocation_id) as { mode: string } | undefined;
			const admissionWait = backgroundAgentAdmissionWaitMatches(wait, source, native?.mode);
			if (["agent.returned", "notice.delivered", "notice.turn.completed"].includes(wait.kind) || admissionWait) {
				let ancestor = resolution;
				const visited = new Set<string>();
				while (ancestor.spawn && !visited.has(ancestor.model_call_id)) {
					visited.add(ancestor.model_call_id);
					if (ancestor.spawn.tool_invocation_id === source.tool_invocation_id) { childOfWaitedSource = true; break; }
					const parent = routes.find(candidate => candidate.model_call_id === ancestor.spawn!.parent_model_call_id);
					if (!parent || parent.route_status !== "matched") break;
					ancestor = revalidateHistoricalModelCallChannel({ scenario_input: ledger.frozenScenarioInput,
						model_call_id: parent.model_call_id, operation_id: parent.operation_id,
						expected_resolution: parseNormalizedResolution(parent.resolution_json), db: productDb });
				}
			}
		}

		if ((!childOfWaitedSource && !["captain", "teammate_direct"].includes(resolution.channel_kind)) || resolution.channel_id !== route.channel_id ||
			resolution.channel_kind !== route.channel_kind || resolution.turn_ordinal !== route.turn_ordinal || resolution.call_ordinal !== route.call_ordinal) return undefined;
		if (childOfWaitedSource) {
			// The exact child request belongs to the waited Agent round (including a successful background admission).
		} else if (wait.kind === "conversation.turn.status") {
			if (resolution.channel_id !== wait.channel_id || resolution.turn_ordinal !== wait.turn_ordinal) return undefined;
		} else {
			const source = wait.source;
			if (resolution.channel_id !== source.channel_id) return undefined;
			if (resolution.turn_ordinal === source.turn_ordinal) {
				// The source tool may not exist yet: authoring first stops at its preceding request.
				if (resolution.call_ordinal > source.call_ordinal) resolveScenarioToolInvocation(productDb, ledger.frozenScenarioInput, source);
			} else {
				if (wait.kind === "tool.status" || wait.kind === "tool.result" || wait.kind === "agent.returned") return undefined;
				const tool = resolveScenarioToolInvocation(productDb, ledger.frozenScenarioInput, source);
				const delivered = automaticCaptainTurnSource(readAutomaticCaptainTurnProof(productDb, resolution.turn_id), resolution.turn_id);
				if (delivered?.kind !== "runtime_notices" || !delivered.tool_invocation_ids.includes(tool.tool_invocation_id)) return undefined;
			}
		}
		if (!timestampWithinAction(route.observed_at, context.wall_started_at_ms, context.wall_expires_at_ms)) {
			// A declared Turn wait can begin just after the preceding Flow wait
			// observed success. Keep the already-pending native notice in scope.
			const source = wait.kind === "conversation.turn.status" && resolution.channel_kind === "captain"
				? automaticCaptainTurnSource(readAutomaticCaptainTurnProof(productDb, resolution.turn_id), resolution.turn_id)
				: undefined;
			if (!source || source.kind !== "flow_terminal" || !context.state.graphs.some(graph => graph.flow_run_id === source.flow_run_id && graph.graph_id === source.graph_id) ||
				!timestampPrecedesDeadline(route.observed_at, context.wall_expires_at_ms)) return undefined;
		}
		const product = readExactProductCall(productDb, route.model_call_id, route.operation_id);
		const owner = productDb.sqlite.prepare(`SELECT turn.turn_id, turn.actor_id, turn.conversation_id,
			call.usage_json, call.stop_reason, call.error_json, operation.terminal_at
			FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id
			JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.model_call_id=?`)
			.get(route.model_call_id) as Record<string, unknown> | undefined;
		if (!owner || product.request_ref !== route.request_ref || product.created_event_seq !== route.model_call_created_event_seq ||
			product.operation_status !== "running" || product.outcome !== null || product.response_ref !== null ||
			owner.turn_id !== resolution.turn_id || owner.actor_id !== resolution.actor_id || owner.conversation_id !== resolution.conversation_id ||
			owner.usage_json !== null || owner.stop_reason !== null || owner.error_json !== null || owner.terminal_at !== null) return undefined;
		return Object.freeze({ ledger, context, identity_fingerprint: stableJson({ wait, route, resolution, product, owner }),
			model_call_id: route.model_call_id, operation_id: route.operation_id, request_ref: route.request_ref,
			coordinate: Object.freeze({ channel_id: resolution.channel_id, turn_ordinal: resolution.turn_ordinal, call_ordinal: resolution.call_ordinal }) });
	} catch { return undefined; }
}

function readAuthoringTimeoutMissingCallDetails(
	input: Readonly<{
		ledger: ReplayLedger;
		context: ActionTimeoutContext;
		productDb: SessionDbHandle;
		routes: readonly ReplayRouteRow[];
		boundary: "action_wait" | "timeout_grace";
	}>,
): AuthoringTimeoutMissingCallDetails | undefined {
	if (input.boundary === "action_wait" && isReplayAsyncWait(input.context.wait_for)) {
		return readAsyncAuthoringMissingCallDetails(input);
	}
	try {
		const { ledger, context, productDb } = input;
		const graphBindingId =
			context.wait_for.kind === "flow.status"
				? context.wait_for.flow_run.graph_binding_id
				: undefined;
		const graphState = graphBindingId
			? context.state.graphs.filter(
					(graph) => graph.binding_id === graphBindingId,
				)[0]
			: undefined;
		if (
			!Number.isFinite(context.wall_started_at_ms) ||
			!Number.isFinite(context.wall_expires_at_ms) ||
			context.wall_started_at_ms >= context.wall_expires_at_ms ||
			context.wait_for.kind !== "flow.status" ||
			!nonblank(context.state.session_id) ||
			!graphState ||
			context.state.graphs.filter(
				(graph) => graph.binding_id === graphState.binding_id,
			).length !== 1 ||
			context.state.graphs.filter(
				(graph) => graph.graph_id === graphState.graph_id,
			).length !== 1 ||
			!nonblank(graphState.flow_run_id) ||
			productDb.session.session_id !== context.state.session_id
		) {
			return undefined;
		}
		const actions = ledger.frozenScenarioInput.actions.filter(
			(action) => action.action_id === context.action_id,
		);
		const action = actions.length === 1 ? actions[0] : undefined;
		const actionTargetsGraph = action
			? authoringActionTargetsBoundGraph({
					kind: action.kind,
					target: action.target,
					binding_id: graphState.binding_id,
					boundary: input.boundary,
				})
			: false;
		if (
			!action ||
			(input.boundary === "action_wait"
				? (action.kind !== "graph.run.start" && action.kind !== "conversation.message.submit" && action.kind !== "input.answer") ||
					(context.wait_for.status !== "succeeded" &&
						context.wait_for.status !== "waiting_input")
				: action.kind !== "graph.preview.wait") ||
			!actionTargetsGraph ||
			stableJson(action.wait_for) !== stableJson(context.wait_for)
		) {
			return undefined;
		}
		const flowRows = productDb.sqlite
			.prepare(`
				SELECT fr.flow_run_id, fr.status,
				       fr.graph_snapshot_id AS graph_version_id,
				       snapshot.graph_id
				FROM flow_runs fr
				JOIN graph_snapshots snapshot
				  ON snapshot.graph_snapshot_id = fr.graph_snapshot_id
				WHERE fr.flow_run_id = ?
			`)
			.all(graphState.flow_run_id) as Array<{
			flow_run_id: string;
			status: string;
			graph_version_id: string;
			graph_id: string;
		}>;
		const flowRun = flowRows.length === 1 ? flowRows[0] : undefined;
		if (
			!flowRun ||
			(input.boundary === "action_wait" &&
				(flowRun.graph_id !== graphState.graph_id ||
					(graphState.graph_version_id !== null &&
						flowRun.graph_version_id !== graphState.graph_version_id)))
		)
			return undefined;

		const routes = input.routes;
		const nonMatched = routes.filter(
			(route) => route.route_status !== "matched",
		);
		if (nonMatched.length !== 1) return undefined;
		const route = nonMatched[0]!;
		const resolution = revalidateHistoricalModelCallChannel({
			scenario_input: ledger.frozenScenarioInput,
			model_call_id: route.model_call_id,
			operation_id: route.operation_id,
			expected_resolution: parseNormalizedResolution(route.resolution_json),
			db: productDb,
		});
		// Spawned Turns have no direct NodeRun. Follow their authenticated parent
		// ModelCalls until the owning Graph is reached; keep the child's coordinate.
		let ancestor = resolution;
		while (!ancestor.graph && ancestor.spawn) {
			const parentModelCallId = ancestor.spawn.parent_model_call_id;
			const parent = routes.find(
				(candidate) => candidate.model_call_id === parentModelCallId,
			);
			if (!parent) return undefined;
			ancestor = revalidateHistoricalModelCallChannel({
				scenario_input: ledger.frozenScenarioInput,
				model_call_id: parent.model_call_id,
				operation_id: parent.operation_id,
				expected_resolution: assertNormalizedMatchedRouteProjection({
					route: parent,
					runId: ledger.runId,
					scenario: ledger.frozenScenarioInput,
					productDb,
				}),
				db: productDb,
			});
		}
		let graph: { graph_id: string; graph_version_id: string; flow_run_id: string } | undefined = ancestor.graph;
		if (!graph && input.boundary === "action_wait" && context.wait_for.status === "succeeded" &&
			resolution.channel_kind === "captain") {
			// Captain stays graph-free. Its actual delivery identifies the Flow whose
			// terminal notification is preventing this exact action from settling.
			const source = automaticCaptainTurnSource(readAutomaticCaptainTurnProof(productDb, resolution.turn_id), resolution.turn_id);
			if (source?.kind === "flow_terminal" && source.flow_run_id === flowRun.flow_run_id && source.graph_id === flowRun.graph_id && flowRun.status === "succeeded") graph = flowRun;
		}
		if (
			!graph ||
			graph.flow_run_id !== graphState.flow_run_id ||
			resolution.channel_id !== route.channel_id ||
			resolution.channel_kind !== route.channel_kind ||
			resolution.turn_ordinal !== route.turn_ordinal ||
			resolution.call_ordinal !== route.call_ordinal ||
			route.run_id !== ledger.runId ||
			route.scenario_id !== ledger.frozenScenarioInput.scenario.scenario_id ||
			(route.flow_run_id !== null && route.flow_run_id !== graph.flow_run_id) ||
			route.route_status !== "missing" ||
			route.failure_code !== "RESPONSE_MISSING" ||
			route.terminal_status !== "pending" ||
			route.response_entry_id !== null ||
			route.terminal_failure_code !== null ||
			route.terminal_at !== null ||
			route.product_terminal_event_seq !== null ||
			route.product_terminal_event_type !== null ||
			route.terminal_error_json !== null ||
			!nonblank(route.channel_id) ||
			!positiveSafeInteger(route.turn_ordinal) ||
			!positiveSafeInteger(route.call_ordinal) ||
			(input.boundary === "action_wait"
				? !timestampWithinAction(
						route.observed_at,
						context.wall_started_at_ms,
						context.wall_expires_at_ms,
					)
				: !timestampPrecedesDeadline(
						route.observed_at,
						context.wall_expires_at_ms,
					)) ||
			(input.boundary === "action_wait" &&
				(graph.graph_id !== graphState.graph_id ||
					graph.graph_version_id !== flowRun.graph_version_id ||
					(route.graph_id !== null && route.graph_id !== graphState.graph_id) ||
					(route.graph_version_id !== null &&
						route.graph_version_id !== flowRun.graph_version_id))) ||
			routes.some(
				(candidate) =>
					candidate !== route &&
					(candidate.route_status !== "matched" ||
						candidate.terminal_status !== "completed" ||
						!nonblank(candidate.response_entry_id)),
			)
		) {
			return undefined;
		}

		const product = readExactProductCall(
			productDb,
			route.model_call_id,
			route.operation_id,
		);
		const owner = productDb.sqlite
			.prepare(
				`SELECT turn_row.actor_id, turn_row.conversation_id,
				        turn_row.turn_id, turn_row.node_run_id,
				        call.usage_json, call.stop_reason, call.error_json,
				        operation.created_at, operation.started_at,
				        operation.updated_at, operation.terminal_at
				   FROM model_calls call
				   JOIN operations operation ON operation.operation_id=call.model_call_id
				   JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				  WHERE call.model_call_id=?`,
			)
			.get(route.model_call_id) as Record<string, unknown> | undefined;
		if (
			!owner ||
			product.request_ref !== route.request_ref ||
			product.created_event_seq !== route.model_call_created_event_seq ||
			product.operation_status !== "running" ||
			product.outcome !== null ||
			product.response_ref !== null ||
			owner.turn_id !== resolution.turn_id ||
			owner.actor_id !== resolution.actor_id ||
			owner.conversation_id !== resolution.conversation_id ||
			owner.usage_json !== null ||
			owner.stop_reason !== null ||
			owner.error_json !== null ||
			owner.terminal_at !== null
		) {
			return undefined;
		}
		const lifecycle = productDb.sqlite
			.prepare(
				`SELECT event_seq, event_type, occurred_at, payload_json
				   FROM events WHERE operation_id=?
				     AND event_type IN ('operation.starting', 'operation.running', 'operation.terminal')
				   ORDER BY event_seq`,
			)
			.all(route.operation_id) as Array<{
				event_seq: number;
				event_type: string;
				occurred_at: string;
				payload_json: string;
			}>;
		const start = lifecycle[0];
		const running = lifecycle[1];
		if (
			lifecycle.length !== 2 ||
			start?.event_type !== "operation.starting" ||
			running?.event_type !== "operation.running" ||
			start.event_seq !== route.model_call_created_event_seq ||
			product.last_event_seq !== running.event_seq ||
			(input.boundary === "action_wait" &&
				graph.graph_version_id !== flowRun.graph_version_id) ||
			owner.created_at !== start.occurred_at ||
			owner.started_at !== running.occurred_at ||
			owner.updated_at !== running.occurred_at ||
			!timestampPrecedesDeadline(
				start.occurred_at,
				context.wall_expires_at_ms,
			)
		) {
			return undefined;
		}
		const coordinate = Object.freeze({
			channel_id: route.channel_id!,
			turn_ordinal: route.turn_ordinal!,
			call_ordinal: route.call_ordinal!,
		});
		const identityFingerprint = stableJson({
			run_id: ledger.runId,
			scenario_id: ledger.frozenScenarioInput.scenario.scenario_id,
			action_id: context.action_id,
			session_id: context.state.session_id,
			graph_binding_id: graphState.binding_id,
			graph_id: graphState.graph_id,
			graph_version_id: flowRun.graph_version_id,
			flow_run_id: graphState.flow_run_id,
			boundary: input.boundary,
			wall_started_at_ms: context.wall_started_at_ms,
			wall_expires_at_ms: context.wall_expires_at_ms,
			route,
			graph,
			product,
			owner,
			lifecycle,
		});
		return Object.freeze({
			ledger,
			context,
			identity_fingerprint: identityFingerprint,
			model_call_id: route.model_call_id,
			operation_id: route.operation_id,
			request_ref: route.request_ref,
			coordinate,
		});
	} catch {
		return undefined;
	}
}

function timestampWithinAction(
	value: unknown,
	wallStartedAtMs: number,
	wallExpiresAtMs: number,
): boolean {
	if (!nonblank(value)) return false;
	const timestamp = Date.parse(value);
	return (
		Number.isFinite(timestamp) &&
		timestamp >= wallStartedAtMs &&
		timestamp < wallExpiresAtMs
	);
}

function timestampPrecedesDeadline(
	value: unknown,
	wallExpiresAtMs: number,
): boolean {
	if (!nonblank(value)) return false;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && timestamp < wallExpiresAtMs;
}

function coordinateDetails(
	resolution: ModelCallChannelResolution,
	product?: ProductModelCallEvidence,
): Readonly<Record<string, unknown>> {
	return {
		channel_id: resolution.channel_id,
		channel_kind: resolution.channel_kind,
		turn_ordinal: resolution.turn_ordinal,
		call_ordinal: resolution.call_ordinal,
		model_call_id: resolution.model_call_id,
		operation_id: resolution.operation_id,
		...(product
			? {
					request_ref: product.request_ref,
					model_call_created_event_seq: product.created_event_seq,
				}
			: {}),
	};
}

function resolverDetails(error: unknown): Readonly<Record<string, unknown>> {
	if (error instanceof ModelCallChannelResolverError) {
		return {
			cause_code: error.code,
			cause_message: error.message,
			cause_details: error.details,
		};
	}
	if (error instanceof ReplayLedgerError) {
		return {
			cause_code: error.code,
			cause_message: error.message,
			cause_details: error.details,
		};
	}
	return { cause_message: errorMessage(error) };
}

function responseStateCounts(
	rows: readonly Record<string, unknown>[],
): Record<string, number> {
	const counts = Object.fromEntries(
		[
			"available",
			"claimed",
			"completed",
			"failed",
			"cancelled",
			"interrupted",
		].map((state) => [state, 0]),
	) as Record<string, number>;
	for (const row of rows) {
		const state = String(row.state);
		if (Object.hasOwn(counts, state)) counts[state] += 1;
	}
	return counts;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function nonblank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function defaultNow(): string {
	return new Date().toISOString();
}

function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== "object" || Object.isFrozen(value))
		return value;
	for (const key of Reflect.ownKeys(value as object)) {
		deepFreeze((value as Record<PropertyKey, unknown>)[key]);
	}
	return Object.freeze(value);
}
