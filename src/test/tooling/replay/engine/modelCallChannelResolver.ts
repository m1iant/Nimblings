import { graphIdFromRejectedCreateRepair, assertGraphRepairReferences } from "./graphBindingSource";
import { runtimeReferences } from "./runtimeReferenceManifest";
import { triggerCaptainTurnAtCoordinate, triggerCaptainTurnCoordinate, matchesTriggerSourceActionCommand, resolveTriggerSourceNode, consumeTriggerSourceExpansion, triggerSourceResolutionActive, rethrowTriggerSourceFailure } from "./triggerSourceCompat";
import type { ModelAdapterCallContext, ModelRequest } from "../../../../model";
import { teammateDirectTurns, readTeammateDirectOwner, type ScenarioConversationOwner } from "./teammateDirectChannel";
import { readAutomaticCaptainTurnProof, readReportHandbackTurnProof, readReopenReportTurnProof, automaticCaptainTurnSource } from "./runtimeNoticeAuthority";
import type { ScenarioToolCoordinate } from "./scenarioAsyncContracts";
import {
	listActiveFlowRunsSync,
	listNodeRunsSync,
	readFlowRunSync,
	readFlowRunContinuationSourceSync,
	readToolInvocationSync,
	type FlowRunRow,
	type SessionDbHandle,
	stableJson,
} from "../../../../storage";
import {
	type AgentSpawnToolInput,
	validateAgentSpawnToolInput,
} from "../../../../tools/builtins/agentSpawn";
import {
	type AuthenticatedGraphVersionSource,
	GraphVersionSourceAuthorityError,
	readAuthenticatedGraphVersionSource,
} from "./graphVersionSourceAuthority";
import {
	type AgentSpawnLineage,
	type AuthenticatedModelCallCoordinateRow,
	type AuthenticatedTurnCoordinateRow,
	ModelCallCoordinateSourceAuthorityError,
	readAgentSpawnByChildTurn,
	readAgentSpawnByParentToolCall,
	readAuthenticatedModelCallCoordinateCandidates,
	readAuthenticatedTurnCoordinateCandidates,
	type TurnCoordinateAuthorityScope,
} from "./modelCallCoordinateSourceAuthority";
import {
	type GraphAINodeScenarioChannel,
	type LoadedScenarioInput,
	type ScenarioActor,
	type ScenarioChannel,
	type SpawnedAgentScenarioChannel,
} from "./scenarioInput";

export type ModelCallChannelResolverErrorCode =
	| "TRIGGER_SOURCE_CYCLE"
	| "TRIGGER_SOURCE_LIMIT_EXCEEDED"
	| "MISSING_CALL_CONTEXT"
	| "MODEL_CALL_NOT_FOUND"
	| "OPERATION_ID_MISMATCH"
	| "REQUEST_MODEL_MISMATCH"
	| "REQUEST_CONTENT_MISMATCH"
	| "REQUEST_PROVENANCE_MISMATCH"
	| "LINEAGE_MISSING"
	| "CHANNEL_AMBIGUOUS"
	| "CHANNEL_UNDECLARED"
	| "UNDECLARED_STRICT_CHANNEL"
	| "ACTIVE_FLOW_RUN_MISSING"
	| "ACTIVE_FLOW_RUN_AMBIGUOUS"
	| "ACTIVE_FLOW_RUN_MISMATCH"
	| "GRAPH_NODE_MISSING"
	| "GRAPH_NODE_AMBIGUOUS"
	| "GRAPH_LINEAGE_MISMATCH"
	| "GRAPH_BINDING_MISMATCH"
	| "ACTOR_CONVERSATION_TURN_MISMATCH"
	| "PARENT_RESPONSE_COORDINATE_MISMATCH"
	| "SPAWN_TOOL_CALL_MISMATCH"
	| "SELECTED_ACTOR_MISMATCH"
	| "REUSED_ACTOR_MISMATCH"
	| "CHILD_TURN_AUTHORITY_MISMATCH"
	| "TEAMMATE_CAPTURE_MISMATCH"
	| "HISTORICAL_RESOLUTION_MISMATCH";

export class ModelCallChannelResolverError extends Error {
	readonly code: ModelCallChannelResolverErrorCode;
	readonly details: Readonly<Record<string, unknown>>;

	constructor(
		code: ModelCallChannelResolverErrorCode,
		message: string,
		details: Readonly<Record<string, unknown>> = {},
	) {
		super(message);
		this.name = "ModelCallChannelResolverError";
		this.code = code;
		this.details = deepFreeze({ ...details });
	}
}

export type ResolvedGraphModelCallLineage = Readonly<{
	graph_id: string;
	graph_version_id: string;
	flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
	node_attempt: number;
}>;

export type ResolvedSpawnModelCallLineage = Readonly<{
	agent_spawn_id: string;
	child_turn_id: string;
	child_input_item_id: string;
	parent_channel_id: string;
	parent_turn_ordinal: number;
	parent_call_ordinal: number;
	parent_model_call_id: string;
	tool_invocation_id: string;
	spawn_tool_call_id: string;
	child_actor_id: string;
	child_conversation_id: string;
	teammate_id?: string;
	reused_actor?: Readonly<{
		same_actor_as_channel_id: string;
		actor_id: string;
		prior_agent_spawn_id: string;
	}>;
}>;

type ModelCallChannelResolutionBase = Readonly<{
	channel_id: string;
	channel_kind: ScenarioChannel["kind"];
	turn_ordinal: number;
	call_ordinal: number;
	model_call_id: string;
	operation_id: string;
	conversation_id: string;
	turn_id: string;
	graph?: ResolvedGraphModelCallLineage;
	spawn?: ResolvedSpawnModelCallLineage;
}>;

type ResolvedModelCallExecutionOwner =
	| Readonly<{ actor_id: string; actor_discriminator: null }>
	| Readonly<{
			actor_id: null;
			actor_discriminator: "actor_default_ai_node";
	  }>;

export type ModelCallChannelResolution = ModelCallChannelResolutionBase &
	ResolvedModelCallExecutionOwner;

export type ResolveModelCallChannelInput = Readonly<{
	scenario_input: LoadedScenarioInput;
	request: ModelRequest;
	call_context?: ModelAdapterCallContext;
	db: SessionDbHandle;
}>;

export type RevalidateHistoricalModelCallChannelInput = Readonly<{
	scenario_input: LoadedScenarioInput;
	model_call_id: string;
	operation_id: string;
	expected_resolution: ModelCallChannelResolution;
	db: SessionDbHandle;
}>;

export type HistoricalModelCallRevalidationDiagnostics = Readonly<{
	request_content_reads: number;
	request_cache_hits: number;
}>;

export type HistoricalModelCallRevalidator = Readonly<{
	revalidate(
		input: Readonly<{
			model_call_id: string;
			operation_id: string;
			expected_resolution: ModelCallChannelResolution;
		}>,
	): ModelCallChannelResolution;
	diagnostics(): HistoricalModelCallRevalidationDiagnostics;
}>;

type ModelCallRow = {
	model_call_id: string;
	operation_id: string;
	call_ordinal: number;
	operation_status: string;
	outcome: string | null;
	provider_id: string;
	model_id: string;
	response_first_item_id: string | null;
	response_last_item_id: string | null;
	actor_id: string | null;
	actor_discriminator: "actor_default_ai_node" | null;
	conversation_id: string | null;
	turn_id: string | null;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_version_id: string | null;
	graph_node_id: string | null;
	created_event_seq: number;
	last_event_seq: number;
};

type ActorRow = {
	actor_id: string;
	parent_actor_id: string | null;
	actor_kind: "captain" | "ordinary" | "teammate" | "nimbling";
	teammate_id: string | null;
	lifecycle: string;
};

type ConversationRow = {
	conversation_id: string;
	owner_actor_id: string | null;
	owner_discriminator: string | null;
};

type TurnRow = {
	turn_id: string;
	conversation_id: string;
	owner_actor_id: string | null;
	actor_discriminator: "actor_default_ai_node" | null;
	status: string;
	parent_turn_id: string | null;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_version_id: string | null;
	graph_node_id: string | null;
	attempt: number | null;
	started_event_seq: number;
};

type VerifiedCall = Readonly<{
	row: ModelCallRow;
	actor: ActorRow | null;
	conversation: ConversationRow;
	turn: TurnRow;
}>;

type Coordinate = Readonly<{
	channel: ScenarioChannel;
	turn_ordinal: number;
	call_ordinal: number;
	graph?: ResolvedGraphModelCallLineage;
	spawn?: ResolvedSpawnModelCallLineage;
}>;

type ResolutionMode = "actual" | "historical";
type HistoricalRequestCache = {
	coordinates_by_model_call_id: Map<string, Coordinate>;
	request_content_reads: number;
	request_cache_hits: number;
};
type ResolutionTraversalState = {
	model_call_ids: Set<string>;
	channel_ids: Set<string>;
	historical_request_cache?: HistoricalRequestCache;
};

const PROVENANCE_COLUMNS = [
	"actor_id",
	"conversation_id",
	"turn_id",
	"flow_run_id",
	"node_run_id",
	"graph_version_id",
	"graph_node_id",
] as const;

export function resolveModelCallChannel(
	input: ResolveModelCallChannelInput,
): ModelCallChannelResolution {
	const context = requireCallContext(input.call_context);
	const verified = verifyExactModelCall(input.db, context, input.request);
	const coordinate = coordinateForVerifiedCall(
		input.db,
		input.scenario_input,
		verified,
		newTraversalState(),
		"actual",
	);
	return resolutionForCoordinate(verified, coordinate);
}

export function resolveScenarioToolInvocation(db: SessionDbHandle, scenario: LoadedScenarioInput, source: ScenarioToolCoordinate) {
	return resolveTriggerSourceNode(db, scenario, `tool-coordinate:${stableJson(source)}`, () => readScenarioToolInvocation(db, scenario, source));
}
function readScenarioToolInvocation(db: SessionDbHandle, scenario: LoadedScenarioInput, source: ScenarioToolCoordinate) {
	const channel = scenario.scenario.channels.find(value => value.channel_id === source.channel_id);
	if (!channel) fail("CHANNEL_UNDECLARED", "Tool coordinate names an undeclared channel.");
	const turn = turnAtCoordinate(db, scenario, channel, source.turn_ordinal, newTraversalState());
	const call = modelCallAtOrdinal(db, turn.turn_id, source.call_ordinal);
	const verified = verifyPersistedModelCall(db, call, newTraversalState());
	const coordinate = coordinateForVerifiedCall(db, scenario, verified, newTraversalState(), "historical");
	if (coordinate.channel.channel_id !== source.channel_id || coordinate.turn_ordinal !== source.turn_ordinal || coordinate.call_ordinal !== source.call_ordinal) fail("PARENT_RESPONSE_COORDINATE_MISMATCH", "Tool source does not match its persisted model coordinate.");
	const rows = db.sqlite.prepare(`SELECT tool.tool_invocation_id FROM tool_invocations tool
		JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
		WHERE tool.source_model_call_id=? AND item.item_kind='tool_call' AND json_extract(item.json_body,'$.model_tool_call_id')=?`)
		.all(call.model_call_id, source.tool_call_id) as { tool_invocation_id: string }[];
	if (rows.length !== 1) fail("LINEAGE_MISSING", "Coordinate has no unique native ToolInvocation yet.");
	const invocation = readToolInvocationSync(db, rows[0]!.tool_invocation_id);
	if (!invocation) fail("LINEAGE_MISSING", "Native ToolInvocation does not exist.");
	return invocation;
}

/** Reverse only real ToolInvocation/response ownership, never future policy coordinates. */
export function resolveNativeToolCoordinate(db: SessionDbHandle, scenario: LoadedScenarioInput, toolId: string, receiverTurnId: string): ScenarioToolCoordinate {
	return resolveTriggerSourceNode(db, scenario, `native-tool:${toolId}:${receiverTurnId}`, () => {
		const rows = db.sqlite.prepare(`SELECT tool.source_model_call_id, json_extract(item.json_body,'$.model_tool_call_id') AS model_tool_call_id
			FROM tool_invocations tool
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns origin ON origin.turn_id=call.turn_id
			JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
			 AND item.producer_turn_id=origin.turn_id AND item.conversation_id=origin.conversation_id AND item.item_kind='tool_call'
			JOIN conversation_items first ON first.item_id=call.response_first_item_id
			JOIN conversation_items last ON last.item_id=call.response_last_item_id
			JOIN events started ON started.operation_id=tool.tool_invocation_id AND started.event_type='operation.starting'
			JOIN events receiver ON receiver.subject_kind='turn' AND receiver.subject_id=? AND receiver.event_type='turn.running'
			 AND receiver.event_seq=(SELECT MIN(first_run.event_seq) FROM events first_run WHERE first_run.subject_kind='turn' AND first_run.subject_id=receiver.subject_id AND first_run.event_type='turn.running')
			WHERE tool.tool_invocation_id=? AND item.item_ordinal BETWEEN first.item_ordinal AND last.item_ordinal
			 AND started.event_seq<receiver.event_seq`).all(receiverTurnId, toolId) as { source_model_call_id: string; model_tool_call_id: string }[];
		if (rows.length !== 1 || typeof rows[0]!.model_tool_call_id !== "string") fail("PARENT_RESPONSE_COORDINATE_MISMATCH", "Notification source must be one earlier native ToolInvocation owned by its exact ModelCall response.");
		const row = readModelCallRow(db, rows[0]!.source_model_call_id);
		if (!row) fail("MODEL_CALL_NOT_FOUND", "Notification source ModelCall is missing.");
		const traversal = newTraversalState();
		const verified = verifyPersistedModelCall(db, row, traversal);
		const coordinate = coordinateForVerifiedCall(db, scenario, verified, traversal, "historical");
		return { channel_id: coordinate.channel.channel_id, turn_ordinal: coordinate.turn_ordinal, call_ordinal: coordinate.call_ordinal, tool_call_id: rows[0]!.model_tool_call_id };
	});
}

export function resolveScenarioChannelOwner(db: SessionDbHandle, scenario: LoadedScenarioInput, channelId: string): ScenarioConversationOwner {
	const channel = scenario.scenario.channels.find(value => value.channel_id === channelId);
	if (channel?.kind === "teammate_direct") return readTeammateDirectOwner(db, scenario, channel);
    if (channel?.kind === "spawned_agent") {
        const spawn = resolveDeclaredSpawn(db, scenario, channel, newTraversalState());
        const child = db.sqlite.prepare("SELECT actor_id,conversation_id FROM turns WHERE turn_id=?").get(spawn.child_turn_id) as ScenarioConversationOwner;
        return child;
    }
	if (channel?.kind !== "captain") fail("CHANNEL_UNDECLARED", "Conversation controls require a graph-free channel.");
	const owner = db.sqlite.prepare(`SELECT actor.actor_id, conversation.conversation_id FROM actors actor
		JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id WHERE actor.actor_kind='captain'`).get() as ScenarioConversationOwner | undefined;
	if (!owner) fail("LINEAGE_MISSING", "Captain Conversation does not exist yet.");
	return owner;
}

export function resolveScenarioChannelTurn(db: SessionDbHandle, scenario: LoadedScenarioInput, channelId: string, turnOrdinal: number): { turn_id: string; conversation_id: string; status: string } {
	const channel = scenario.scenario.channels.find(value => value.channel_id === channelId);
	if (!channel) fail("CHANNEL_UNDECLARED", "Turn coordinate names an undeclared channel.");
	const turn = turnAtCoordinate(db, scenario, channel, turnOrdinal, newTraversalState());
	return db.sqlite.prepare("SELECT turn_id, conversation_id, status FROM turns WHERE turn_id=?").get(turn.turn_id) as { turn_id: string; conversation_id: string; status: string };
}

export function revalidateHistoricalModelCallChannel(
	input: RevalidateHistoricalModelCallChannelInput,
): ModelCallChannelResolution {
	return revalidateHistoricalModelCallChannelWithCache(
		input,
		newHistoricalRequestCache(),
	);
}

export function withHistoricalModelCallRevalidator<T>(
	input: Readonly<{
		scenario_input: LoadedScenarioInput;
		db: SessionDbHandle;
	}>,
	run: (revalidator: HistoricalModelCallRevalidator) => T,
): T {
	if (
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		!hasExactOwnKeys(input, ["db", "scenario_input"]) ||
		typeof run !== "function"
	) {
		fail(
			"HISTORICAL_RESOLUTION_MISMATCH",
			"Historical revalidation scope accepts only one exact product database, Scenario input, and synchronous callback.",
		);
	}
	const cache = newHistoricalRequestCache();
	let active = true;
	const revalidator: HistoricalModelCallRevalidator = Object.freeze({
		revalidate(routeInput) {
			if (!active) {
				fail(
					"HISTORICAL_RESOLUTION_MISMATCH",
					"Historical revalidation cannot escape its synchronous scope.",
				);
			}
			if (
				!routeInput ||
				typeof routeInput !== "object" ||
				Array.isArray(routeInput) ||
				!hasExactOwnKeys(routeInput, [
					"expected_resolution",
					"model_call_id",
					"operation_id",
				])
			) {
				fail(
					"HISTORICAL_RESOLUTION_MISMATCH",
					"Scoped historical revalidation accepts only an exact persisted call pair and full prior resolution evidence.",
				);
			}
			return revalidateHistoricalModelCallChannelWithCache(
				{
					scenario_input: input.scenario_input,
					model_call_id: routeInput.model_call_id,
					operation_id: routeInput.operation_id,
					expected_resolution: routeInput.expected_resolution,
					db: input.db,
				},
				cache,
			);
		},
		diagnostics() {
			if (!active) {
				fail(
					"HISTORICAL_RESOLUTION_MISMATCH",
					"Historical revalidation diagnostics cannot escape their synchronous scope.",
				);
			}
			return deepFreeze({
				request_content_reads: cache.request_content_reads,
				request_cache_hits: cache.request_cache_hits,
			});
		},
	});
	try {
		const result = run(revalidator);
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function") &&
			"then" in result &&
			typeof result.then === "function"
		) {
			fail(
				"HISTORICAL_RESOLUTION_MISMATCH",
				"Historical revalidation scope cannot cross an asynchronous boundary.",
			);
		}
		return result;
	} finally {
		active = false;
		cache.coordinates_by_model_call_id.clear();
	}
}

function revalidateHistoricalModelCallChannelWithCache(
	input: RevalidateHistoricalModelCallChannelInput,
	cache: HistoricalRequestCache,
): ModelCallChannelResolution {
	const expectedKeys = [
		"db",
		"expected_resolution",
		"model_call_id",
		"operation_id",
		"scenario_input",
	];
	if (
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		!hasExactOwnKeys(input, expectedKeys) ||
		typeof input.model_call_id !== "string" ||
		input.model_call_id.length === 0 ||
		typeof input.operation_id !== "string" ||
		input.operation_id.length === 0 ||
		!isExactResolutionShape(input.expected_resolution)
	) {
		fail(
			"HISTORICAL_RESOLUTION_MISMATCH",
			"Historical revalidation accepts only an exact persisted call pair and full prior resolution evidence.",
		);
	}
	const row = readModelCallRow(input.db, input.model_call_id);
	if (row && row.operation_id !== input.operation_id) {
		fail(
			"OPERATION_ID_MISMATCH",
			"The historical ModelCall does not equal the exact supplied operation pair.",
			{ expected: input.operation_id, actual: row.operation_id },
		);
	}
	if (!row) {
		fail(
			"MODEL_CALL_NOT_FOUND",
			"The historical durable ModelCall does not exist.",
			{ model_call_id: input.model_call_id },
		);
	}
	const traversal = newTraversalState(cache);
	const verified = verifyPersistedModelCall(input.db, row, traversal);
	const coordinate = coordinateForVerifiedCall(
		input.db,
		input.scenario_input,
		verified,
		traversal,
		"historical",
	);
	const reconstructed = resolutionForCoordinate(verified, coordinate);
	let exactEvidence = false;
	try {
		exactEvidence = exactClosedValue(input.expected_resolution, reconstructed);
	} catch {
		exactEvidence = false;
	}
	if (!exactEvidence) {
		fail(
			"HISTORICAL_RESOLUTION_MISMATCH",
			"Reconstructed historical route evidence does not equal the full expected prior resolution.",
			{
				model_call_id: input.model_call_id,
				operation_id: input.operation_id,
			},
		);
	}
	return reconstructed;
}

function resolutionForCoordinate(
	verified: VerifiedCall,
	coordinate: Coordinate,
): ModelCallChannelResolution {
	const owner: ResolvedModelCallExecutionOwner = verified.actor
		? { actor_id: verified.actor.actor_id, actor_discriminator: null }
		: {
				actor_id: null,
				actor_discriminator: "actor_default_ai_node",
			};
	return deepFreeze({
		channel_id: coordinate.channel.channel_id,
		channel_kind: coordinate.channel.kind,
		turn_ordinal: coordinate.turn_ordinal,
		call_ordinal: coordinate.call_ordinal,
		model_call_id: verified.row.model_call_id,
		operation_id: verified.row.operation_id,
		...owner,
		conversation_id: verified.conversation.conversation_id,
		turn_id: verified.turn.turn_id,
		...(coordinate.graph ? { graph: coordinate.graph } : {}),
		...(coordinate.spawn ? { spawn: coordinate.spawn } : {}),
	});
}

function requireCallContext(
	context: ModelAdapterCallContext | undefined,
): ModelAdapterCallContext {
	if (
		!context ||
		typeof context !== "object" ||
		Array.isArray(context) ||
		Object.keys(context).sort().join("\0") !==
			["model_call_id", "operation_id"].sort().join("\0") ||
		typeof context.model_call_id !== "string" ||
		!context.model_call_id ||
		typeof context.operation_id !== "string" ||
		!context.operation_id
	) {
		fail(
			"MISSING_CALL_CONTEXT",
			"The resolver requires the exact durable adapter call context.",
		);
	}
	return context;
}

function verifyExactModelCall(
	db: SessionDbHandle,
	context: ModelAdapterCallContext,
	request: ModelRequest,
): VerifiedCall {
	const row = readModelCallRow(db, context.model_call_id);
	if (!row) {
		fail(
			"MODEL_CALL_NOT_FOUND",
			"The exact durable ModelCall does not exist.",
			{
				model_call_id: context.model_call_id,
			},
		);
	}
	if (row.operation_id !== context.operation_id) {
		fail(
			"OPERATION_ID_MISMATCH",
			"The ModelCall operation does not equal the adapter context operation.",
			{ expected: context.operation_id, actual: row.operation_id },
		);
	}
	if (
		row.provider_id !== request.model.provider_id ||
		row.model_id !== request.model.model_id
	) {
		fail(
			"REQUEST_MODEL_MISMATCH",
			"The exact ModelCall provider/model does not equal the actual request.",
		);
	}

	if (request.provenance.session_id !== db.session.session_id) {
		fail(
			"REQUEST_PROVENANCE_MISMATCH",
			"The request Session provenance does not equal the supplied product database.",
		);
	}
	for (const key of PROVENANCE_COLUMNS) {
		const expected = request.provenance[key] ?? null;
		if (row[key] !== expected) {
			fail(
				"REQUEST_PROVENANCE_MISMATCH",
				`Persisted ${key} provenance differs from the actual request, including absence.`,
				{ field: key, expected, actual: row[key] },
			);
		}
	}

	verifyFreshModelOperationTimeline(db, row);

	return verifyOwnershipRows(db, row);
}

function verifyPersistedModelCall(
	db: SessionDbHandle,
	row: ModelCallRow,
	ignoredTraversal: ResolutionTraversalState,
): VerifiedCall {
	verifyFreshModelOperationTimeline(db, row);
	return verifyOwnershipRows(db, row);
}

function verifyFreshModelOperationTimeline(
	db: SessionDbHandle,
	row: ModelCallRow,
): void {
	const events = db.sqlite
		.prepare(
			`SELECT event_seq, event_type, payload_json
			   FROM events
			  WHERE operation_id = ?
			    AND event_type IN ('operation.starting', 'operation.running', 'operation.terminal')
			  ORDER BY event_seq`,
		)
		.all(row.operation_id) as Array<{
			event_seq: number;
			event_type: string;
			payload_json: string;
		}>;
	const expectedTypes =
		row.operation_status === "starting"
			? ["operation.starting"]
			: row.operation_status === "running"
				? ["operation.starting", "operation.running"]
				: ["operation.starting", "operation.running", "operation.terminal"];
	if (
		events.length !== expectedTypes.length ||
		events.some((event, index) => event.event_type !== expectedTypes[index]) ||
		events[0]?.event_seq !== row.created_event_seq ||
		events.at(-1)?.event_seq !== row.last_event_seq
	) {
		fail(
			"REQUEST_PROVENANCE_MISMATCH",
			"The ModelCall does not own one exact Fresh Operation lifecycle.",
		);
	}
	const terminal = events.at(-1);
	if (row.operation_status === "finished" || row.operation_status === "crashed") {
		const payload = parseRecord(terminal?.payload_json ?? null);
		if (
			payload?.operation_status !== row.operation_status ||
			payload.outcome !== row.outcome ||
			(row.outcome === "success") !==
				(row.response_first_item_id !== null && row.response_last_item_id !== null)
		) {
			fail(
				"REQUEST_PROVENANCE_MISMATCH",
				"The terminal ModelCall row, response Item range, and Operation Event disagree.",
			);
		}
	} else if (
		row.outcome !== null ||
		row.response_first_item_id !== null ||
		row.response_last_item_id !== null
	) {
		fail(
			"REQUEST_PROVENANCE_MISMATCH",
			"A nonterminal ModelCall cannot own terminal outcome or response Items.",
		);
	}
}

function readModelCallRow(
	db: SessionDbHandle,
	modelCallId: string,
): ModelCallRow | undefined {
	return db.sqlite
		.prepare(
			`SELECT call.model_call_id, call.model_call_id AS operation_id,
			        call.call_ordinal, call.provider_id, call.model_id,
			        call.response_first_item_id, call.response_last_item_id,
			        operation.operation_status, operation.outcome,
			        turn_row.actor_id,
			        turn_row.actor_discriminator,
			        turn_row.conversation_id, turn_row.turn_id,
			        node.flow_run_id, turn_row.node_run_id,
			        flow.graph_snapshot_id AS graph_version_id,
			        node.graph_node_id,
			        (SELECT MIN(event.event_seq) FROM events event
			          WHERE event.operation_id = call.model_call_id AND event.event_type IN ('operation.starting', 'operation.running', 'operation.terminal')) AS created_event_seq,
			        (SELECT MAX(event.event_seq) FROM events event
			          WHERE event.operation_id = call.model_call_id AND event.event_type IN ('operation.starting', 'operation.running', 'operation.terminal')) AS last_event_seq
			   FROM model_calls call
			   JOIN operations operation ON operation.operation_id = call.model_call_id
			   JOIN turns turn_row ON turn_row.turn_id = call.turn_id
			   JOIN conversations conversation
			     ON conversation.conversation_id = turn_row.conversation_id
			   LEFT JOIN node_runs node ON node.node_run_id = turn_row.node_run_id
			   LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
			  WHERE call.model_call_id = ?`,
		)
		.get(modelCallId) as ModelCallRow | undefined;
}

function verifyOwnershipRows(
	db: SessionDbHandle,
	row: ModelCallRow,
): VerifiedCall {
	if (!row.conversation_id || !row.turn_id) {
		fail(
			"LINEAGE_MISSING",
			"Routing requires exact Conversation and Turn provenance.",
		);
	}
	const actor = row.actor_id
		? (db.sqlite
				.prepare("SELECT * FROM actors WHERE actor_id = ?")
				.get(row.actor_id) as ActorRow | undefined)
		: undefined;
	const conversation = db.sqlite
		.prepare(
			"SELECT conversation_id, owner_actor_id, owner_discriminator FROM conversations WHERE conversation_id = ?",
		)
		.get(row.conversation_id) as ConversationRow | undefined;
	const turn = db.sqlite
		.prepare(
			`SELECT turn_row.turn_id, turn_row.conversation_id,
			        turn_row.actor_id AS owner_actor_id,
			        turn_row.actor_discriminator, turn_row.status,
			        turn_row.parent_turn_id, node.flow_run_id,
			        turn_row.node_run_id,
			        flow.graph_snapshot_id AS graph_version_id,
			        node.graph_node_id, node.attempt,
			        turn_row.ready_event_seq AS started_event_seq
			   FROM turns turn_row
			   LEFT JOIN node_runs node ON node.node_run_id = turn_row.node_run_id
			   LEFT JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
			  WHERE turn_row.turn_id = ?`,
		)
		.get(row.turn_id) as TurnRow | undefined;
	if (!conversation || !turn) {
		fail("LINEAGE_MISSING", "An exact ModelCall ownership row is missing.");
	}
	const directGraphTurn = Boolean(
		turn.flow_run_id &&
			turn.node_run_id &&
			turn.graph_version_id &&
			turn.graph_node_id,
	);
	const realActorOwner =
		actor !== undefined &&
		actor.lifecycle === "active" &&
		row.actor_discriminator === null &&
		turn.actor_discriminator === null &&
		turn.owner_actor_id === actor.actor_id &&
		conversation.owner_actor_id === actor.actor_id &&
		conversation.owner_discriminator === null;
	const defaultAINodeOwner =
		actor === undefined &&
		row.actor_id === null &&
		row.actor_discriminator === "actor_default_ai_node" &&
		turn.owner_actor_id === null &&
		turn.actor_discriminator === "actor_default_ai_node" &&
		conversation.owner_actor_id === null &&
		conversation.owner_discriminator === "actor_default_ai_node" &&
		directGraphTurn;
	if (
		turn.conversation_id !== conversation.conversation_id ||
		(!realActorOwner && !defaultAINodeOwner)
	) {
		fail(
			"ACTOR_CONVERSATION_TURN_MISMATCH",
			"Actor, primary Conversation, and Turn ownership do not agree.",
		);
	}
	return { row, actor: actor ?? null, conversation, turn };
}

function newHistoricalRequestCache(): HistoricalRequestCache {
	return {
		coordinates_by_model_call_id: new Map(),
		request_content_reads: 0,
		request_cache_hits: 0,
	};
}

function newTraversalState(
	historicalRequestCache?: HistoricalRequestCache,
): ResolutionTraversalState {
	return {
		model_call_ids: new Set(),
		channel_ids: new Set(),
		...(historicalRequestCache
			? { historical_request_cache: historicalRequestCache }
			: {}),
	};
}

function hasNormalizedAgentSpawn(
	db: SessionDbHandle,
	childTurnId: string,
): boolean {
	return Boolean(
		db.sqlite
			.prepare("SELECT 1 FROM agent_spawns WHERE child_turn_id = ? LIMIT 1")
			.get(childTurnId),
	);
}

function coordinateForVerifiedCall(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	verified: VerifiedCall,
	traversal: ResolutionTraversalState,
	mode: ResolutionMode,
): Coordinate {
	return resolveTriggerSourceNode(db, scenario, `model-call:${mode}:${verified.row.model_call_id}`, () => readCoordinateForVerifiedCall(db, scenario, verified, traversal, mode));
}
function readCoordinateForVerifiedCall(db: SessionDbHandle, scenario: LoadedScenarioInput, verified: VerifiedCall, traversal: ResolutionTraversalState, mode: ResolutionMode): Coordinate {
	if (traversal.model_call_ids.has(verified.row.model_call_id)) {
		fail("CHANNEL_AMBIGUOUS", "A cyclic parent ModelCall route was detected.");
	}
	const historicalCache =
		mode === "historical" ? traversal.historical_request_cache : undefined;
	const cached = historicalCache?.coordinates_by_model_call_id.get(
		verified.row.model_call_id,
	);
	if (cached) return cached;
	traversal.model_call_ids.add(verified.row.model_call_id);
	try {
		const coordinate = !hasNormalizedAgentSpawn(db, verified.turn.turn_id) && verified.actor?.actor_kind === "nimbling" && readReportHandbackTurnProof(db, verified.turn.turn_id)
            ? handbackSpawnedCoordinate(db, scenario, verified)
            : hasNormalizedAgentSpawn(db, verified.turn.turn_id)
			? spawnedCoordinate(db, scenario, verified, traversal, mode)
			: hasGraphIdentity(verified.row, verified.turn)
				? graphCoordinate(db, scenario, verified, mode)
				: verified.actor?.actor_kind === "teammate"
					? directTeammateCoordinate(db, scenario, verified)
					: captainCoordinate(db, scenario, verified);
		const resolved = {
			...coordinate,
			call_ordinal: callOrdinal(db, verified.row),
		};
		historicalCache?.coordinates_by_model_call_id.set(
			verified.row.model_call_id,
			resolved,
		);
		return resolved;
	} finally {
		traversal.model_call_ids.delete(verified.row.model_call_id);
	}
}

function handbackSpawnedCoordinate(db: SessionDbHandle, scenario: LoadedScenarioInput, verified: VerifiedCall): Omit<Coordinate, "call_ordinal"> {
    if (hasAnyGraphValue(verified.turn) || hasAnyGraphValue(verified.row)) fail("GRAPH_LINEAGE_MISMATCH", "Handback requires a graph-free receiver.");
    const channels = scenario.scenario.channels.filter(channel => {
        if (channel.kind !== "spawned_agent") return false;
        try { const owner = resolveScenarioChannelOwner(db, scenario, channel.channel_id); return owner.actor_id === verified.actor?.actor_id && owner.conversation_id === verified.conversation.conversation_id; } catch (error) { rethrowTriggerSourceFailure(error); return false; }
    });
    const channel = uniqueChannel(scenario, channels);
    const ordinal = triggerCaptainTurnCoordinate(db, scenario, verified.turn.turn_id, binding => resolveScenarioGraphBinding(db, scenario, binding), channel.channel_id);
    if (ordinal === undefined || ordinal === 1) fail("PARENT_RESPONSE_COORDINATE_MISMATCH", "Nimbling handback needs an explicit appended source coordinate.");
    return { channel, turn_ordinal: ordinal };
}

function captainCoordinate(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	verified: VerifiedCall,
): Omit<Coordinate, "call_ordinal"> {
	const actor = requireRealActor(
		verified,
		"A Captain channel requires a real Captain Actor.",
	);
	if (
		actor.actor_kind !== "captain" ||
		actor.parent_actor_id !== null ||
		actor.teammate_id !== null ||
		hasAnyGraphValue(verified.row) ||
		hasAnyGraphValue(verified.turn) ||
		verified.turn.parent_turn_id !== null
	) {
		fail(
			"ACTOR_CONVERSATION_TURN_MISMATCH",
			"A Captain channel requires one graph-free, spawn-free Captain ownership chain.",
		);
	}
	const candidates = scenario.scenario.channels.filter(
		(channel) => channel.kind === "captain",
	);
	const channel = uniqueChannel(scenario, candidates);
	const turns = authenticatedTurnCandidates(
		db,
		{
			kind: "captain",
			conversation_id: verified.conversation.conversation_id,
			owner_actor_id: actor.actor_id,
		},
		"ACTOR_CONVERSATION_TURN_MISMATCH",
	);
	const turnOrdinal = triggerCaptainTurnCoordinate(db, scenario, verified.turn.turn_id, binding => resolveScenarioGraphBinding(db, scenario, binding))
		?? ordinalOf(turns.map(turn => turn.turn_id), verified.turn.turn_id, "ACTOR_CONVERSATION_TURN_MISMATCH");
	const hasUserMessage = scenario.conversation.some(entry => entry.kind === "message" && entry.message_mode !== "guide" && entry.channel_id === "captain" && entry.turn_ordinal === turnOrdinal);
	const reportSource = automaticCaptainTurnSource(readReopenReportTurnProof(db, verified.turn.turn_id), verified.turn.turn_id);
	const hasReportAction = reportSource?.kind === "reopen_report" && scenario.actions.some(action => action.kind === "reopen_report.send_to_captain" && matchesTriggerSourceActionCommand(scenario, action.action_id, reportSource.client_command_id));
	const isNoticeTurn = Boolean(readAutomaticCaptainTurnProof(db, verified.turn.turn_id));
	if ((hasUserMessage || hasReportAction) === isNoticeTurn) fail("ACTOR_CONVERSATION_TURN_MISMATCH", "Captain Turn must match its user action or a real automatic notification input, exclusively.");
	return {
		channel,
		turn_ordinal: turnOrdinal,
	};
}

function directTeammateCoordinate(db: SessionDbHandle, scenario: LoadedScenarioInput, verified: VerifiedCall): Omit<Coordinate, "call_ordinal"> {
	const actor = requireRealActor(verified, "Direct chat requires a real Teammate Actor.");
	const channel = uniqueChannel(scenario, scenario.scenario.channels.filter(candidate => candidate.kind === "teammate_direct" && candidate.expected_teammate_id === actor.teammate_id));
	if (channel.kind !== "teammate_direct" || hasAnyGraphValue(verified.turn) || hasAnyGraphValue(verified.row)) fail("ACTOR_CONVERSATION_TURN_MISMATCH", "Direct Teammate chat must be graph-free and spawn-free.");
	verifyScenarioActor(scenario, channel, actor);
	const owner = readTeammateDirectOwner(db, scenario, channel);
	if (owner.actor_id !== actor.actor_id || owner.conversation_id !== verified.conversation.conversation_id) fail("TEAMMATE_CAPTURE_MISMATCH", "Direct chat does not belong to the created Teammate.");
	return { channel, turn_ordinal: triggerCaptainTurnCoordinate(db, scenario, verified.turn.turn_id, binding => resolveScenarioGraphBinding(db, scenario, binding), channel.channel_id) ?? ordinalOf(teammateDirectTurns(db, owner).map(turn => turn.turn_id), verified.turn.turn_id, "ACTOR_CONVERSATION_TURN_MISMATCH") };
}

function graphCoordinate(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	verified: VerifiedCall,
	mode: ResolutionMode,
): Omit<Coordinate, "call_ordinal"> {
	const graph = verifyGraphLineage(
		db,
		verified.row,
		verified.turn,
		verified.actor,
		mode,
	);
	const candidates = scenario.scenario.channels.filter(
		(channel): channel is GraphAINodeScenarioChannel =>
			channel.kind === "graph_ai_node" &&
			resolveScenarioGraphBinding(db, scenario, channel.graph_binding_id) ===
				graph.graph_id &&
			channel.graph_node_id === graph.graph_node_id,
	);
	const channel = uniqueChannel(scenario, candidates);
	verifyScenarioExecutionOwner(db, scenario, channel, verified);
	const turns = graphTurns(db, graph.graph_id, graph.graph_node_id);
	return {
		channel,
		turn_ordinal: ordinalOf(
			turns.map((turn) => turn.turn_id),
			verified.turn.turn_id,
			"GRAPH_LINEAGE_MISMATCH",
		),
		graph,
	};
}

export function resolveScenarioGraphBinding(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	bindingId: string,
): string {
	const declarations = scenario.scenario.graph_bindings.filter(
		(binding) => binding.binding_id === bindingId,
	);
	if (declarations.length !== 1) {
		fail(
			"GRAPH_BINDING_MISMATCH",
			"The Scenario Graph binding is missing or ambiguous.",
		);
	}
	const source = declarations[0]!.source;
	if (source.kind === "captain_graph_create_rejected_then_update") {
		try {
			assertGraphRepairReferences(scenario, runtimeReferences(scenario).bindings);
			const rejected = source.rejected_create;
			const create = resolveScenarioToolInvocation(db, scenario, { channel_id: "captain", turn_ordinal: rejected.turn_ordinal, call_ordinal: rejected.call_ordinal, tool_call_id: rejected.tool_call_id });
			const update = resolveScenarioToolInvocation(db, scenario, { channel_id: "captain", turn_ordinal: source.turn_ordinal, call_ordinal: source.call_ordinal, tool_call_id: source.tool_call_id });
			return graphIdFromRejectedCreateRepair(create, update);
		} catch (error) {
			rethrowTriggerSourceFailure(error);
			fail("GRAPH_BINDING_MISMATCH", error instanceof Error ? error.message : "Invalid native Graph repair source.");
		}
	}

	const captainChannel = scenario.scenario.channels.find(
		(channel) => channel.channel_id === source.captain_channel_id,
	);
	if (!captainChannel || captainChannel.kind !== "captain") {
		fail(
			"GRAPH_BINDING_MISMATCH",
			"The Scenario Graph binding lacks its exact Captain channel.",
		);
	}
	const captainTurn = turnAtCoordinate(
		db,
		scenario,
		captainChannel,
		source.turn_ordinal,
		newTraversalState(),
	);
	const captainCall = modelCallAtOrdinal(
		db,
		captainTurn.turn_id,
		source.call_ordinal,
	);
	const verified = verifyPersistedModelCall(db, captainCall, newTraversalState());
	const reconstructed = coordinateForVerifiedCall(
		db,
		scenario,
		verified,
		newTraversalState(),
		"historical",
	);
	if (
		reconstructed.channel.channel_id !== source.captain_channel_id ||
		reconstructed.turn_ordinal !== source.turn_ordinal ||
		reconstructed.call_ordinal !== source.call_ordinal
	) {
		fail(
			"GRAPH_BINDING_MISMATCH",
			"The Scenario Graph binding does not equal its durable Captain coordinate.",
		);
	}
	const invocationIds = db.sqlite
		.prepare(
			`SELECT tool.tool_invocation_id
			   FROM tool_invocations tool
			   JOIN conversation_items source_item
			     ON source_item.item_id = tool.source_tool_call_item_id
			  WHERE tool.source_model_call_id = ?
			    AND source_item.item_kind = 'tool_call'
			    AND json_extract(source_item.json_body, '$.model_tool_call_id') = ?
			  ORDER BY source_item.item_ordinal, tool.tool_invocation_id`,
		)
		.all(captainCall.model_call_id, source.tool_call_id) as Array<{
			tool_invocation_id: string;
		}>;
	const invocation =
		invocationIds.length === 1
			? readToolInvocationSync(db, invocationIds[0]!.tool_invocation_id)
			: null;
	const result = objectRecord(invocation?.result_json);
	const structured = objectRecord(result?.structured);
	const graphId = structured?.graph_id;
	if (
		!invocation ||
		invocation.tool_id !== "tool:graph.create" ||
		invocation.operation_status !== "finished" ||
		invocation.outcome !== "success" ||
		result?.ok !== true ||
		typeof graphId !== "string"
	) {
		fail(
			"GRAPH_BINDING_MISMATCH",
			"The Scenario Graph binding requires one successful durable Captain graph.create ToolResult owned by this Session.",
		);
	}
	// A Captain graph.create result establishes the prospective Graph identity while
	// its GraphPreview is still in memory. The graphs row is intentionally created
	// only when that Preview is confirmed, so pre-confirm Scenario actions must bind
	// to the exact durable ToolResult rather than require a future Snapshot owner.
	return graphId;
}

function normalizedSpawn(
	db: SessionDbHandle,
	read: () => AgentSpawnLineage,
): AgentSpawnLineage {
	try {
		return read();
	} catch (error) {
		if (error instanceof ModelCallCoordinateSourceAuthorityError) {
			fail(
				error.reason === "ambiguous"
					? "CHANNEL_AMBIGUOUS"
					: error.reason === "missing"
						? "LINEAGE_MISSING"
						: "CHILD_TURN_AUTHORITY_MISMATCH",
				error.message,
			);
		}
		throw error;
	}
}

function normalizedSpawnInput(
	spawn: AgentSpawnLineage,
): AgentSpawnToolInput {
	let input: AgentSpawnToolInput;
	try {
		input = validateAgentSpawnToolInput(spawn.spawn_arguments_json as never);
	} catch {
		fail(
			"SPAWN_TOOL_CALL_MISMATCH",
			"The normalized Agent-spawn Tool-call input is invalid.",
		);
	}
	if (spawn.child_input_json.text !== input.prompt) {
		fail(
			"CHILD_TURN_AUTHORITY_MISMATCH",
			"The normalized child Turn input does not equal its spawn prompt.",
		);
	}
	// The target decides the child: a new spawn is a Nimbling, a Teammate target
	// that Teammate, an Agent target that exact Actor with its own kind.
	const target = input.target ?? { kind: "new" as const };
	const targetMatches =
		target.kind === "new"
			? spawn.child_actor_kind === "nimbling"
			: target.kind === "agent"
				? target.actor_id === spawn.child_actor_id
				: target.teammate_id === spawn.child_teammate_id &&
					spawn.child_actor_kind === "teammate";
	if (!targetMatches) {
		fail(
			"SELECTED_ACTOR_MISMATCH",
			"The normalized spawn Tool input does not select its child Actor.",
		);
	}
	return input;
}

function assertSpawnCallLineage(
	spawn: AgentSpawnLineage,
	child: VerifiedCall,
	parent: VerifiedCall,
): void {
	const childActor = requireRealActor(
		child,
		"An AgentSpawn child Turn requires a real Actor.",
	);
	const parentActor = requireRealActor(
		parent,
		"A default AINode cannot own an AgentSpawn.",
	);
	if (
		spawn.child_turn_id !== child.turn.turn_id ||
		spawn.child_actor_id !== childActor.actor_id ||
		spawn.child_actor_kind !== childActor.actor_kind ||
		spawn.child_teammate_id !== childActor.teammate_id ||
		spawn.child_conversation_id !== child.conversation.conversation_id ||
		spawn.parent_model_call_id !== parent.row.model_call_id ||
		spawn.parent_turn_id !== parent.turn.turn_id ||
		spawn.parent_actor_id !== parentActor.actor_id ||
		spawn.parent_conversation_id !== parent.conversation.conversation_id ||
		child.turn.parent_turn_id !== parent.turn.turn_id
	) {
		fail(
			"CHILD_TURN_AUTHORITY_MISMATCH",
			"The normalized AgentSpawn, parent response, child Turn, Actors, and Conversations disagree.",
		);
	}
}

function verifySpawnChannelTarget(
	spawn: AgentSpawnLineage,
	actor: ActorRow,
	channel: SpawnedAgentScenarioChannel,
): void {
	if (
		(channel.expected_actor_kind !== undefined &&
			channel.expected_actor_kind !== actor.actor_kind) ||
		(channel.expected_teammate_id !== undefined &&
			channel.expected_teammate_id !== spawn.child_teammate_id)
	) {
		fail(
			channel.expected_teammate_id !== undefined
				? "TEAMMATE_CAPTURE_MISMATCH"
				: "SELECTED_ACTOR_MISMATCH",
			"The spawned channel Actor expectation does not equal normalized lineage.",
		);
	}
}

function spawnedCoordinate(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	verified: VerifiedCall,
	traversal: ResolutionTraversalState,
	mode: ResolutionMode,
): Omit<Coordinate, "call_ordinal"> {
	const spawn = normalizedSpawn(db, () =>
		readAgentSpawnByChildTurn(db, verified.turn.turn_id),
	);
	normalizedSpawnInput(spawn);
	const parentRow = readModelCallRow(db, spawn.parent_model_call_id);
	if (!parentRow) {
		fail("MODEL_CALL_NOT_FOUND", "The spawn parent ModelCall is missing.");
	}
	const parentVerified = verifyPersistedModelCall(db, parentRow, traversal);
	assertSpawnCallLineage(spawn, verified, parentVerified);
	const parent = coordinateForVerifiedCall(
		db,
		scenario,
		parentVerified,
		traversal,
		"historical",
	);

	const spawnedChannels = scenario.scenario.channels.filter(
		(channel): channel is SpawnedAgentScenarioChannel =>
			channel.kind === "spawned_agent",
	);
	const parentCandidates = spawnedChannels.filter(
		(channel) =>
			channel.parent_channel_id === parent.channel.channel_id &&
			channel.parent_turn_ordinal === parent.turn_ordinal &&
			channel.parent_call_ordinal === parent.call_ordinal,
	);
	const toolCandidates = parentCandidates.filter(
		(channel) => channel.spawn_tool_call_id === spawn.spawn_tool_call_id,
	);
	if (toolCandidates.length === 0) {
		if (
			spawnedChannels.some(
				(channel) => channel.spawn_tool_call_id === spawn.spawn_tool_call_id,
			)
		) {
			fail(
				"PARENT_RESPONSE_COORDINATE_MISMATCH",
				"The exact spawn tool is declared under a conflicting parent coordinate.",
			);
		}
		if (parentCandidates.length > 0) {
			fail(
				"SPAWN_TOOL_CALL_MISMATCH",
				"The normalized spawn ToolInvocation does not equal the declared tool call.",
			);
		}
		undeclaredChannel(scenario);
	}
	const channel = uniqueChannel(scenario, toolCandidates);
	const actor = requireRealActor(
		verified,
		"A spawned Agent channel requires a real child Actor.",
	);
	verifyScenarioActor(scenario, channel, actor);
	verifySpawnChannelTarget(spawn, actor, channel);

	let reusedActor: ResolvedSpawnModelCallLineage["reused_actor"];
	if (channel.same_actor_as_channel_id) {
		const priorChannel = scenario.scenario.channels.find(
			(candidate): candidate is SpawnedAgentScenarioChannel =>
				candidate.kind === "spawned_agent" &&
				candidate.channel_id === channel.same_actor_as_channel_id,
		);
		if (!priorChannel) {
			fail(
				"REUSED_ACTOR_MISMATCH",
				"The declared prior spawned channel is missing.",
			);
		}
		const prior = resolveDeclaredSpawn(db, scenario, priorChannel, traversal);
		if (
			prior.child_actor_id !== spawn.child_actor_id ||
			prior.agent_spawn_id === spawn.agent_spawn_id ||
			prior.child_turn_id === spawn.child_turn_id
		) {
			fail(
				"REUSED_ACTOR_MISMATCH",
				"same_actor_as_channel_id did not select the same Actor through a distinct AgentSpawn and child Turn.",
			);
		}
		reusedActor = {
			same_actor_as_channel_id: priorChannel.channel_id,
			actor_id: prior.child_actor_id,
			prior_agent_spawn_id: prior.agent_spawn_id,
		};
	}

	const graph = verified.row.graph_version_id
		? verifyGraphLineage(
				db,
				verified.row,
				verified.turn,
					actor,
				mode,
				true,
			)
		: undefined;
	const resolvedSpawn: ResolvedSpawnModelCallLineage = {
		agent_spawn_id: spawn.agent_spawn_id,
		child_turn_id: spawn.child_turn_id,
		child_input_item_id: spawn.child_input_item_id,
		parent_channel_id: parent.channel.channel_id,
		parent_turn_ordinal: parent.turn_ordinal,
		parent_call_ordinal: parent.call_ordinal,
		parent_model_call_id: spawn.parent_model_call_id,
		tool_invocation_id: spawn.agent_spawn_id,
		spawn_tool_call_id: spawn.spawn_tool_call_id,
		child_actor_id: spawn.child_actor_id,
		child_conversation_id: spawn.child_conversation_id,
		...(spawn.child_teammate_id
			? { teammate_id: spawn.child_teammate_id }
			: {}),
		...(reusedActor ? { reused_actor: reusedActor } : {}),
	};
	return {
		channel,
		turn_ordinal: 1,
		...(graph ? { graph } : {}),
		spawn: resolvedSpawn,
	};
}

function verifyGraphLineage(
	db: SessionDbHandle,
	row: ModelCallRow,
	turn: TurnRow,
	actor: ActorRow | null,
	mode: ResolutionMode,
	allowSpawnTurn = false,
): ResolvedGraphModelCallLineage {
	if (
		!row.graph_version_id ||
		!row.flow_run_id ||
		!row.node_run_id ||
		!row.graph_node_id ||
		turn.graph_version_id !== row.graph_version_id ||
		turn.flow_run_id !== row.flow_run_id ||
		turn.node_run_id !== row.node_run_id ||
		turn.graph_node_id !== row.graph_node_id ||
		(!allowSpawnTurn && !turn.attempt) ||
		(!allowSpawnTurn && hasNormalizedAgentSpawn(db, turn.turn_id))
	) {
		fail(
			"GRAPH_LINEAGE_MISMATCH",
			"The ModelCall and Turn lack one exact Graph/Run/Node/attempt chain.",
		);
	}
	const graphVersion = authenticatedGraphVersion(db, row.graph_version_id);
	const flowRun = readFlowRunSync(db, row.flow_run_id) ?? undefined;
	const nodeRun = listNodeRunsSync(db, row.flow_run_id).find(
		(candidate) => candidate.node_run_id === row.node_run_id,
	);
	if (!flowRun || !nodeRun) {
		fail("LINEAGE_MISSING", "A FlowRun or NodeRun row is missing.");
	}
	if (mode === "actual") {
		verifyActualActiveFlowRun(db, row, turn, flowRun);
	}
	if (
		flowRun.graph_version_id !== graphVersion.graph_version_id ||
		nodeRun.flow_run_id !== flowRun.flow_run_id ||
		nodeRun.graph_node_id !== row.graph_node_id ||
		(turn.attempt !== null && nodeRun.attempt !== turn.attempt) ||
		(!allowSpawnTurn && nodeRun.conversation_id !== row.conversation_id) ||
		(!allowSpawnTurn && mode === "actual" && nodeRun.turn_id !== row.turn_id)
	) {
		fail(
			"GRAPH_LINEAGE_MISMATCH",
			"GraphVersion, FlowRun, NodeRun, Turn, node, or attempt rows disagree.",
		);
	}
	const graphPayload = graphVersion.graph_payload;
	const nodes = graphPayload.nodes;
	const matchingNodes = Array.isArray(nodes)
		? nodes.filter(
				(node) =>
					node !== null &&
					typeof node === "object" &&
					(node as Record<string, unknown>).graph_node_id === row.graph_node_id,
			)
		: [];
	if (matchingNodes.length === 0) {
		fail(
			"GRAPH_NODE_MISSING",
			"The runnable GraphVersion has no node matching the actual graph_node_id.",
		);
	}
	if (matchingNodes.length > 1) {
		fail(
			"GRAPH_NODE_AMBIGUOUS",
			"The runnable GraphVersion has duplicate nodes matching the actual graph_node_id.",
		);
	}
	if ((matchingNodes[0] as Record<string, unknown>).kind !== "AINode") {
		fail(
			"GRAPH_LINEAGE_MISMATCH",
			"The exact matching runnable Graph node is not an AINode.",
		);
	}
	if (!allowSpawnTurn) {
		verifyGraphTeammateBinding(
			db,
			graphVersion,
			matchingNodes[0] as Record<string, unknown>,
			actor,
		);
	}
	const startEvents = db.sqlite
		.prepare(
			`SELECT event_seq, event_type, subject_kind, subject_id, payload_json
			 FROM events
			 WHERE event_type = 'flow_run.running'
			   AND subject_kind = 'flow_run' AND subject_id = ?
			 ORDER BY event_seq`,
		)
		.all(flowRun.flow_run_id) as Array<{
			event_seq: number;
			event_type: string;
			subject_kind: string;
			subject_id: string;
			payload_json: string;
		}>;
	if (startEvents.length !== 1) {
		fail(
			startEvents.length > 1 ? "CHANNEL_AMBIGUOUS" : "LINEAGE_MISSING",
			"The exact FlowRun must have one durable started event.",
		);
	}
	const startPayload = JSON.parse(startEvents[0]!.payload_json) as Record<string, unknown>;
	const continuationStart = Object.keys(startPayload).length === 1 &&
		typeof startPayload.variables_restored_from === "string" &&
		["records", "final_values", "recomputation"].includes(startPayload.variables_restored_from) &&
		Boolean(readFlowRunContinuationSourceSync(db, flowRun.flow_run_id));
	if (
		startEvents[0]!.subject_id !== flowRun.flow_run_id ||
		(startEvents[0]!.payload_json !== "{}" && !continuationStart)
	) {
		fail(
			"GRAPH_LINEAGE_MISMATCH",
			"The FlowRun start event disagrees with its rows.",
		);
	}
	return {
		graph_id: graphVersion.graph_id,
		graph_version_id: graphVersion.graph_version_id,
		flow_run_id: flowRun.flow_run_id,
		node_run_id: nodeRun.node_run_id,
		graph_node_id: nodeRun.graph_node_id,
		node_attempt: nodeRun.attempt,
	};
}

function verifyActualActiveFlowRun(
	db: SessionDbHandle,
	row: ModelCallRow,
	turn: TurnRow,
	flowRun: FlowRunRow,
): void {
	const active = listActiveFlowRunsSync(db);
	if (active.length === 0) {
		fail(
			"ACTIVE_FLOW_RUN_MISSING",
			"The actual Graph ModelRequest has no active FlowRun in its Session database.",
		);
	}
	if (active.length > 1) {
		fail(
			"ACTIVE_FLOW_RUN_AMBIGUOUS",
			"The Session database has more than one active FlowRun.",
		);
	}
	const selected = active[0]!;
	if (
		selected.flow_run_id !== row.flow_run_id ||
		selected.flow_run_id !== turn.flow_run_id ||
		selected.flow_run_id !== flowRun.flow_run_id ||
		selected.graph_version_id !== row.graph_version_id ||
		selected.graph_version_id !== turn.graph_version_id ||
		selected.graph_version_id !== flowRun.graph_version_id ||
		!flowRun.active ||
		["succeeded", "failed", "cancelled", "interrupted"].includes(flowRun.status)
	) {
		fail(
			"ACTIVE_FLOW_RUN_MISMATCH",
			"The Session's only active FlowRun does not own the actual ModelRequest and Turn.",
		);
	}
}

function verifyGraphTeammateBinding(
	db: SessionDbHandle,
	graphVersion: AuthenticatedGraphVersionSource,
	node: Record<string, unknown>,
	actor: ActorRow | null,
): void {
	const teammateRef = objectRecord(node.teammate_ref);
	const teammateId = teammateRef?.teammateId;
	if (teammateId === undefined) {
		if (actor !== null && (actor.actor_kind !== "ordinary" || actor.teammate_id !== null || !actor.parent_actor_id ||
			!(db.sqlite.prepare("SELECT 1 FROM actors WHERE actor_id=? AND actor_kind='captain' AND lifecycle='active'").get(actor.parent_actor_id)))) {
			fail(
				"TEAMMATE_CAPTURE_MISMATCH",
				"A non-Teammate AINode must use its reserved owner or an ordinary Actor parented to the active Captain.",
			);
		}
		return;
	}
	if (
		typeof teammateId !== "string" ||
		!teammateId ||
		actor === null ||
		actor.actor_kind !== "teammate" ||
		actor.teammate_id !== teammateId
	) {
		fail(
			"TEAMMATE_CAPTURE_MISMATCH",
			"The Graph AINode Teammate ref does not equal the runtime Actor.",
		);
	}
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function resolveDeclaredSpawn(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	channel: SpawnedAgentScenarioChannel,
	traversal: ResolutionTraversalState,
): Readonly<{
	agent_spawn_id: string;
	child_actor_id: string;
	child_turn_id: string;
}> {
	if (traversal.channel_ids.has(channel.channel_id)) {
		fail(
			"REUSED_ACTOR_MISMATCH",
			"A cyclic declared spawned-channel lineage was encountered.",
		);
	}
	traversal.channel_ids.add(channel.channel_id);
	try {
		const parentChannel = scenario.scenario.channels.find(
			(candidate) => candidate.channel_id === channel.parent_channel_id,
		);
		if (!parentChannel) {
			fail(
				"PARENT_RESPONSE_COORDINATE_MISMATCH",
				"The declared parent channel is missing.",
			);
		}
		const parentTurn = turnAtCoordinate(
			db,
			scenario,
			parentChannel,
			channel.parent_turn_ordinal,
			traversal,
		);
		const parentCall = modelCallAtOrdinal(
			db,
			parentTurn.turn_id,
			channel.parent_call_ordinal,
		);
		const parentVerified = verifyPersistedModelCall(db, parentCall, traversal);
		const reconstructedParent = coordinateForVerifiedCall(
			db,
			scenario,
			parentVerified,
			traversal,
			"historical",
		);
		if (
			reconstructedParent.channel.channel_id !== channel.parent_channel_id ||
			reconstructedParent.turn_ordinal !== channel.parent_turn_ordinal ||
			reconstructedParent.call_ordinal !== channel.parent_call_ordinal
		) {
			fail(
				"PARENT_RESPONSE_COORDINATE_MISMATCH",
				"The declared spawn parent coordinate does not equal its reconstructed ModelCall.",
			);
		}
		const spawn = normalizedSpawn(db, () =>
			readAgentSpawnByParentToolCall(
				db,
				parentCall.model_call_id,
				channel.spawn_tool_call_id,
			),
		);
		const input = normalizedSpawnInput(spawn);
		const parentActor = requireRealActor(
			parentVerified,
			"A default AINode cannot own an AgentSpawn.",
		);
		if (
			spawn.parent_model_call_id !== parentVerified.row.model_call_id ||
			spawn.parent_turn_id !== parentVerified.turn.turn_id ||
			spawn.parent_actor_id !== parentActor.actor_id ||
			spawn.parent_conversation_id !==
				parentVerified.conversation.conversation_id
		) {
			fail(
				"PARENT_RESPONSE_COORDINATE_MISMATCH",
				"The AgentSpawn parent lineage does not equal its declared response coordinate.",
			);
		}
		const actor = db.sqlite
			.prepare(
				`SELECT actor_id, parent_actor_id, actor_kind,
				        teammate_id, lifecycle
				 FROM actors WHERE actor_id = ?`,
			)
			.get(spawn.child_actor_id) as ActorRow | undefined;
		if (!actor) {
			fail("SELECTED_ACTOR_MISMATCH", "The spawned child Actor is missing.");
		}
		verifyScenarioActor(scenario, channel, actor);
		verifySpawnChannelTarget(spawn, actor, channel);
		if (channel.same_actor_as_channel_id) {
			if ((input.target ?? { kind: "new" }).kind === "new") {
				fail(
					"REUSED_ACTOR_MISMATCH",
					"A reused spawned channel cannot originate from a new-Actor target.",
				);
			}
			const priorChannel = scenario.scenario.channels.find(
				(candidate): candidate is SpawnedAgentScenarioChannel =>
					candidate.kind === "spawned_agent" &&
					candidate.channel_id === channel.same_actor_as_channel_id,
			);
			if (!priorChannel) {
				fail(
					"REUSED_ACTOR_MISMATCH",
					"The declared prior spawned channel is missing.",
				);
			}
			const prior = resolveDeclaredSpawn(db, scenario, priorChannel, traversal);
			if (
				prior.child_actor_id !== spawn.child_actor_id ||
				prior.agent_spawn_id === spawn.agent_spawn_id ||
				prior.child_turn_id === spawn.child_turn_id
			) {
				fail(
					"REUSED_ACTOR_MISMATCH",
					"The declared reuse does not prove one Actor across distinct AgentSpawns.",
				);
			}
		}
		return {
			agent_spawn_id: spawn.agent_spawn_id,
			child_actor_id: spawn.child_actor_id,
			child_turn_id: spawn.child_turn_id,
		};
	} finally {
		traversal.channel_ids.delete(channel.channel_id);
	}
}

function turnAtCoordinate(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	channel: ScenarioChannel,
	turnOrdinal: number,
	traversal: ResolutionTraversalState,
): Pick<TurnRow, "turn_id"> {
	let turns: readonly TurnRow[];
	if (channel.kind === "captain") {
		turns = authenticatedTurnCandidates(
			db,
			{ kind: "captain" },
			"PARENT_RESPONSE_COORDINATE_MISMATCH",
		) as readonly TurnRow[];
		const sourceTurn = triggerCaptainTurnAtCoordinate(db, scenario, turnOrdinal, turns, binding => resolveScenarioGraphBinding(db, scenario, binding));
		if (sourceTurn) return { turn_id: sourceTurn };
	} else if (channel.kind === "teammate_direct") {
		const candidates = teammateDirectTurns(db, readTeammateDirectOwner(db, scenario, channel));
		const sourceTurn = triggerCaptainTurnAtCoordinate(db, scenario, turnOrdinal, candidates, binding => resolveScenarioGraphBinding(db, scenario, binding), channel.channel_id);
		if (sourceTurn) return { turn_id: sourceTurn };
		const turn = candidates[turnOrdinal - 1];
		if (!turn) fail("PARENT_RESPONSE_COORDINATE_MISMATCH", "Direct Teammate Turn coordinate does not exist yet.");
		return { turn_id: turn.turn_id };
	} else if (channel.kind === "graph_ai_node") {
		turns = graphTurns(
			db,
			resolveScenarioGraphBinding(db, scenario, channel.graph_binding_id),
			channel.graph_node_id,
		);
	} else {
		const declared = resolveDeclaredSpawn(db, scenario, channel, traversal);
        if (turnOrdinal !== 1) {
            const owner = resolveScenarioChannelOwner(db, scenario, channel.channel_id);
            const candidates = db.sqlite.prepare("SELECT turn_id FROM turns WHERE actor_id=? AND conversation_id=?").all(owner.actor_id, owner.conversation_id) as { turn_id: string }[];
            const matched = triggerCaptainTurnAtCoordinate(db, scenario, turnOrdinal, candidates.filter(turn => !!readReportHandbackTurnProof(db, turn.turn_id)), binding => resolveScenarioGraphBinding(db, scenario, binding), channel.channel_id);
            if (matched) return { turn_id: matched };
            fail(
				"PARENT_RESPONSE_COORDINATE_MISMATCH",
				"One spawned-Agent channel owns exactly its normalized child Turn.",
			);
		}
		return { turn_id: declared.child_turn_id };
	}
	const turn = turns[turnOrdinal - 1];
	if (!turn) {
		fail(
			"PARENT_RESPONSE_COORDINATE_MISMATCH",
			"The declared parent channel Turn ordinal does not exist.",
		);
	}
	return turn;
}

function modelCallAtOrdinal(
	db: SessionDbHandle,
	turnId: string,
	callOrdinalValue: number,
): ModelCallRow {
	const calls = authenticatedModelCallCandidates(
		db,
		turnId,
		"PARENT_RESPONSE_COORDINATE_MISMATCH",
	);
	const candidate = calls[callOrdinalValue - 1];
	const call = candidate
		? readModelCallRow(db, candidate.model_call_id)
		: undefined;
	if (!call) {
		fail(
			"PARENT_RESPONSE_COORDINATE_MISMATCH",
			"The declared parent channel call ordinal does not exist.",
		);
	}
	return call;
}

function graphTurns(
	db: SessionDbHandle,
	graphId: string,
	graphNodeId: string,
): readonly TurnRow[] {
	return authenticatedTurnCandidates(
		db,
		{ kind: "graph", graph_node_id: graphNodeId },
		"GRAPH_LINEAGE_MISMATCH",
	).filter((turn) => {
		if (!turn.graph_version_id) return false;
		const version = db.sqlite
			.prepare(
				"SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id = ?",
			)
			.get(turn.graph_version_id) as { graph_id: string } | undefined;
		return version?.graph_id === graphId;
	}) as readonly TurnRow[];
}

function callOrdinal(db: SessionDbHandle, row: ModelCallRow): number {
	const calls = authenticatedModelCallCandidates(
		db,
		row.turn_id!,
		"REQUEST_PROVENANCE_MISMATCH",
	);
	return ordinalOf(
		calls.map((call) => call.model_call_id),
		row.model_call_id,
		"LINEAGE_MISSING",
	);
}

function authenticatedTurnCandidates(
	db: SessionDbHandle,
	scope: TurnCoordinateAuthorityScope,
	invalidCode: ModelCallChannelResolverErrorCode,
): readonly AuthenticatedTurnCoordinateRow[] {
	try {
		return readAuthenticatedTurnCoordinateCandidates(db, scope, triggerSourceResolutionActive(db) ? () => consumeTriggerSourceExpansion(db) : undefined);
	} catch (error) {
		if (error instanceof ModelCallCoordinateSourceAuthorityError) {
			fail(
				error.reason === "ambiguous"
					? "CHANNEL_AMBIGUOUS"
					: error.reason === "missing"
						? "LINEAGE_MISSING"
						: invalidCode,
				error.message,
			);
		}
		throw error;
	}
}

function authenticatedModelCallCandidates(
	db: SessionDbHandle,
	turnId: string,
	invalidCode: ModelCallChannelResolverErrorCode,
): readonly AuthenticatedModelCallCoordinateRow[] {
	try {
		return readAuthenticatedModelCallCoordinateCandidates(db, turnId, triggerSourceResolutionActive(db) ? () => consumeTriggerSourceExpansion(db) : undefined);
	} catch (error) {
		if (error instanceof ModelCallCoordinateSourceAuthorityError) {
			fail(
				error.reason === "ambiguous"
					? "CHANNEL_AMBIGUOUS"
					: error.reason === "missing"
						? "LINEAGE_MISSING"
						: invalidCode,
				error.message,
			);
		}
		throw error;
	}
}

function authenticatedGraphVersion(
	db: SessionDbHandle,
	graphVersionId: string,
): AuthenticatedGraphVersionSource {
	try {
		return readAuthenticatedGraphVersionSource(db, graphVersionId);
	} catch (error) {
		if (error instanceof GraphVersionSourceAuthorityError) {
			fail(
				error.reason === "ambiguous"
					? "CHANNEL_AMBIGUOUS"
					: error.reason === "missing"
						? "LINEAGE_MISSING"
						: "GRAPH_LINEAGE_MISMATCH",
				error.message,
			);
		}
		throw error;
	}
}

function requireRealActor(verified: VerifiedCall, message: string): ActorRow {
	if (!verified.actor) {
		fail("ACTOR_CONVERSATION_TURN_MISMATCH", message);
	}
	return verified.actor;
}

function verifyScenarioExecutionOwner(
	db: SessionDbHandle,
	scenario: LoadedScenarioInput,
	channel: GraphAINodeScenarioChannel,
	verified: VerifiedCall,
): void {
	if (verified.actor) {
		if (verified.actor.actor_kind === "ordinary") {
			const declared = scenario.scenario.actors.find(candidate => candidate.actor_key === channel.actor_key);
			const parent = verified.actor.parent_actor_id ? db.sqlite.prepare("SELECT actor_kind, lifecycle FROM actors WHERE actor_id=?")
				.get(verified.actor.parent_actor_id) as { actor_kind: string; lifecycle: string } | undefined : undefined;
			if (declared?.expected_kind !== "captain" || channel.expected_actor_kind !== undefined ||
				channel.expected_teammate_id !== undefined || parent?.actor_kind !== "captain" || parent.lifecycle !== "active") {
				fail("SELECTED_ACTOR_MISMATCH", "The ordinary AINode Actor must belong to this Session's active Captain.");
			}
			return;
		}
		verifyScenarioActor(scenario, channel, verified.actor);
		return;
	}
	const declared = scenario.scenario.actors.find(
		(candidate) => candidate.actor_key === channel.actor_key,
	);
	if (
		verified.turn.actor_discriminator !== "actor_default_ai_node" ||
		declared?.expected_kind !== "captain" ||
		channel.expected_actor_kind !== undefined ||
		channel.expected_teammate_id !== undefined
	) {
		fail(
			"SELECTED_ACTOR_MISMATCH",
			"A default AINode channel must resolve the reserved discriminator without a synthetic Actor.",
		);
	}
}

function verifyScenarioActor(
	scenario: LoadedScenarioInput,
	channel: ScenarioChannel,
	actor: ActorRow,
): void {
	const declared = scenario.scenario.actors.find(
		(candidate) => candidate.actor_key === channel.actor_key,
	);
	if (!declared || declared.expected_kind !== actor.actor_kind) {
		fail(
			"SELECTED_ACTOR_MISMATCH",
			"The channel's stable Actor expectation does not equal the runtime Actor.",
		);
	}
	if (
		declared.expected_kind === "teammate" &&
		declared.teammate_id !== actor.teammate_id
	) {
		fail(
			"TEAMMATE_CAPTURE_MISMATCH",
			"The declared Teammate does not equal the Actor.",
		);
	}
	verifyChannelActorExpectation(channel, actor, declared);
}

function verifyChannelActorExpectation(
	channel: ScenarioChannel,
	actor: ActorRow,
	declared: ScenarioActor,
): void {
	if (
		channel.kind !== "captain" &&
		channel.expected_actor_kind !== undefined &&
		channel.expected_actor_kind !== actor.actor_kind
	) {
		fail(
			"SELECTED_ACTOR_MISMATCH",
			"The channel expected a different Actor kind.",
		);
	}
	if (
		channel.kind !== "captain" &&
		channel.expected_teammate_id !== undefined &&
		(channel.expected_teammate_id !== actor.teammate_id ||
			declared.expected_kind !== "teammate")
	) {
		fail(
			"TEAMMATE_CAPTURE_MISMATCH",
			"The channel expected a different Teammate.",
		);
	}
}

function uniqueChannel<T extends ScenarioChannel>(
	scenario: LoadedScenarioInput,
	candidates: readonly T[],
): T {
	if (candidates.length > 1) {
		fail(
			"CHANNEL_AMBIGUOUS",
			"More than one normalized Scenario channel matched.",
		);
	}
	if (candidates.length === 0) return undeclaredChannel(scenario);
	return candidates[0]!;
}

function undeclaredChannel(scenario: LoadedScenarioInput): never {
	fail(
		scenario.scenario.input_state === "strict_ready"
			? "UNDECLARED_STRICT_CHANNEL"
			: "CHANNEL_UNDECLARED",
		scenario.scenario.input_state === "strict_ready"
			? "Strict-ready input does not declare the exact runtime channel."
			: "The accepted Scenario input does not declare the exact runtime channel.",
	);
}

function hasGraphIdentity(row: ModelCallRow, turn: TurnRow): boolean {
	return hasAnyGraphValue(row) || hasAnyGraphValue(turn);
}

function hasAnyGraphValue(
	value: Pick<
		ModelCallRow | TurnRow,
		"flow_run_id" | "node_run_id" | "graph_version_id" | "graph_node_id"
	>,
): boolean {
	return Boolean(
		value.flow_run_id ||
			value.node_run_id ||
			value.graph_version_id ||
			value.graph_node_id,
	);
}

function ordinalOf(
	ids: readonly string[],
	id: string,
	code: ModelCallChannelResolverErrorCode,
): number {
	const matches = ids.flatMap((candidate, index) =>
		candidate === id ? [index + 1] : [],
	);
	if (matches.length !== 1) {
		fail(
			matches.length > 1 ? "CHANNEL_AMBIGUOUS" : code,
			"The durable event-sequence ordinal is missing or ambiguous.",
		);
	}
	return matches[0]!;
}

function parseRecord(text: string | null): Record<string, unknown> | undefined {
	if (typeof text !== "string") return undefined;
	try {
		const value = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

const RESOLUTION_BASE_KEYS = [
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

const RESOLUTION_GRAPH_KEYS = [
	"graph_id",
	"graph_version_id",
	"flow_run_id",
	"node_run_id",
	"graph_node_id",
	"node_attempt",
] as const;

const RESOLUTION_SPAWN_REQUIRED_KEYS = [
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

const RESOLUTION_SPAWN_OPTIONAL_KEYS = [
	"teammate_id",
	"reused_actor",
] as const;

const RESOLUTION_REUSED_ACTOR_KEYS = [
	"same_actor_as_channel_id",
	"actor_id",
	"prior_agent_spawn_id",
] as const;

function isExactResolutionShape(
	value: unknown,
): value is ModelCallChannelResolution {
	if (!isPlainDataRecord(value)) return false;
	const kind = value.channel_kind;
	if (
		kind !== "captain" &&
		kind !== "teammate_direct" &&
		kind !== "graph_ai_node" &&
		kind !== "spawned_agent"
	) {
		return false;
	}
	const requiredKeys =
		kind === "captain" || kind === "teammate_direct"
			? RESOLUTION_BASE_KEYS
			: kind === "graph_ai_node"
				? [...RESOLUTION_BASE_KEYS, "graph"]
				: [...RESOLUTION_BASE_KEYS, "spawn"];
	const allowedKeys =
		kind === "spawned_agent" ? [...requiredKeys, "graph"] : requiredKeys;
	if (!hasRequiredAllowedOwnKeys(value, requiredKeys, allowedKeys))
		return false;
	if (
		!nonemptyResolutionStrings(value, [
			"channel_id",
			"model_call_id",
			"operation_id",
			"conversation_id",
			"turn_id",
		]) ||
		!positiveResolutionInteger(value.turn_ordinal) ||
		!positiveResolutionInteger(value.call_ordinal)
	) {
		return false;
	}
	const realActorOwner =
		nonemptyResolutionString(value.actor_id) &&
		value.actor_discriminator === null;
	const defaultAINodeOwner =
		kind === "graph_ai_node" &&
		value.actor_id === null &&
		value.actor_discriminator === "actor_default_ai_node";
	if (!realActorOwner && !defaultAINodeOwner) return false;
	if (kind === "graph_ai_node" && !isExactGraphResolution(value.graph)) {
		return false;
	}
	if (kind === "spawned_agent") {
		if (!isExactSpawnResolution(value.spawn)) return false;
		if (Object.hasOwn(value, "graph") && !isExactGraphResolution(value.graph)) {
			return false;
		}
	}
	return true;
}

function isExactGraphResolution(value: unknown): boolean {
	return (
		isPlainDataRecord(value) &&
		hasExactOwnKeys(value, RESOLUTION_GRAPH_KEYS) &&
		nonemptyResolutionStrings(value, [
			"graph_id",
			"graph_version_id",
			"flow_run_id",
			"node_run_id",
			"graph_node_id",
		]) &&
		positiveResolutionInteger(value.node_attempt)
	);
}

function isExactSpawnResolution(value: unknown): boolean {
	if (
		!isPlainDataRecord(value) ||
		!hasRequiredAllowedOwnKeys(value, RESOLUTION_SPAWN_REQUIRED_KEYS, [
			...RESOLUTION_SPAWN_REQUIRED_KEYS,
			...RESOLUTION_SPAWN_OPTIONAL_KEYS,
		]) ||
		!nonemptyResolutionStrings(value, [
			"agent_spawn_id",
			"child_turn_id",
			"child_input_item_id",
			"parent_channel_id",
			"parent_model_call_id",
			"tool_invocation_id",
			"spawn_tool_call_id",
			"child_actor_id",
			"child_conversation_id",
		]) ||
		!positiveResolutionInteger(value.parent_turn_ordinal) ||
		!positiveResolutionInteger(value.parent_call_ordinal)
	) {
		return false;
	}
	for (const optionalString of ["teammate_id"] as const) {
		if (
			Object.hasOwn(value, optionalString) &&
			!nonemptyResolutionString(value[optionalString])
		) {
			return false;
		}
	}
	if (Object.hasOwn(value, "reused_actor")) {
		const reused = value.reused_actor;
		if (
			!isPlainDataRecord(reused) ||
			!hasExactOwnKeys(reused, RESOLUTION_REUSED_ACTOR_KEYS) ||
			!nonemptyResolutionStrings(reused, RESOLUTION_REUSED_ACTOR_KEYS)
		) {
			return false;
		}
	}
	return true;
}

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	return Reflect.ownKeys(value).every((key) => {
		if (typeof key !== "string") return false;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		return Boolean(
			descriptor && "value" in descriptor && descriptor.enumerable,
		);
	});
}

function hasExactOwnKeys(value: object, expected: readonly string[]): boolean {
	const keys = Reflect.ownKeys(value);
	return (
		keys.length === expected.length &&
		keys.every((key) => typeof key === "string" && expected.includes(key)) &&
		expected.every((key) => Object.hasOwn(value, key))
	);
}

function hasRequiredAllowedOwnKeys(
	value: object,
	required: readonly string[],
	allowed: readonly string[],
): boolean {
	const keys = Reflect.ownKeys(value);
	return (
		keys.every((key) => typeof key === "string" && allowed.includes(key)) &&
		required.every((key) => Object.hasOwn(value, key))
	);
}

function nonemptyResolutionStrings(
	value: Record<string, unknown>,
	keys: readonly string[],
): boolean {
	return keys.every((key) => nonemptyResolutionString(value[key]));
}

function nonemptyResolutionString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function positiveResolutionInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function exactClosedValue(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (
		left === null ||
		right === null ||
		typeof left !== "object" ||
		typeof right !== "object" ||
		Array.isArray(left) !== Array.isArray(right)
	) {
		return false;
	}
	const leftKeys = Reflect.ownKeys(left);
	const rightKeys = Reflect.ownKeys(right);
	if (
		leftKeys.length !== rightKeys.length ||
		leftKeys.some((key) => !rightKeys.includes(key))
	) {
		return false;
	}
	return leftKeys.every((key) => {
		const leftDescriptor = Object.getOwnPropertyDescriptor(left, key);
		const rightDescriptor = Object.getOwnPropertyDescriptor(right, key);
		return Boolean(
			leftDescriptor &&
				rightDescriptor &&
				"value" in leftDescriptor &&
				"value" in rightDescriptor &&
				exactClosedValue(leftDescriptor.value, rightDescriptor.value),
		);
	});
}

function fail(
	code: ModelCallChannelResolverErrorCode,
	message: string,
	details: Readonly<Record<string, unknown>> = {},
): never {
	throw new ModelCallChannelResolverError(code, message, details);
}

function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
		return value;
	}
	for (const child of Object.values(value as Record<string, unknown>)) {
		deepFreeze(child);
	}
	return Object.freeze(value);
}
