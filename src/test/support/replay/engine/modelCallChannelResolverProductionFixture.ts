import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { noHostProcesses } from "../../harnesses/flowHarness";

import {
	createGraphRevisionService,
} from "../../../../server";
import { createMemoryGraphPreviewStore } from "../../fakes/graphPreviewStoreMemory";
import type {
	GraphPreviewRecord,
	GraphPreviewStore,
} from "../../../../server/bootstrap/contextTypes";
import { createCaptainGraphToolRuntime } from "../../../../server/captain/captainGraphToolRegistration";
import type {
	TeammateDefinition,
	TeammateRegistry,
	TeammateRegistrySnapshot,
} from "../../../../config";
import { computeTeammateDefinitionHash } from "../../../../config";
import { CAPTAIN_GRAPH_MODEL_TOOL_SPECS } from "../../../../turnLoop";
import {
	assertJsonSafe,
	type EffectiveAbilityPolicy,
	type JsonValue,
} from "../../../../core";
import {
	createAINodeExecutionServices,
	createRuntimeToolInvocationService,
} from "../../../../execution";
import {
	type AuthoredGraphRevision,
	exportGraphSource,
	type GraphNode,
	GraphSourceCreateArgsSchema,
	GraphSourceUpdateArgsSchema,
	parseGraphSource,
} from "../../../../graph";
import { resolveNodeAbilityPolicy } from "../../../../abilityPolicy";
import { markModelRequestForRecordingNormalization } from "../../../../modelContext/recordingNormalization";
import {
	type AdapterStreamInput,
	generateDurableModel,
	type ModelAdapterCallContext,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../model";
import {
	closeSessionDb,
	createActorConversation,
	createAINodeTurn,
	createFlowRun,
	createGraphSnapshot,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	openSessionDb,
	publishNodeResult,
	recordGuardPolicyDecision,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	terminalizeTurn,
	readFlowRunSync,
	type SessionDbHandle,
} from "../../../../storage";
import { terminalizeFlowRun } from "../../fixtures/storage/flowRunTerminalFixture";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import {
	completeAgentChildRound,
	failAgentChildRound,
} from "../../../../storage/agents/agentSpawnFactOwner";
import {
	createToolInvocationService,
	createToolRegistry,
	type ToolExecutionContext,
	type ToolHandler,
} from "../../../../tools";
import { createDeterministicClock, createDeterministicIdSource } from "../..";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";
import {
	type ModelCallChannelResolution,
	resolveModelCallChannel,
	revalidateHistoricalModelCallChannel,
} from "../../../tooling/replay/engine/modelCallChannelResolver";
import {
	exportReplayLedger,
	initializeReplayLedger,
	openReplayLedger,
	type ReplayLedger,
	ReplayLedgerError,
} from "../../../tooling/replay/engine/replayLedger";
import {
	createReplayModelProviderAdapter,
	createReplayPersistenceDecorator,
} from "../../../tooling/replay/engine/replayModelProvider";
import {
	type LoadedScenarioInput,
	parseScenarioInputDocuments,
} from "../../../tooling/replay/engine/scenarioInput";

const SESSION_ID = "session_resolver_production";
const resolverPreviewStores = new WeakMap<SessionDbHandle, GraphPreviewStore>();

function resolverPreviewStore(db: SessionDbHandle): GraphPreviewStore {
	const existing = resolverPreviewStores.get(db);
	if (existing) return existing;
	const created = createMemoryGraphPreviewStore();
	resolverPreviewStores.set(db, created);
	return created;
}
const CAPTAIN_ACTOR_ID = "actor_captain";
const CAPTAIN_CONVERSATION_ID = "conversation_captain";
const CAPTAIN_TURN_ID = "turn_captain_1";
const PARENT_GRAPH_VERSION_ID = "graph_version_parent";
const PARENT_FLOW_RUN_ID = "flow_run_parent";
const PARENT_NODE_RUN_ID = "node_run_parent";
const PARENT_GRAPH_NODE_ID = "parent_worker_1";
const PARENT_TURN_ID = "turn_parent";
const PARENT_GRAPH_CONVERSATION_ID = "conversation_graph_parent";
const CAPTAIN_GRAPH_CREATE_TOOL_CALL_ID = "call-captain-graph-create-1";
const CAPTAIN_GRAPH_UPDATE_TOOL_CALL_ID = "call-captain-graph-update-teammate";
const CAPTAIN_GRAPH_UPDATE_TURN_ID = "turn_captain_graph_update_teammate";
const CAPTAIN_GRAPH_BINDING_ID = "captain-created-graph";
const RUNTIME_INSTANCE_ID = "runtime_resolver_production";
const HOST_MODEL_ID = "resolver-host-model";
const TEAMMATE_MODEL_ID = "resolver-teammate-model";
const REVIEWER_TEAMMATE_ID = "reviewer";
const HOST_TEAMMATE_ID = "resolver-host";
const HOST_GRAPH_ACTOR_ID = "actor_graph_host";

export const productionSpawnIds = Object.freeze({
	childA: Object.freeze({
		toolCallId: "spawn-child-a",
		toolInvocationId: "tool_invocation_spawn_child_a",
		actorId: "actor_child_a",
		conversationId: "conversation_child_a",
		spawnInputMessageId: "message_spawn_child_a",
		turnId: "turn_child_a",
		leaseId: "lease_child_a",
		queueItemId: "queue_child_a",
	}),
	childB: Object.freeze({
		toolCallId: "spawn-child-b",
		toolInvocationId: "tool_invocation_spawn_child_b",
		actorId: "actor_child_b",
		conversationId: "conversation_child_b",
		spawnInputMessageId: "message_spawn_child_b",
		turnId: "turn_child_b",
		leaseId: "lease_child_b",
		queueItemId: "queue_child_b",
	}),
	existing: Object.freeze({
		toolCallId: "select-existing",
		toolInvocationId: "tool_invocation_select_existing",
		actorId: "actor_existing",
		conversationId: "conversation_existing",
		spawnInputMessageId: "message_spawn_existing",
		turnId: "turn_existing",
		leaseId: "lease_existing",
		queueItemId: "queue_existing",
	}),
	existingReuse: Object.freeze({
		toolCallId: "reuse-existing",
		toolInvocationId: "tool_invocation_reuse_existing",
		actorId: "actor_existing",
		conversationId: "conversation_existing",
		spawnInputMessageId: "message_spawn_existing_reuse",
		turnId: "turn_existing_reuse",
		leaseId: "lease_existing_reuse",
		queueItemId: "queue_existing_reuse",
	}),
	reviewerOrigin: Object.freeze({
		toolCallId: "spawn-reviewer",
		toolInvocationId: "tool_invocation_spawn_reviewer",
		actorId: "actor_reviewer",
		conversationId: "conversation_reviewer",
		spawnInputMessageId: "message_spawn_reviewer_origin",
		turnId: "turn_reviewer_origin",
		leaseId: "lease_reviewer_origin",
		queueItemId: undefined,
	}),
	reviewerReuse: Object.freeze({
		toolCallId: "reuse-reviewer",
		toolInvocationId: "tool_invocation_reuse_reviewer",
		actorId: "actor_reviewer",
		conversationId: "conversation_reviewer",
		spawnInputMessageId: "message_spawn_reviewer_reuse",
		turnId: "turn_reviewer_reuse",
		leaseId: "lease_reviewer_reuse",
		queueItemId: "queue_reviewer_reuse",
	}),
	reviewerWaiting: Object.freeze({
		toolCallId: "wait-reviewer",
		toolInvocationId: "tool_invocation_wait_reviewer",
		actorId: "actor_reviewer",
		conversationId: "conversation_reviewer",
		spawnInputMessageId: "message_spawn_reviewer_waiting",
		turnId: "turn_reviewer_waiting",
		leaseId: "lease_reviewer_waiting",
		queueItemId: "queue_reviewer_waiting",
	}),
});

export const productionChildSequence = Object.freeze({
	toolCallId: "child-a-identity-tool-call",
	toolInvocationId: "tool_invocation_child_a_identity",
	toolId: "tool:test.identity",
	arguments: Object.freeze({ value: "child-a-sequence" }),
	terminalToolCallId: "child-a-complete-tool-call",
	terminalToolInvocationId: "tool_invocation_child_a_complete",
	terminalToolId: "tool:ai_node.complete",
	terminalArguments: Object.freeze({
		text: `Deterministic product result for ${productionSpawnIds.childA.turnId}.`,
	}),
});

type SpawnFixtureKey = keyof typeof productionSpawnIds;
type SpawnIdentity = (typeof productionSpawnIds)[SpawnFixtureKey];
type ProductionSpawnToolInput = Readonly<{
	prompt: string;
	target:
		| Readonly<{ kind: "new" }>
		| Readonly<{ kind: "agent"; actor_id: string }>
		| Readonly<{ kind: "teammate"; teammate_id: string }>;
}>;
type ProductTerminalOutcome = "completed" | "failed";

function productionSpawnToolInput(
	key: SpawnFixtureKey,
): ProductionSpawnToolInput {
	const identity = productionSpawnIds[key];
	const target: ProductionSpawnToolInput["target"] =
		key === "childA" || key === "childB"
			? { kind: "new" }
			: key === "existing" || key === "existingReuse"
				? { kind: "agent", actor_id: identity.actorId }
				: { kind: "teammate", teammate_id: REVIEWER_TEAMMATE_ID };
	return {
		prompt: `  Execute ${identity.toolCallId}.  `,
		target,
	};
}

function productionSpawnToolInputForToolCall(
	toolCallId: string,
): ProductionSpawnToolInput {
	const entry = Object.entries(productionSpawnIds).find(
		([, identity]) => identity.toolCallId === toolCallId,
	);
	if (!entry)
		throw new Error(`Unknown production spawn tool call ${toolCallId}.`);
	return productionSpawnToolInput(entry[0] as SpawnFixtureKey);
}

export type ProductionPersistedModelCall = Readonly<{
	request: ModelRequest;
	callContext: ModelAdapterCallContext;
}>;

export type ProductionFailedChildHandoffResult = Readonly<{
	scenarioInput: LoadedScenarioInput;
	completedResolution: ModelCallChannelResolution;
	revalidatedResolution: ModelCallChannelResolution;
	failedCall: ProductionPersistedModelCall;
	reuseCall: ProductionPersistedModelCall;
	ledgerRows: ReturnType<ReplayLedger["readRowsForExport"]>;
	exportFiles: ReturnType<typeof exportReplayLedger>["files"];
}>;

export type ProductionResolverFixture = Readonly<{
	db: SessionDbHandle;
	scenarioInput: LoadedScenarioInput;
	undeclaredAuthoringInput: LoadedScenarioInput;
	undeclaredStrictInput: LoadedScenarioInput;
	captainCall: ProductionPersistedModelCall;
	parentCall: ProductionPersistedModelCall;
	childACall: ProductionPersistedModelCall;
	childBCall: ProductionPersistedModelCall;
	existingCall: ProductionPersistedModelCall;
	reviewerOriginCall: ProductionPersistedModelCall;
	reopenDb(): Promise<SessionDbHandle>;
	persistAdditionalCaptainCall(): Promise<ProductionPersistedModelCall>;
	resumeParentAfterInitialChildren(
		outcome?: ProductTerminalOutcome,
	): Promise<void>;
	startExistingReuse(
		predecessorOutcome?: ProductTerminalOutcome,
	): Promise<ProductionPersistedModelCall>;
	startReviewerReuse(
		predecessorOutcome?: ProductTerminalOutcome,
	): Promise<ProductionPersistedModelCall>;
	requireReuseParentCall(): ProductionPersistedModelCall;
	startReviewerFailedModelHandoffAndReuse(): Promise<ProductionFailedChildHandoffResult>;
	completeAllSpawnTurns(outcome?: ProductTerminalOutcome): Promise<void>;
	startTeammateGraphCall(): Promise<ProductionPersistedModelCall>;
}>;

export type ProductionResolverFixtureOptions = Readonly<{
	includeReviewerWaiting?: boolean;
	interleaveReviewerOriginMissingBeforeReviewerWaitingCapture?: boolean;
	/** Teammates the parent Flow's graph binds besides the host and the reviewer, declared before the Graph is saved (a node can only hand work to a bound Teammate). */
	alsoBoundTeammates?: (projectRoot: string) => readonly TeammateDefinition[];
}>;

export type GraphOwnerBindingFixture = Readonly<{
	db: SessionDbHandle;
	scenarioInput: LoadedScenarioInput;
	call: ProductionPersistedModelCall;
}>;

/**
 * Small fixture for the resolver's closed Graph AINode owner union.
 * It deliberately creates no AgentSpawn: a default AINode cannot own that
 * tool, while Teammate binding mismatches are exercised before tool policy.
 */
export async function withGraphOwnerBindingFixture<T>(
	input: Readonly<{
		graphTeammateId?: typeof HOST_TEAMMATE_ID | typeof REVIEWER_TEAMMATE_ID;
		runtimeTeammateId?:
			| typeof HOST_TEAMMATE_ID
			| typeof REVIEWER_TEAMMATE_ID;
	}>,
	run: (fixture: GraphOwnerBindingFixture) => Promise<T> | T,
): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-graph-owner-binding-"));
	let db: SessionDbHandle | undefined;
	try {
		db = await openFixtureDb(root);
		const graphNodeId = "owner_worker_1";
		const revision = resolverGraphRevision(
			graphNodeId,
			input.graphTeammateId
				? { teammateId: input.graphTeammateId }
				: undefined,
		);
		const graphToolCall = captainGraphCreateToolCall(revision.draft_graph);
		const graphDefinition =
			input.graphTeammateId === REVIEWER_TEAMMATE_ID
				? reviewerTeammate(db.session.project_root)
				: input.graphTeammateId === HOST_TEAMMATE_ID
					? hostTeammate(db.session.project_root)
					: undefined;
		await persistCaptainGraphCreateVersionFixture(db, {
				graphVersionId: PARENT_GRAPH_VERSION_ID,
				captainGraphToolCall: graphToolCall,
				...(graphDefinition
					? {
							teammate: {
								teammateId: graphDefinition.id,
								definitionHash: graphDefinition.definitionHash,
								displayName: graphDefinition.name,
							},
						}
					: {}),
			},
		);
		const runtimeActorId = input.runtimeTeammateId
			? `actor_owner_binding_${input.runtimeTeammateId}`
			: undefined;
		await appendGraphRuntimeTurn(db, {
				...(runtimeActorId && input.runtimeTeammateId
					? {
							actorId: runtimeActorId,
							teammateId: input.runtimeTeammateId,
						}
					: {}),
				conversationId: "conversation_owner_binding",
				graphVersionId: PARENT_GRAPH_VERSION_ID,
				flowRunId: "flow_run_owner_binding",
				nodeRunId: "node_run_owner_binding",
				graphNodeId,
				turnId: "turn_owner_binding",
			},
		);
		const call = await persistModelCall(
			db,
			graphRequest({
				...(runtimeActorId ? { actorId: runtimeActorId } : {}),
				conversationId: "conversation_owner_binding",
				turnId: "turn_owner_binding",
				graphVersionId: PARENT_GRAPH_VERSION_ID,
				flowRunId: "flow_run_owner_binding",
				nodeRunId: "node_run_owner_binding",
				graphNodeId,
				modelId: HOST_MODEL_ID,
				label: "Graph owner binding",
			}),
			"graph_owner_binding",
			[],
		);
		return await run({
			db,
			call,
			scenarioInput: graphOwnerBindingScenario({
				graphToolCall,
				graphNodeId,
				runtimeTeammateId: input.runtimeTeammateId,
			}),
		});
	} finally {
		if (db) await closeSessionDb(db);
		rmSync(root, { recursive: true, force: true });
	}
}

export async function persistCaptainGraphCreateVersionFixture(
	db: SessionDbHandle,
	input: Readonly<{
		graphVersionId: string;
		captainGraphToolCall: ModelToolCall;
		messageText?: string;
		teammate?: Readonly<{
			teammateId: string;
			definitionHash: string;
			displayName: string;
		}>;
		alsoTeammates?: readonly Readonly<{
			teammateId: string;
			definitionHash: string;
			displayName: string;
		}>[];
	}>,
): Promise<{
	captainCall: ProductionPersistedModelCall;
	captainGraphToolCall: ModelToolCall;
	graphId: string;
	graphPreviewId: string;
}> {
	await appendCaptainRuntime(db);
	const captainGraphToolCall = input.captainGraphToolCall;
	GraphSourceCreateArgsSchema.parse(captainGraphToolCall.arguments_json);
	const captainCall = await persistModelCall(
		db,
		captainRequest(input.messageText, db.session.session_id),
		"captain",
		[captainGraphToolCall],
	);
	const published = await appendGraphVersion(db, {
		graphVersionId: input.graphVersionId,
		captainCall,
		captainGraphToolCall,
		...(input.teammate ? { teammate: input.teammate } : {}),
		...(input.alsoTeammates ? { alsoTeammates: input.alsoTeammates } : {}),
	});
	const captainStatus = db.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(CAPTAIN_TURN_ID) as { status: string } | undefined;
	if (captainStatus?.status === "queued") {
		startTurn(db, CAPTAIN_TURN_ID, "2026-07-14T02:00:04.250Z");
	} else if (captainStatus?.status !== "running") {
		throw new Error(
			`Captain Graph fixture cannot close Turn from ${captainStatus?.status ?? "missing"}.`,
		);
	}
	terminalizeTurn(db, {
		turn_id: CAPTAIN_TURN_ID,
		status: "completed",
		terminal_at: "2026-07-14T02:00:04.500Z",
	});
	return {
		captainCall,
		captainGraphToolCall,
		graphId: published.graphId,
		graphPreviewId: published.graphPreviewId,
	};
}

export async function withProductionResolverFixture<T>(
	run: (fixture: ProductionResolverFixture) => Promise<T> | T,
	options: ProductionResolverFixtureOptions = {},
): Promise<T> {
	const root = mkdtempSync(
		join(tmpdir(), "nimblings-replay-resolver-production-"),
	);
	let db: SessionDbHandle | undefined;
	try {
		db = await openFixtureDb(root);
		const fixture = await createProductionResolverFixture(
			db,
			async () => {
				if (!db)
					throw new Error("Production resolver fixture DB is unavailable.");
				await closeSessionDb(db);
				db = await openFixtureDb(root);
				return db;
			},
			options,
		);
		return await run(fixture);
	} finally {
		if (db) await closeSessionDb(db);
		rmSync(root, { recursive: true, force: true });
	}
}

export const productionTerminalSourceIds = Object.freeze({
	graphVersionId: "graph_version_terminal_authority_368",
	graphNodeId: "terminal_parent_368",
	main: Object.freeze({
		actorId: "actor_terminal_main_368",
		conversationId: "conversation_terminal_main_368",
		spawnMessageId: "message_terminal_main_368",
		turnId: "turn_terminal_main_368",
		leaseId: "lease_terminal_main_368",
		spawnToolCallId: "call_spawn_terminal_main_368",
		identityToolCallId: "call_terminal_identity_368",
		identityToolId: "tool:test.terminal_identity_368",
		completionToolCallId: "call_terminal_main_complete_368",
		resultText: "Main child terminal source is exact.",
	}),
	sibling: Object.freeze({
		actorId: "actor_terminal_sibling_368",
		conversationId: "conversation_terminal_sibling_368",
		spawnMessageId: "message_terminal_sibling_368",
		turnId: "turn_terminal_sibling_368",
		leaseId: "lease_terminal_sibling_368",
		spawnToolCallId: "call_spawn_terminal_sibling_368",
		completionToolCallId: "call_terminal_sibling_complete_368",
		resultText: "Sibling child terminal source is exact.",
	}),
	parentCompletionToolCallId: "call_terminal_parent_complete_368",
	parentFailureToolCallId: "call_terminal_parent_fail_672",
	parentFailureReason:
		"The parent deliberately stops after consuming both accepted child results.",
	parentAssistantText:
		"Both child results were consumed before the parent completed.",
});

export type ProductionTerminalToolInvocation = Readonly<{
	tool_invocation_id: string;
	source_model_call_id: string | null;
	source_tool_call_item_id: string | null;
	model_tool_call_id: string | null;
	tool_id: string;
	arguments_json: string | null;
	result_item_id: string | null;
	result_item_json: string | null;
	result_json: string | null;
	error_json: string | null;
	operation_status: string;
	outcome: string | null;
}>;

export type ProductionTerminalSourceLedgerRows = ReturnType<
	ReplayLedger["readRowsForExport"]
>;

export type ProductionTerminalSourceProductFixture = Readonly<{
	db: SessionDbHandle;
	scenarioInput: LoadedScenarioInput;
	flowRunId: string;
	parentInitialCall: ProductionPersistedModelCall;
	parentResumeCall: ProductionPersistedModelCall;
	mainFirstCall: ProductionPersistedModelCall;
	mainFinalCall: ProductionPersistedModelCall;
	siblingFinalCall: ProductionPersistedModelCall;
	mainIdentityTool: ProductionTerminalToolInvocation;
	mainTerminalTool: ProductionTerminalToolInvocation;
	siblingTerminalTool: ProductionTerminalToolInvocation;
	parentTerminalTool: ProductionTerminalToolInvocation;
	mainTerminalEventSeq: number;
	siblingTerminalEventSeq: number;
	mainAcceptedEventSeq: number;
	siblingAcceptedEventSeq: number;
	parentResumeEventSeq: number;
}>;

export type ProductionTerminalSourceFixture =
	ProductionTerminalSourceProductFixture &
		Readonly<{
			ledger: ReplayLedger;
			ledgerRowsBeforeReopen: ProductionTerminalSourceLedgerRows;
			ledgerRows: ProductionTerminalSourceLedgerRows;
			ledgerReopened: true;
		}>;

export type ProductionTerminalSourcePendingChildObservation = Readonly<{
	db: SessionDbHandle;
	scenarioInput: LoadedScenarioInput;
	child: "main" | "sibling";
	call: ProductionPersistedModelCall;
}>;

export type ProductionTerminalSourceFixtureOptions = Readonly<{
	parent_terminal?: "complete" | "fail";
	onPendingChildModelCall?: (
		observation: ProductionTerminalSourcePendingChildObservation,
	) => Promise<void> | void;
}>;

export async function withProductionTerminalSourceFixture<T>(
	run: (fixture: ProductionTerminalSourceFixture) => Promise<T> | T,
	options: ProductionTerminalSourceFixtureOptions = {},
): Promise<T> {
	return withProductionTerminalSourceProductFixture(
		"live_sidecar",
		async (fixture, sidecar) => {
			if (!sidecar) {
				throw new Error(
					"Live terminal-source fixture lacks its Replay sidecar.",
				);
			}
			return run(Object.freeze({ ...fixture, ...sidecar }));
		},
		options,
	);
}

export async function withProductionTerminalSourceEmptyLedgerFixture<T>(
	run: (fixture: ProductionTerminalSourceProductFixture) => Promise<T> | T,
): Promise<T> {
	return withProductionTerminalSourceProductFixture(
		"without_sidecar",
		(fixture) => run(fixture),
	);
}

type ProductionTerminalSourceSidecar = Readonly<{
	ledger: ReplayLedger;
	ledgerRowsBeforeReopen: ProductionTerminalSourceLedgerRows;
	ledgerRows: ProductionTerminalSourceLedgerRows;
	ledgerReopened: true;
}>;

async function withProductionTerminalSourceProductFixture<T>(
	mode: "live_sidecar" | "without_sidecar",
	run: (
		fixture: ProductionTerminalSourceProductFixture,
		sidecar: ProductionTerminalSourceSidecar | undefined,
	) => Promise<T> | T,
	options: ProductionTerminalSourceFixtureOptions = {},
): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-terminal-authority-368-"));
	let db: SessionDbHandle | undefined;
	let ledger: ReplayLedger | undefined;
	try {
		const parentTerminal = options.parent_terminal ?? "complete";
		const opened = await openSessionDb({
			session_id: "session_terminal_authority_368",
			project_root: root,
			state_dir: join(root, "state"),
		});
		db = opened.db;
		const scenarioInput = terminalSourceScenarioInput(parentTerminal);
		const ledgerPath = join(root, "replay-ledger.sqlite");
		const ledgerRunId = "run_terminal_authority_live_sidecar_370";
		if (mode === "live_sidecar") {
			ledger = initializeReplayLedger({
				artifact_path: ledgerPath,
				run_id: ledgerRunId,
				scenario_input: scenarioInput,
			});
		}
		await appendCaptainRuntime(db);
		const hostDefinition = hostTeammate(db.session.project_root);
		const captainGraphToolCall = captainGraphCreateToolCall(terminalSourceGraph());
		const captainCall = await persistModelCall(
			db,
			captainRequest(
				"Create the terminal-authority Graph.",
				db.session.session_id,
			),
			"captain",
			[captainGraphToolCall],
		);
		await appendGraphVersion(db, {
			graphVersionId: productionTerminalSourceIds.graphVersionId,
			captainCall,
			captainGraphToolCall,
			teammate: {
				teammateId: HOST_TEAMMATE_ID,
				definitionHash: hostDefinition.definitionHash,
				displayName: hostDefinition.name,
			},
		});
		const clock = createDeterministicClock({
			now: "2026-07-17T09:00:00.001Z",
			step_ms: 1,
		});
		const liveLedger = ledger;
		const normalizedAdapter = liveLedger
			? createReplayModelProviderAdapter({
					mode: "strict",
					ledger: liveLedger,
					scenario_input: scenarioInput,
					product_db: () => opened.db,
				})
			: undefined;
		const pendingObservationErrors: unknown[] = [];
		const liveResolutions = new Map<string, ModelCallChannelResolution>();
		const adapter = normalizedAdapter
			? new TerminalSourceObservationAdapter(
					normalizedAdapter,
					async (observation) => {
						if (
							!liveResolutions.has(observation.call.callContext.model_call_id)
						) {
							liveResolutions.set(
								observation.call.callContext.model_call_id,
								resolveModelCallChannel({
									scenario_input: scenarioInput,
									request: observation.call.request,
									call_context: observation.call.callContext,
									db: opened.db,
								}),
							);
						}
						if (observation.turnOrdinal !== 1) return;
						const child =
							observation.turnId === productionTerminalSourceIds.main.turnId
								? "main"
								: observation.turnId ===
										productionTerminalSourceIds.sibling.turnId
									? "sibling"
									: undefined;
						if (!child) return;
						try {
							await options.onPendingChildModelCall?.({
								db: opened.db,
								scenarioInput,
								child,
								call: observation.call,
							});
						} catch (error) {
							pendingObservationErrors.push(error);
							throw error;
						}
					},
					(error) => pendingObservationErrors.push(error),
				)
			: new TerminalSourceFixtureResponseAdapter(parentTerminal);
		const modelCallPersistenceDecorator =
			normalizedAdapter && liveLedger
				? createReplayPersistenceDecorator({
						ledger: liveLedger,
						product_db: () => opened.db,
						authoring_waits: normalizedAdapter.authoring_waits,
					})
				: undefined;
		const actorIds = [
			productionTerminalSourceIds.main.actorId,
			productionTerminalSourceIds.sibling.actorId,
		];
		const conversationIds = [
			productionTerminalSourceIds.main.conversationId,
			productionTerminalSourceIds.sibling.conversationId,
		];
		const itemIds = [
			productionTerminalSourceIds.main.spawnMessageId,
			productionTerminalSourceIds.sibling.spawnMessageId,
		];
		const turnIds = [
			productionTerminalSourceIds.main.turnId,
			productionTerminalSourceIds.sibling.turnId,
		];
		const fallbackAgentIds = createDeterministicIdSource(
			"terminal-authority-368-agent",
		);
		const services = createAINodeExecutionServices({
			teammateIdleRuntime: noHostProcesses,
			db,
			ids: createDeterministicIdSource("terminal-authority-368-flow"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "deterministic" },
			adapter,
			teammateRegistry: fixtureTeammateRegistry(hostDefinition),
			modelCallPersistenceDecorator,
			agentSpawnIds: {
				next(prefix) {
					if (prefix === "actor") return requiredShift(actorIds, "child actor");
					if (prefix === "conversation") {
						return requiredShift(conversationIds, "child conversation");
					}
					if (prefix === "turn") return requiredShift(turnIds, "child Turn");
					if (prefix === "item") return requiredShift(itemIds, "spawn Item");
					return fallbackAgentIds.next(prefix);
				},
			},
			extraHandlers: [terminalSourceIdentityHandler()],
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: productionTerminalSourceIds.graphVersionId,
			clientCommandId: "command_terminal_authority_368",
			requestedBy: {
				actorId: CAPTAIN_ACTOR_ID,
				conversationId: CAPTAIN_CONVERSATION_ID,
				turnId: CAPTAIN_TURN_ID,
			},
		});
		const parked = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});
		// A scheduler drain may either surface the transient waiting_agent step or
		// finish both deterministic children in the same drain. Exact child
		// terminal/handoff ordering is verified below from normalized Events; the
		// transient scheduler observation is not itself a durable product fact.
		void parked;
		await services.agentRuntime.drainReadyTurns();
		await services.agentRuntime.waitForIdle();
		if (pendingObservationErrors.length !== 0) {
			throw pendingObservationErrors[0];
		}
		const terminal = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
			reason: "after_resume",
		});
		const expectedTerminalStatus =
			parentTerminal === "fail" ? "failed" : "succeeded";
		const storedTerminalStatus =
			terminal.terminalStatus ?? readFlowRunSync(db, started.flowRunId)?.status;
		if (storedTerminalStatus !== expectedTerminalStatus) {
			const state = db.sqlite
				.prepare(
					`SELECT flow.status AS flow_status, node.status AS node_status,
					        node.error_json, turn_row.status AS turn_status
					   FROM flow_runs flow
					   LEFT JOIN node_runs node ON node.flow_run_id=flow.flow_run_id
					   LEFT JOIN turns turn_row ON turn_row.node_run_id=node.node_run_id
					  WHERE flow.flow_run_id=?`,
				)
				.all(started.flowRunId);
			throw new Error(
				`Terminal-authority parent finished as ${String(storedTerminalStatus)} instead of ${expectedTerminalStatus}: ${JSON.stringify({ state, routes: ledger?.readRowsForExport().routes })}.`,
			);
		}

		const parentCalls = adapter.callsForParent();
		const mainCalls = adapter.callsForTurn(
			productionTerminalSourceIds.main.turnId,
		);
		const siblingCalls = adapter.callsForTurn(
			productionTerminalSourceIds.sibling.turnId,
		);
		if (
			parentCalls.length !== 2 ||
			mainCalls.length !== 2 ||
			siblingCalls.length !== 1
		) {
			throw new Error(
				"Terminal-authority runtime did not produce the exact 2/2/1 ModelCall sequence.",
			);
		}
		if (normalizedAdapter) {
			for (const [label, call] of [
				["parent-1", parentCalls[0]!],
				["parent-2", parentCalls[1]!],
				["main-1", mainCalls[0]!],
				["main-2", mainCalls[1]!],
				["sibling-1", siblingCalls[0]!],
			] as const) {
				try {
					const expected = liveResolutions.get(call.callContext.model_call_id);
					if (!expected) {
						throw new Error(
							"Live terminal-source resolution was not observed.",
						);
					}
					revalidateHistoricalModelCallChannel({
						scenario_input: scenarioInput,
						model_call_id: call.callContext.model_call_id,
						operation_id: call.callContext.operation_id,
						expected_resolution: expected,
						db,
					});
				} catch (error) {
					const details =
						error && typeof error === "object" && "details" in error
							? JSON.stringify(error.details)
							: "{}";
					throw new Error(
						`Terminal-source historical ${label} revalidation failed: ${String(error)} ${details}`,
					);
				}
			}
		}
		const flowCount = db.sqlite
			.prepare("SELECT COUNT(*) AS count FROM flow_runs")
			.get() as { count: number };
		if (flowCount.count !== 1) {
			throw new Error(`Expected one FlowRun, got ${flowCount.count}.`);
		}
		const mainIdentityTool = readTerminalSourceTool(
			db,
			productionTerminalSourceIds.main.identityToolCallId,
		);
		const mainTerminalTool = readTerminalSourceTool(
			db,
			productionTerminalSourceIds.main.spawnToolCallId,
		);
		const siblingTerminalTool = readTerminalSourceTool(
			db,
			productionTerminalSourceIds.sibling.spawnToolCallId,
		);
		const parentTerminalTool = readTerminalSourceTool(
			db,
			parentTerminal === "fail"
				? productionTerminalSourceIds.parentFailureToolCallId
				: productionTerminalSourceIds.parentCompletionToolCallId,
		);
		const mainTerminalEventSeq = readChildTerminalEventSeq(
			db,
			productionTerminalSourceIds.main.turnId,
		);
		const siblingTerminalEventSeq = readChildTerminalEventSeq(
			db,
			productionTerminalSourceIds.sibling.turnId,
		);
		const mainAcceptedEventSeq = readAcceptedEventSeq(
			db,
			productionTerminalSourceIds.main.turnId,
		);
		const siblingAcceptedEventSeq = readAcceptedEventSeq(
			db,
			productionTerminalSourceIds.sibling.turnId,
		);
		const mainSpawnTerminalEventSeq = readSpawnTerminalEventSeq(
			db,
			productionTerminalSourceIds.main.turnId,
		);
		const siblingSpawnTerminalEventSeq = readSpawnTerminalEventSeq(
			db,
			productionTerminalSourceIds.sibling.turnId,
		);
		const parentResumeEventSeq = readModelStartedEventSeq(
			db,
			parentCalls[1]!.callContext.model_call_id,
		);
		if (
			mainTerminalEventSeq >= parentResumeEventSeq ||
			siblingTerminalEventSeq >= parentResumeEventSeq ||
			mainAcceptedEventSeq >= parentResumeEventSeq ||
			siblingAcceptedEventSeq >= parentResumeEventSeq ||
			mainSpawnTerminalEventSeq >= parentResumeEventSeq ||
			siblingSpawnTerminalEventSeq >= parentResumeEventSeq
		) {
			throw new Error(
				"Parent resumed before both child Turns, accepted Tool results, and spawn Tools were terminal.",
			);
		}
		const fixture: ProductionTerminalSourceProductFixture = Object.freeze({
			db,
			scenarioInput,
			flowRunId: started.flowRunId,
			parentInitialCall: parentCalls[0]!,
			parentResumeCall: parentCalls[1]!,
			mainFirstCall: mainCalls[0]!,
			mainFinalCall: mainCalls[1]!,
			siblingFinalCall: siblingCalls[0]!,
			mainIdentityTool,
			mainTerminalTool,
			siblingTerminalTool,
			parentTerminalTool,
			mainTerminalEventSeq,
			siblingTerminalEventSeq,
			mainAcceptedEventSeq,
			siblingAcceptedEventSeq,
			parentResumeEventSeq,
		});
		if (mode === "without_sidecar") return await run(fixture, undefined);
		if (!ledger) {
			throw new Error(
				"Live terminal-source execution lost its Replay sidecar.",
			);
		}
		let ledgerRowsBeforeReopen: ProductionTerminalSourceLedgerRows;
		try {
			ledgerRowsBeforeReopen = ledger.readRowsForExport();
		} catch (error) {
			if (error instanceof ReplayLedgerError) {
				throw new Error(
					`Terminal-source sidecar export failed ${error.code}: ${JSON.stringify(error.details)}`,
				);
			}
			throw error;
		}
		ledger.close();
		ledger = openReplayLedger({
			artifact_path: ledgerPath,
			run_id: ledgerRunId,
			product_db: db,
		});
		const ledgerRows = ledger.readRowsForExport();
		if (JSON.stringify(ledgerRows) !== JSON.stringify(ledgerRowsBeforeReopen)) {
			throw new Error(
				"Reopened terminal-source sidecar differs from its live durable rows.",
			);
		}
		return await run(
			fixture,
			Object.freeze({
				ledger,
				ledgerRowsBeforeReopen,
				ledgerRows,
				ledgerReopened: true as const,
			}),
		);
	} finally {
		ledger?.close();
		if (db) await closeSessionDb(db);
		rmSync(root, { recursive: true, force: true });
	}
}


class TerminalSourceObservationAdapter implements ModelProviderAdapter {
	readonly id: string;
	private readonly calls: ProductionPersistedModelCall[] = [];
	private parentActorId: string | undefined;

	constructor(
		private readonly delegate: ModelProviderAdapter,
		private readonly beforeDelegate?: (
			observation: Readonly<{
				call: ProductionPersistedModelCall;
				actorOrdinal: number;
				turnOrdinal: number;
				turnId: string | undefined;
			}>,
		) => Promise<void> | void,
		private readonly onDelegateError?: (error: unknown) => void,
	) {
		this.id = delegate.id;
	}

	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.delegate.capabilities(selection);
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (!input.call_context) {
			throw new Error(
				"Terminal-authority observer lacks durable ModelCall ids.",
			);
		}
		const actorId = input.request.provenance.actor_id;
		const turnId = input.request.provenance.turn_id;
		const actorOrdinal = this.callsForActor(actorId).length + 1;
		const turnOrdinal = turnId ? this.callsForTurn(turnId).length + 1 : 1;
		const isParent =
			this.calls.length === 0 || actorId === this.parentActorId;
		if (this.calls.length === 0) this.parentActorId = actorId;
		const parentOrdinal = this.callsForParent().length + 1;
		const call = Object.freeze({
			request: input.request,
			callContext: input.call_context,
		});
		this.calls.push(call);

		if (isParent && parentOrdinal === 1) {
			// The normalized adapter owns the first parent response selection.
		} else if (isParent && parentOrdinal === 2) {
			assertRequestContains(
				input.request,
				productionTerminalSourceIds.main.resultText,
				"accepted main child result",
			);
			assertRequestContains(
				input.request,
				productionTerminalSourceIds.sibling.resultText,
				"accepted sibling child result",
			);
		} else if (
			turnId === productionTerminalSourceIds.main.turnId &&
			turnOrdinal === 1
		) {
			// The first main-child request is observed without choosing its response.
		} else if (
			turnId === productionTerminalSourceIds.main.turnId &&
			turnOrdinal === 2
		) {
			assertRequestContains(
				input.request,
				"Identity verified for main-child.",
				"typed identity ToolInvocation result",
			);
		} else if (
			turnId !== productionTerminalSourceIds.sibling.turnId ||
			turnOrdinal !== 1
		) {
			throw new Error(
				`Unexpected terminal-authority ModelCall actor=${String(actorId)} turn=${String(turnId)} ordinal=${actorOrdinal}/${turnOrdinal}.`,
			);
		}
		await this.beforeDelegate?.({
			call,
			actorOrdinal,
			turnOrdinal,
			turnId,
		});

		try {
			for await (const event of this.delegate.stream(input)) yield event;
		} catch (error) {
			this.onDelegateError?.(error);
			throw error;
		}
	}

	callsForActor(actorId: string | undefined): ProductionPersistedModelCall[] {
		return this.calls.filter(
			(call) => call.request.provenance.actor_id === actorId,
		);
	}

	callsForTurn(turnId: string): ProductionPersistedModelCall[] {
		return this.calls.filter(
			(call) => call.request.provenance.turn_id === turnId,
		);
	}

	callsForParent(): ProductionPersistedModelCall[] {
		return this.calls.filter(
			(call) => call.request.provenance.actor_id === this.parentActorId,
		);
	}
}

class TerminalSourceFixtureResponseAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly calls: ProductionPersistedModelCall[] = [];
	private parentActorId: string | undefined;

	constructor(private readonly parentTerminal: "complete" | "fail") {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (!input.call_context) {
			throw new Error(
				"Terminal-authority adapter lacks durable ModelCall ids.",
			);
		}
		const call: ProductionPersistedModelCall = Object.freeze({
			request: input.request,
			callContext: input.call_context,
		});
		const actorId = input.request.provenance.actor_id;
		const turnId = input.request.provenance.turn_id;
		const actorOrdinal = this.callsForActor(actorId).length + 1;
		const turnOrdinal = turnId ? this.callsForTurn(turnId).length + 1 : 1;
		const isParent =
			this.calls.length === 0 || actorId === this.parentActorId;
		if (this.calls.length === 0) this.parentActorId = actorId;
		const parentOrdinal = this.callsForParent().length + 1;
		this.calls.push(call);

		let toolCalls: ModelToolCall[];
		let assistantText: string | undefined;
		if (isParent && parentOrdinal === 1) {
			toolCalls = [
				terminalSourceSpawnToolCall("main"),
				terminalSourceSpawnToolCall("sibling"),
			];
		} else if (isParent && parentOrdinal === 2) {
			assertRequestContains(
				input.request,
				productionTerminalSourceIds.main.resultText,
				"accepted main child result",
			);
			assertRequestContains(
				input.request,
				productionTerminalSourceIds.sibling.resultText,
				"accepted sibling child result",
			);
			toolCalls =
				this.parentTerminal === "fail"
					? [
							{
								tool_call_id:
									productionTerminalSourceIds.parentFailureToolCallId,
								tool_id: "tool:ai_node.fail",
								arguments_json: {
									reason: productionTerminalSourceIds.parentFailureReason,
								},
							},
						]
					: [
							{
								tool_call_id:
									productionTerminalSourceIds.parentCompletionToolCallId,
								tool_id: "tool:ai_node.complete",
								arguments_json: {
									text: "Parent consumed both accepted child results.",
								},
							},
						];
		} else if (
			turnId === productionTerminalSourceIds.main.turnId &&
			turnOrdinal === 1
		) {
			toolCalls = [
				{
					tool_call_id: productionTerminalSourceIds.main.identityToolCallId,
					tool_id: productionTerminalSourceIds.main.identityToolId,
					arguments_json: { value: "main-child" },
				},
			];
		} else if (
			turnId === productionTerminalSourceIds.main.turnId &&
			turnOrdinal === 2
		) {
			assertRequestContains(
				input.request,
				"Identity verified for main-child.",
				"typed identity ToolInvocation result",
			);
			toolCalls = [];
			assistantText = productionTerminalSourceIds.main.resultText;
		} else if (
			turnId === productionTerminalSourceIds.sibling.turnId &&
			turnOrdinal === 1
		) {
			toolCalls = [];
			assistantText = productionTerminalSourceIds.sibling.resultText;
		} else {
			throw new Error(
				`Unexpected terminal-authority ModelCall actor=${String(actorId)} turn=${String(turnId)} ordinal=${actorOrdinal}/${turnOrdinal}.`,
			);
		}
		if (assistantText) yield { kind: "text_delta", text: assistantText };
		for (const toolCall of toolCalls) {
			yield { kind: "tool_call_completed", tool_call: toolCall };
		}
		yield {
			kind: "completed",
			response: {
				status: "completed",
				stop_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
			},
		};
	}

	callsForActor(actorId: string | undefined): ProductionPersistedModelCall[] {
		return this.calls.filter(
			(call) => call.request.provenance.actor_id === actorId,
		);
	}

	callsForTurn(turnId: string): ProductionPersistedModelCall[] {
		return this.calls.filter(
			(call) => call.request.provenance.turn_id === turnId,
		);
	}

	callsForParent(): ProductionPersistedModelCall[] {
		return this.calls.filter(
			(call) => call.request.provenance.actor_id === this.parentActorId,
		);
	}
}

function terminalSourceIdentityHandler(): ToolHandler {
	return {
		spec: {
			tool_id: productionTerminalSourceIds.main.identityToolId,
			display_name: "Terminal authority identity",
			description: "Returns an exact typed child identity result.",
			input_schema: {
				type: "object",
				required: ["value"],
				properties: { value: { type: "string" } },
				additionalProperties: false,
			},
			kind: "builtin",
			mutating: false,
			spec_hash: "terminal_authority_identity_368_v1",
			source: { component: "tools", ref: "terminal-authority-identity-368" },
			annotations: { read_only: true, mutating: false },
		},
		execute(input) {
			const value =
				input && typeof input === "object" && "value" in input
					? String(input.value)
					: "";
			return {
				ok: true,
				summary: `Identity verified for ${value}.`,
				modelText: `Identity verified for ${value}.`,
				structured: { kind: "terminal_source_identity", value },
			};
		},
	};
}

function terminalSourceSpawnToolCall(child: "main" | "sibling"): ModelToolCall {
	const identity = productionTerminalSourceIds[child];
	return {
		tool_call_id: identity.spawnToolCallId,
		tool_id: "tool:agent.spawn",
		arguments_json: {
			prompt: `Execute the ${child} terminal-authority child.`,
			target: { kind: "new" },
		},
	};
}

function terminalSourceGraph() {
	return createGraphFixtureBuilder({
		contract: { teammate_refs: [{ teammateId: HOST_TEAMMATE_ID }] },
	})
		.start("start_1")
		.aiNode(productionTerminalSourceIds.graphNodeId, {
			context_mode: "fresh",
			initial_prompt:
				"Delegate two terminal-authority children and finish from both results.",
			teammate_ref: { teammateId: HOST_TEAMMATE_ID },
		})
		.end("end_1")
		.edge(
			"start_terminal_parent_368", "start_1", productionTerminalSourceIds.graphNodeId,
		)
		.edge(
			"terminal_parent_end_368", productionTerminalSourceIds.graphNodeId, "end_1",
		)
		.build();
}

function terminalSourceScenarioInput(
	parentTerminal: "complete" | "fail" = "complete",
): LoadedScenarioInput {
	const response = (
		entryId: string,
		channelId: string,
		callOrdinal: number,
		toolCalls: readonly ModelToolCall[],
		content: string | null = null,
	) => ({
		entry_id: entryId,
		channel_id: channelId,
		turn_ordinal: 1,
		call_ordinal: callOrdinal,
		kind: "model_response",
		role: "assistant",
		content,
		tool_calls: toolCalls,
	});
	const entries = [
		{
			entry_id: "message-terminal-authority-captain-368",
			channel_id: "captain",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: "Run the exact terminal-authority product fixture.",
		},
		{
			entry_id: "response-terminal-authority-captain-368",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [captainGraphCreateToolCall(terminalSourceGraph())],
		},
		response("response-terminal-parent-1-368", "terminal-parent", 1, [
			terminalSourceSpawnToolCall("main"),
			terminalSourceSpawnToolCall("sibling"),
		]),
		response("response-terminal-main-1-368", "terminal-main", 1, [
			{
				tool_call_id: productionTerminalSourceIds.main.identityToolCallId,
				tool_id: productionTerminalSourceIds.main.identityToolId,
				arguments_json: { value: "main-child" },
			},
		]),
		response(
			"response-terminal-main-2-368",
			"terminal-main",
			2,
			[],
			productionTerminalSourceIds.main.resultText,
		),
		response(
			"response-terminal-sibling-1-368",
			"terminal-sibling",
			1,
			[],
			productionTerminalSourceIds.sibling.resultText,
		),
		response(
			"response-terminal-parent-2-368",
			"terminal-parent",
			2,
			parentTerminal === "fail"
				? [
						{
							tool_call_id: productionTerminalSourceIds.parentFailureToolCallId,
							tool_id: "tool:ai_node.fail",
							arguments_json: {
								reason: productionTerminalSourceIds.parentFailureReason,
							},
						},
					]
				: [
						{
							tool_call_id:
								productionTerminalSourceIds.parentCompletionToolCallId,
							tool_id: "tool:ai_node.complete",
							arguments_json: {
								text: "Parent consumed both accepted child results.",
							},
						},
					],
			parentTerminal === "fail"
				? null
				: productionTerminalSourceIds.parentAssistantText,
		),
	];
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "Exact terminal authority product fixture",
			description: "Proves exact child ModelCall and ToolInvocation authority.",
			classification: "large_visual_scenario",
			input_state: "authoring",
			workspace: { seed_files: [] },
			graph_bindings: [captainGraphBinding()],
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{
					actor_key: "terminal-parent",
					expected_kind: "teammate",
					teammate_id: HOST_TEAMMATE_ID,
				},
				{ actor_key: "terminal-main", expected_kind: "nimbling" },
				{ actor_key: "terminal-sibling", expected_kind: "nimbling" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				{
					channel_id: "terminal-parent",
					kind: "graph_ai_node",
					actor_key: "terminal-parent",
					graph_binding_id: CAPTAIN_GRAPH_BINDING_ID,
					graph_node_id: productionTerminalSourceIds.graphNodeId,
					expected_actor_kind: "teammate",
					expected_teammate_id: HOST_TEAMMATE_ID,
				},
				{
					channel_id: "terminal-main",
					kind: "spawned_agent",
					actor_key: "terminal-main",
					parent_channel_id: "terminal-parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: productionTerminalSourceIds.main.spawnToolCallId,
				},
				{
					channel_id: "terminal-sibling",
					kind: "spawned_agent",
					actor_key: "terminal-sibling",
					parent_channel_id: "terminal-parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id:
						productionTerminalSourceIds.sibling.spawnToolCallId,
				},
			],
			actions: [
				{
					action_id: "terminal-authority-session-368",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "Exact terminal authority fixture" },
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
				{
					action_id: "terminal-authority-captain-turn-368",
					kind: "captain.prompt.submit",
					message_entry_id: "message-terminal-authority-captain-368",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: { required_story: ["exact terminal authority"] },
		}),
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}


function readTerminalSourceTool(
	db: SessionDbHandle,
	modelToolCallId: string,
): ProductionTerminalToolInvocation {
	const rows = db.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id,
			       tool.source_model_call_id,
			       tool.source_tool_call_item_id,
			       json_extract(source_item.json_body, '$.model_tool_call_id') AS model_tool_call_id,
			       tool.tool_id,
			       json_extract(source_item.json_body, '$.arguments_json') AS arguments_json,
			       tool.result_item_id,
			       result_item.json_body AS result_item_json,
			       tool.result_json,
			       tool.error_json,
			       operation.operation_status,
			       operation.outcome
			FROM tool_invocations tool
			JOIN operations operation
			  ON operation.operation_id = tool.tool_invocation_id
			JOIN conversation_items source_item
			  ON source_item.item_id = tool.source_tool_call_item_id
			LEFT JOIN conversation_items result_item
			  ON result_item.item_id = tool.result_item_id
			WHERE json_extract(source_item.json_body, '$.model_tool_call_id') = ?
		`)
		.all(modelToolCallId) as ProductionTerminalToolInvocation[];
	if (rows.length !== 1) {
		throw new Error(`Expected one ToolInvocation for ${modelToolCallId}.`);
	}
	return Object.freeze(rows[0]!);
}

function readAcceptedEventSeq(
	db: SessionDbHandle,
	childTurnId: string,
): number {
	const rows = db.sqlite
		.prepare(`
			SELECT event.event_seq
			FROM agent_spawns spawn
			JOIN tool_invocations tool
			  ON tool.tool_invocation_id = spawn.agent_spawn_id
			JOIN events event
			  ON event.subject_kind = 'conversation_item'
			 AND event.subject_id = tool.result_item_id
			 AND event.event_type = 'conversation_item.published'
			WHERE spawn.child_turn_id = ?
		`)
		.all(childTurnId) as Array<{ event_seq: number }>;
	if (rows.length !== 1) {
		throw new Error(`Expected one accepted handoff for ${childTurnId}.`);
	}
	return rows[0]!.event_seq;
}

function readSpawnTerminalEventSeq(
	db: SessionDbHandle,
	childTurnId: string,
): number {
	const rows = db.sqlite
		.prepare(`
			SELECT event.event_seq
			FROM agent_spawns spawn
			JOIN events event
			  ON event.operation_id = spawn.agent_spawn_id
			 AND event.event_type = 'operation.terminal'
			WHERE spawn.child_turn_id = ?
		`)
		.all(childTurnId) as Array<{ event_seq: number }>;
	if (rows.length !== 1) {
		throw new Error(`Expected one terminal spawn Tool for ${childTurnId}.`);
	}
	return rows[0]!.event_seq;
}

function readChildTerminalEventSeq(
	db: SessionDbHandle,
	childTurnId: string,
): number {
	const rows = db.sqlite
		.prepare(
			`SELECT event_seq
			   FROM events
			  WHERE event_type = 'turn.terminal'
			    AND subject_kind = 'turn'
			    AND subject_id = ?
			    AND json_extract(payload_json, '$.status') = 'completed'`,
		)
		.all(childTurnId) as Array<{ event_seq: number }>;
	if (rows.length !== 1) {
		throw new Error(
			`Expected one completed child terminal for ${childTurnId}.`,
		);
	}
	return rows[0]!.event_seq;
}

function readModelStartedEventSeq(
	db: SessionDbHandle,
	modelCallId: string,
): number {
	const row = db.sqlite
		.prepare(
			`SELECT event_seq AS created_event_seq
			   FROM events
			  WHERE operation_id = ? AND event_type = 'operation.starting'`,
		)
		.get(modelCallId) as { created_event_seq: number } | undefined;
	if (!row) throw new Error(`Missing ModelCall ${modelCallId}.`);
	return row.created_event_seq;
}

function assertRequestContains(
	request: ModelRequest,
	expected: string,
	label: string,
): void {
	if (!JSON.stringify(request).includes(expected)) {
		throw new Error(
			`Terminal-authority request lacks its ${label}: ${JSON.stringify(request.input)}.`,
		);
	}
}

function requiredShift(values: string[], label: string): string {
	const value = values.shift();
	if (!value)
		throw new Error(`Terminal-authority fixture exhausted ${label} ids.`);
	return value;
}

function reviewerTeammate(projectRoot: string): TeammateDefinition {
	const definition: Omit<TeammateDefinition, "definitionHash"> = {
		schemaVersion: 1,
		id: REVIEWER_TEAMMATE_ID,
		name: "Reviewer",
		description: "Reviews exact durable lineage.",
		prompt: "Review the actual runtime lineage with exact evidence.",
		model: TEAMMATE_MODEL_ID,
		reasoningEffort: "high",
		maxTurns: 4,
		sourcePath: join(
			projectRoot,
			".nimblings",
			"teammates",
			`${REVIEWER_TEAMMATE_ID}.md`,
		),
		projectRelativePath: `.nimblings/teammates/${REVIEWER_TEAMMATE_ID}.md`,
	};
	return {
		...definition,
		definitionHash: computeTeammateDefinitionHash(definition),
	};
}

function hostTeammate(projectRoot: string): TeammateDefinition {
	const definition: Omit<TeammateDefinition, "definitionHash"> = {
		schemaVersion: 1,
		id: HOST_TEAMMATE_ID,
		name: "Resolver host",
		description: "Owns the Graph AINode that delegates to child Agents.",
		prompt: "Resolve and delegate the exact durable runtime lineage.",
		model: HOST_MODEL_ID,
		reasoningEffort: "high",
		maxTurns: 4,
		sourcePath: join(
			projectRoot,
			".nimblings",
			"teammates",
			`${HOST_TEAMMATE_ID}.md`,
		),
		projectRelativePath: `.nimblings/teammates/${HOST_TEAMMATE_ID}.md`,
	};
	return {
		...definition,
		definitionHash: computeTeammateDefinitionHash(definition),
	};
}

function fixtureTeammateRegistry(
	teammate: TeammateDefinition,
	onGet?: () => Promise<void> | void,
): TeammateRegistry {
	const snapshot = (projectRoot: string): TeammateRegistrySnapshot => ({
		projectRoot,
		teammateRoot: join(projectRoot, ".nimblings", "teammates"),
		teammates: [teammate],
		byId: new Map([[teammate.id, teammate]]),
		diagnostics: [],
		snapshotHash: `snapshot_${teammate.definitionHash}`,
		loadedAt: "2026-07-14T02:00:00.000Z",
	});
	return {
		async load(projectRoot) {
			return snapshot(projectRoot);
		},
		async refresh(input) {
			return snapshot(input.projectRoot);
		},
		async list() {
			return [teammate];
		},
		async get(ignoredProjectRoot, id) {
			await onGet?.();
			return id === teammate.id ? teammate : null;
		},
		async resolveRefs(input) {
			const missing = input.refs.filter(
				(ref) => ref.teammateId !== teammate.id,
			);
			return missing.length
				? {
						ok: false as const,
						diagnostics: missing.map((ref) => ({
							code: "teammate.ref.not_found",
							message: `Teammate not found: ${ref.teammateId}`,
							teammate_id: ref.teammateId,
						})),
					}
				: {
						ok: true as const,
						refs: input.refs.map(() => ({
							teammateId: teammate.id,
							definitionHash: teammate.definitionHash,
							displayName: teammate.name,
						})),
						diagnostics: [],
					};
		},
		async create() {
			throw new Error("Fixture registry is read-only.");
		},
		async update() {
			throw new Error("Fixture registry is read-only.");
		},
		async delete() {
			throw new Error("Fixture registry is read-only.");
		},
	};
}

async function createProductionResolverFixture(
	db: SessionDbHandle,
	reopenDb: () => Promise<SessionDbHandle>,
	options: ProductionResolverFixtureOptions,
): Promise<ProductionResolverFixture> {
	const hostDefinition = hostTeammate(db.session.project_root);
	const reviewerGraphDefinition = reviewerTeammate(db.session.project_root);
	const alsoBound = options.alsoBoundTeammates?.(db.session.project_root) ?? [];
	const captainGraph = await persistCaptainGraphCreateVersionFixture(db, {
		graphVersionId: PARENT_GRAPH_VERSION_ID,
		captainGraphToolCall: captainGraphCreateToolCall(scenarioDraftGraph(alsoBound.map((definition) => definition.id))),
		teammate: {
			teammateId: HOST_TEAMMATE_ID,
			definitionHash: hostDefinition.definitionHash,
			displayName: hostDefinition.name,
		},
		alsoTeammates: [
			{
				teammateId: REVIEWER_TEAMMATE_ID,
				definitionHash: reviewerGraphDefinition.definitionHash,
				displayName: reviewerGraphDefinition.name,
			},
			...alsoBound.map((definition) => ({
				teammateId: definition.id,
				definitionHash: definition.definitionHash,
				displayName: definition.name,
			})),
		],
	});
	const { captainCall, captainGraphToolCall } = captainGraph;
	const { effectivePolicy: parentPolicy } = await appendGraphRuntimeTurn(db, {
		actorId: HOST_GRAPH_ACTOR_ID,
		teammateId: HOST_TEAMMATE_ID,
		conversationId: PARENT_GRAPH_CONVERSATION_ID,
		graphVersionId: PARENT_GRAPH_VERSION_ID,
		flowRunId: PARENT_FLOW_RUN_ID,
		nodeRunId: PARENT_NODE_RUN_ID,
		graphNodeId: PARENT_GRAPH_NODE_ID,
		turnId: PARENT_TURN_ID,
	});
	const spawnKeys: SpawnFixtureKey[] = [
		"childA",
		"childB",
		"existing",
		"reviewerOrigin",
	];
	const reuseKeys: SpawnFixtureKey[] = ["existingReuse", "reviewerReuse"];
	const toolCalls = spawnKeys.map((key) => productionSpawnIds[key].toolCallId);
	const declaredToolCalls = [...spawnKeys, ...reuseKeys].map(
		(key) => productionSpawnIds[key].toolCallId,
	);
	const parentRequest = graphRequest({
		actorId: HOST_GRAPH_ACTOR_ID,
		conversationId: PARENT_GRAPH_CONVERSATION_ID,
		turnId: PARENT_TURN_ID,
		graphVersionId: PARENT_GRAPH_VERSION_ID,
		flowRunId: PARENT_FLOW_RUN_ID,
		nodeRunId: PARENT_NODE_RUN_ID,
		graphNodeId: PARENT_GRAPH_NODE_ID,
		modelId: HOST_MODEL_ID,
		label: "spawn parent",
	});
	parentRequest.tools = [
		{
			id: "tool:agent.spawn",
			description: "Start or reuse an exact production fixture Agent.",
			kind: "agent",
			input_schema: { type: "object" },
		},
	];
	const parentCall = await persistModelCall(
		db,
		parentRequest,
		"parent",
		toolCalls,
	);
	await appendExistingActor(db);

	let activeSpawnKey: SpawnFixtureKey | undefined;
	let interleavedReviewerOriginCall: ProductionPersistedModelCall | undefined;
	const reviewerDefinition = reviewerTeammate(db.session.project_root);
	const registry = fixtureTeammateRegistry(reviewerDefinition, async () => {
		if (
			!options.interleaveReviewerOriginMissingBeforeReviewerWaitingCapture ||
			activeSpawnKey !== "reviewerWaiting" ||
			interleavedReviewerOriginCall
		) {
			return;
		}
		interleavedReviewerOriginCall = await persistStartingReviewerOriginCall(db);
	});
	let fixtureNow = "2026-07-14T02:00:20.000Z";
	const failedTurnSources = new Map<
		string,
		Readonly<{ model_call_id: string; operation_id: string }>
	>();
	const agentIdQueues = {
		actor: [
			productionSpawnIds.childA.actorId,
			productionSpawnIds.childB.actorId,
			productionSpawnIds.reviewerOrigin.actorId,
		],
		conversation: [
			productionSpawnIds.childA.conversationId,
			productionSpawnIds.childB.conversationId,
			productionSpawnIds.reviewerOrigin.conversationId,
		],
		turn: spawnKeys.map((key) => productionSpawnIds[key].turnId),
		item: spawnKeys.map(
			(key) => productionSpawnIds[key].spawnInputMessageId,
		),
	};
	const fallbackAgentIds = createDeterministicIdSource("resolver-agent");
	const invocationService = createRuntimeToolInvocationService({
		db,
		teammateRegistry: registry,
		now: () => fixtureNow,
		agentIds: {
			next(prefix) {
				if (prefix in agentIdQueues) {
					const queue = agentIdQueues[
						prefix as keyof typeof agentIdQueues
					];
					const value = queue.shift();
					if (!value) {
						throw new Error(`Production fixture exhausted ${prefix} ids.`);
					}
					return value;
				}
				return fallbackAgentIds.next(prefix);
			},
		},
	});
	fixtureNow = "2026-07-14T02:00:20.000Z";
	const executions = await invocationService.invokeModelToolCallBatch(
		spawnKeys.map((key) => {
		const identity = productionSpawnIds[key];
		return {
			tool_call: {
				tool_call_id: identity.toolCallId,
				tool_id: "tool:agent.spawn",
				arguments_json: productionSpawnToolInput(key),
			},
			surface: "ai_node_tool_call",
			provenance: {
				...parentCall.request.provenance,
				model_call_id: parentCall.callContext.model_call_id,
			},
			effectivePolicy: parentPolicy,
			tool_invocation_id: identity.toolInvocationId,
			operation_id: identity.toolInvocationId,
		};
		}),
	);
	for (const [index, execution] of executions.entries()) {
		const key = spawnKeys[index]!;
		if (!execution.result.ok) {
			throw new Error(
				`Production ToolInvocation ${key} failed: ${JSON.stringify(execution.result)}`,
			);
		}
	}
	activeSpawnKey = undefined;
	for (const [index, key] of spawnKeys.entries()) {
		startTurn(
			db,
			productionSpawnIds[key].turnId,
			`2026-07-14T02:00:${String(21 + index).padStart(2, "0")}.000Z`,
		);
	}
	await appendProductionPolicyEvaluation(db, {
		flowRunId: PARENT_FLOW_RUN_ID,
		nodeRunId: PARENT_NODE_RUN_ID,
		graphNodeId: PARENT_GRAPH_NODE_ID,
		turnId: PARENT_TURN_ID,
		phase: "later",
		occurredAt: "2026-07-14T02:00:25.000Z",
	});

	// Persist sibling B before sibling A to make arrival order visibly irrelevant.
	const childBCall = await persistSpawnedCall(
		db,
		productionSpawnIds.childB,
		"child_b",
	);
	const childACall = await persistSpawnedCall(
		db,
		productionSpawnIds.childA,
		"child_a",
	);
	const existingCall = await persistSpawnedCall(
		db,
		productionSpawnIds.existing,
		"existing",
	);
	const reviewerOriginCall =
		interleavedReviewerOriginCall ??
		(await persistSpawnedCall(
			db,
			productionSpawnIds.reviewerOrigin,
			"reviewer_origin",
			TEAMMATE_MODEL_ID,
		));

	const scenarioInput = scenarioWithDeclaredRoutes(
		declaredToolCalls,
		"authoring",
	);
	const undeclaredAuthoringInput = scenarioWithoutSpawnedRoutes(
		declaredToolCalls,
		"authoring",
	);
	const undeclaredStrictInput = scenarioWithoutSpawnedRoutes(
		declaredToolCalls,
		"strict_ready",
	);
	const persistAdditionalCaptainCall = () =>
		persistModelCall(
			db,
			captainRequest("Create an additional durable Captain ModelCall."),
			"captain_additional",
			[],
		);

	let existingReuseCall: ProductionPersistedModelCall | undefined;
	let reviewerReuseCall: ProductionPersistedModelCall | undefined;
	let reuseParentCall: ProductionPersistedModelCall | undefined;
	let teammateGraphCall: ProductionPersistedModelCall | undefined;
	let existingPredecessorOutcome: ProductTerminalOutcome | undefined;
	let reviewerPredecessorOutcome: ProductTerminalOutcome | undefined;
	const terminalizeProductSpawnTurn = async (
		identity: SpawnIdentity,
		occurredAt: string,
		outcome: ProductTerminalOutcome,
	) => {
		fixtureNow = occurredAt;
		const child = db.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(identity.turnId) as { status: string } | undefined;
		if (child?.status === "queued") {
			startTurn(db, identity.turnId, occurredAt);
		} else if (child?.status.startsWith("waiting_")) {
			throw new Error(
				`Initial child Turn ${identity.turnId} still owns an unsettled ${child.status} dependency.`,
			);
		}
		if (outcome === "completed") {
			completeAgentChildRound(db, {
				agent_spawn_id: identity.toolInvocationId,
				child_turn_id: identity.turnId,
				result: {
					kind: "agent.result",
					text:
						identity === productionSpawnIds.childA
							? productionChildSequence.terminalArguments.text
							: productionSpawnResponseText(identity.toolCallId),
					child_actor_id: identity.actorId,
					child_turn_id: identity.turnId,
				},
				result_item_id: `${identity.spawnInputMessageId}_result`,
				terminal_at: occurredAt,
			});
			return;
		}
		const source = failedTurnSources.get(identity.turnId);
		failAgentChildRound(db, {
			agent_spawn_id: identity.toolInvocationId,
			child_turn_id: identity.turnId,
			error: {
				code: source ? "RESPONSE_MISSING" : "deterministic_fixture_failure",
				message: source
					? "The exact second child response is intentionally missing."
					: "Deterministic normalized Agent child failure.",
				retryable: false,
				...(source ? { source } : {}),
			},
			result_item_id: `${identity.spawnInputMessageId}_result`,
			terminal_at: occurredAt,
		});
	};
	let parentResumedAfterInitialChildren = false;
	const resumeParentAfterInitialChildren = async (
		outcome: ProductTerminalOutcome = "completed",
	) => {
		if (!parentResumedAfterInitialChildren) {
			for (const [identity, occurredAt] of [
				[productionSpawnIds.childA, "2026-07-14T02:00:34.000Z"],
				[productionSpawnIds.childB, "2026-07-14T02:00:35.000Z"],
				[productionSpawnIds.existing, "2026-07-14T02:00:36.000Z"],
				[productionSpawnIds.reviewerOrigin, "2026-07-14T02:00:37.000Z"],
			] as const) {
				const row = db.sqlite
					.prepare("SELECT status FROM turns WHERE turn_id = ?")
					.get(identity.turnId) as { status: string } | undefined;
				if (!row) {
					throw new Error(`Initial child Turn ${identity.turnId} is missing.`);
				}
				if (
					!["completed", "failed", "cancelled", "interrupted"].includes(
						row.status,
					)
				) {
					await terminalizeProductSpawnTurn(identity, occurredAt, outcome);
				}
			}
		}
		const parent = db.sqlite
			.prepare(`SELECT turn.status AS turn_status, node.status AS node_status
				FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
				WHERE turn.turn_id=?`)
			.get(PARENT_TURN_ID) as
			| { turn_status: string; node_status: string }
			| undefined;
		if (!parent) throw new Error("Parent Graph Turn is missing after child settlement.");
		if (parent.node_status === "ready") {
			startNodeRun(db, PARENT_NODE_RUN_ID, "2026-07-14T02:00:37.500Z");
		} else if (parent.node_status !== "running") {
			throw new Error(`Parent NodeRun cannot resume from ${parent.node_status}.`);
		}
		if (parent.turn_status === "queued") {
			startTurn(db, PARENT_TURN_ID, "2026-07-14T02:00:37.750Z");
		} else if (parent.turn_status !== "running") {
			throw new Error(`Parent Turn cannot resume from ${parent.turn_status}.`);
		}
		parentResumedAfterInitialChildren = true;
	};
	const ensureReuseCalls = async (input: {
		requested: "existing" | "reviewer";
		predecessorOutcome: ProductTerminalOutcome;
	}) => {
		if (existingReuseCall && reviewerReuseCall) return;
		const requestedExisting = input.requested === "existing";
		const existingOutcome = requestedExisting
			? input.predecessorOutcome
			: "failed";
		const reviewerOutcome = requestedExisting
			? "failed"
			: input.predecessorOutcome;
		for (const [identity, occurredAt, outcome] of [
			[
				productionSpawnIds.existing,
				"2026-07-14T02:00:36.000Z",
				existingOutcome,
			],
			[
				productionSpawnIds.reviewerOrigin,
				"2026-07-14T02:00:37.000Z",
				reviewerOutcome,
			],
		] as const) {
			const row = db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id = ?")
				.get(identity.turnId) as { status: string } | undefined;
			if (!row) throw new Error(`Initial child Turn ${identity.turnId} is missing.`);
			if (!["completed", "failed", "cancelled", "interrupted"].includes(row.status)) {
				await terminalizeProductSpawnTurn(identity, occurredAt, outcome);
			}
		}
		existingPredecessorOutcome = existingOutcome;
		reviewerPredecessorOutcome = reviewerOutcome;
		await resumeParentAfterInitialChildren("completed");

		const reuseToolCalls = reuseKeys.map((key) => {
			const identity = productionSpawnIds[key];
			return {
				tool_call_id: identity.toolCallId,
				tool_id: "tool:agent.spawn",
				arguments_json: productionSpawnToolInput(key),
			};
		});
		const reuseRequest = graphRequest({
			actorId: HOST_GRAPH_ACTOR_ID,
			conversationId: PARENT_GRAPH_CONVERSATION_ID,
			turnId: PARENT_TURN_ID,
			graphVersionId: PARENT_GRAPH_VERSION_ID,
			flowRunId: PARENT_FLOW_RUN_ID,
			nodeRunId: PARENT_NODE_RUN_ID,
			graphNodeId: PARENT_GRAPH_NODE_ID,
			modelId: HOST_MODEL_ID,
			label: "spawn parent reuse",
		});
		reuseRequest.tools = parentRequest.tools;
		reuseParentCall = await persistModelCall(
			db,
			reuseRequest,
			"parent_reuse",
			reuseToolCalls,
		);
		agentIdQueues.turn.push(
			productionSpawnIds.existingReuse.turnId,
			productionSpawnIds.reviewerReuse.turnId,
		);
		agentIdQueues.item.push(
			productionSpawnIds.existingReuse.spawnInputMessageId,
			productionSpawnIds.reviewerReuse.spawnInputMessageId,
		);
		fixtureNow = "2026-07-14T02:00:41.000Z";
		const executions = await invocationService.invokeModelToolCallBatch(
			reuseKeys.map((key) => {
				const identity = productionSpawnIds[key];
				return {
					tool_call: reuseToolCalls.find(
						(call) => call.tool_call_id === identity.toolCallId,
					)!,
					surface: "ai_node_tool_call" as const,
					provenance: {
						...reuseParentCall!.request.provenance,
						model_call_id: reuseParentCall!.callContext.model_call_id,
					},
					effectivePolicy: parentPolicy,
					tool_invocation_id: identity.toolInvocationId,
					operation_id: identity.toolInvocationId,
				};
			}),
		);
		for (const [index, execution] of executions.entries()) {
			if (!execution.result.ok) {
				throw new Error(
					`Reuse ToolInvocation ${reuseKeys[index]} failed: ${JSON.stringify(execution.result)}`,
				);
			}
		}
		for (const [index, key] of reuseKeys.entries()) {
			startTurn(
				db,
				productionSpawnIds[key].turnId,
				`2026-07-14T02:00:${String(42 + index).padStart(2, "0")}.000Z`,
			);
		}
		existingReuseCall = await persistSpawnedCall(
			db,
			productionSpawnIds.existingReuse,
			"existing_reuse",
		);
		reviewerReuseCall = await persistSpawnedCall(
			db,
			productionSpawnIds.reviewerReuse,
			"reviewer_reuse",
			TEAMMATE_MODEL_ID,
		);
	};
	const startExistingReuse = async (
		predecessorOutcome: ProductTerminalOutcome = "failed",
	) => {
		if (existingReuseCall) {
			if (existingPredecessorOutcome !== predecessorOutcome) {
				throw new Error(
					"Existing-Agent predecessor outcome changed after reuse.",
				);
			}
			return existingReuseCall;
		}
		await ensureReuseCalls({ requested: "existing", predecessorOutcome });
		if (!existingReuseCall) {
			throw new Error("Existing-Agent reuse ModelCall was not created.");
		}
		return existingReuseCall;
	};
	const startReviewerReuse = async (
		predecessorOutcome: ProductTerminalOutcome = "failed",
	) => {
		if (reviewerReuseCall) {
			if (reviewerPredecessorOutcome !== predecessorOutcome) {
				throw new Error("Teammate predecessor outcome changed after reuse.");
			}
			return reviewerReuseCall;
		}
		await ensureReuseCalls({ requested: "reviewer", predecessorOutcome });
		if (!reviewerReuseCall) {
			throw new Error("Teammate reuse ModelCall was not created.");
		}
		return reviewerReuseCall;
	};
	const requireReuseParentCall = () => {
		if (!reuseParentCall) {
			throw new Error("Agent reuse parent ModelCall has not started.");
		}
		return reuseParentCall;
	};
	let reviewerFailedHandoff: ProductionFailedChildHandoffResult | undefined;
	const startReviewerFailedModelHandoffAndReuse = async () => {
		if (reviewerFailedHandoff) return reviewerFailedHandoff;
		if (reviewerReuseCall) {
			throw new Error(
				"The failed Teammate handoff fixture must run before another reuse.",
			);
		}
		const replayScenario = scenarioWithReviewerOriginResponse(scenarioInput);
		const ledger = initializeReplayLedger({
			artifact_path: join(
				db.session.project_root,
				"failed-child-handoff-ledger.sqlite",
			),
			run_id: "run_failed_child_handoff_653",
			scenario_input: replayScenario,
			now: () => fixtureNow,
		});
		try {
			const completedResolution = resolveModelCallChannel({
				scenario_input: replayScenario,
				request: reviewerOriginCall.request,
				call_context: reviewerOriginCall.callContext,
				db,
			});
			await ledger.claimResponse({
				scenario_input: replayScenario,
				request: reviewerOriginCall.request,
				call_context: reviewerOriginCall.callContext,
				product_db: db,
			});
			ledger.finalizeModelCall({
				model_call_id: reviewerOriginCall.callContext.model_call_id,
				operation_id: reviewerOriginCall.callContext.operation_id,
				product_db: db,
			});

			const failedCall = await persistMissingReviewerCall(
				db,
				replayScenario,
				ledger,
			);
			failedTurnSources.set(
				productionSpawnIds.reviewerOrigin.turnId,
				failedCall.callContext,
			);
			const reuseCall = await startReviewerReuse("failed");
			const revalidatedResolution = revalidateHistoricalModelCallChannel({
				scenario_input: replayScenario,
				model_call_id: reviewerOriginCall.callContext.model_call_id,
				operation_id: reviewerOriginCall.callContext.operation_id,
				expected_resolution: completedResolution,
				db,
			});
			const ledgerRows = ledger.readRowsForExport();
			const exported = exportReplayLedger({
				ledger,
				output_directory: join(
					db.session.project_root,
					"failed-child-handoff-export",
				),
			});
			reviewerFailedHandoff = Object.freeze({
				scenarioInput: replayScenario,
				completedResolution,
				revalidatedResolution,
				failedCall,
				reuseCall,
				ledgerRows,
				exportFiles: exported.files,
			});
			return reviewerFailedHandoff;
		} finally {
			ledger.close();
		}
	};
	let allSpawnTurnsOutcome: ProductTerminalOutcome | undefined;
	const completeAllSpawnTurns = async (
		outcome: ProductTerminalOutcome = "failed",
	) => {
		if (allSpawnTurnsOutcome) {
			if (allSpawnTurnsOutcome !== outcome) {
				throw new Error("Completed spawn fixture outcome cannot change.");
			}
			return;
		}
		if (!existingReuseCall && !reviewerReuseCall) {
			await startExistingReuse(outcome);
		}
		if (!existingReuseCall || !reviewerReuseCall) {
			throw new Error("Atomic Agent reuse fixture did not create both child rounds.");
		}
		for (const [identity, occurredAt] of [
			[productionSpawnIds.childA, "2026-07-14T02:00:45.000Z"],
			[productionSpawnIds.childB, "2026-07-14T02:00:46.000Z"],
			[productionSpawnIds.existingReuse, "2026-07-14T02:00:47.000Z"],
			[productionSpawnIds.reviewerReuse, "2026-07-14T02:00:50.000Z"],
		] as const) {
			const turn = db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id = ?")
				.get(identity.turnId) as { status: string } | undefined;
			if (!turn) throw new Error(`Spawn Turn ${identity.turnId} is missing.`);
			if (!["completed", "failed", "cancelled", "interrupted"].includes(turn.status)) {
				await terminalizeProductSpawnTurn(identity, occurredAt, outcome);
			}
		}
		allSpawnTurnsOutcome = outcome;
	};

	const startTeammateGraphCall = async () => {
		if (teammateGraphCall) return teammateGraphCall;
		await completeAllSpawnTurns();
		const parent = db.sqlite
			.prepare(
				`SELECT turn.status, node.status AS node_status
				   FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
				  WHERE turn.turn_id = ?`,
			)
			.get(PARENT_TURN_ID) as
			| { status: string; node_status: string }
			| undefined;
		if (!parent) throw new Error("Parent Graph Turn is missing at Flow closure.");
		if (parent.node_status === "ready") {
			startNodeRun(db, PARENT_NODE_RUN_ID, "2026-07-14T02:00:53.500Z");
		} else if (parent.node_status !== "running") {
			throw new Error(
				`Parent Graph NodeRun cannot close from ${parent.node_status}.`,
			);
		}
		if (parent.status === "queued") {
			startTurn(db, PARENT_TURN_ID, "2026-07-14T02:00:54.000Z");
		} else if (parent.status !== "running") {
			throw new Error(`Parent Graph Turn cannot close from ${parent.status}.`);
		}
		terminalizeTurn(db, {
			turn_id: PARENT_TURN_ID,
			status: "completed",
			terminal_at: "2026-07-14T02:00:54.500Z",
		});
		publishNodeResult(db, {
			node_result_id: "node_result_parent",
			node_run_id: PARENT_NODE_RUN_ID,
			value: { kind: "text", text: "Parent Graph AINode completed." },
			created_at: "2026-07-14T02:00:55.000Z",
		});
		await appendFlowTerminal(db, PARENT_FLOW_RUN_ID, PARENT_GRAPH_VERSION_ID);
		db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: "item_captain_graph_update_teammate",
				conversation_id: CAPTAIN_CONVERSATION_ID,
				item_kind: "user_input",
				text_body: "Update the Graph for the Teammate AINode.",
				created_at: "2026-07-14T02:01:00.000Z",
			});
			createTurnInTx(tx, {
				turn_id: CAPTAIN_GRAPH_UPDATE_TURN_ID,
				conversation_id: CAPTAIN_CONVERSATION_ID,
				input_item_id: item.item_id,
				actor_id: CAPTAIN_ACTOR_ID,
				created_at: "2026-07-14T02:01:00.000Z",
			});
		});
		startTurn(db, CAPTAIN_GRAPH_UPDATE_TURN_ID, "2026-07-14T02:01:00.000Z");
		const graph = db.sqlite
			.prepare(
				"SELECT graph_id FROM graphs ORDER BY created_at, graph_id LIMIT 1",
			)
			.get() as { graph_id: string } | undefined;
		if (!graph) throw new Error("Production resolver Graph is missing.");
		const base = await resolverPreviewStore(db).readLatestByGraph(graph.graph_id);
		if (!base)
			throw new Error("Production resolver Graph has no base Preview.");
		const captainGraphUpdateToolCall = graphUpdateToolCall({
			basePreviewId: base.graph_preview_id,
			revision: resolverGraphRevision("teammate_worker_1", {
				teammateId: REVIEWER_TEAMMATE_ID,
			}),
		});
		const captainGraphUpdateCall = await persistModelCall(
			db,
			captainRequest(
				"Update the production resolver Graph for the Teammate-owned AINode.",
				db.session.session_id,
				CAPTAIN_GRAPH_UPDATE_TURN_ID,
			),
			"captain_graph_update_teammate",
			[captainGraphUpdateToolCall],
		);
		await appendGraphVersion(db, {
			graphVersionId: "graph_version_teammate",
			captainCall: captainGraphUpdateCall,
			captainGraphToolCall: captainGraphUpdateToolCall,
			teammate: {
				teammateId: REVIEWER_TEAMMATE_ID,
				definitionHash: reviewerDefinition.definitionHash,
				displayName: reviewerDefinition.name,
			},
		});
		const { turn } = await appendGraphRuntimeTurn(db, {
			actorId: productionSpawnIds.reviewerOrigin.actorId,
			teammateId: REVIEWER_TEAMMATE_ID,
			conversationId: productionSpawnIds.reviewerOrigin.conversationId,
			graphVersionId: "graph_version_teammate",
			flowRunId: "flow_run_teammate",
			nodeRunId: "node_run_teammate",
			graphNodeId: "teammate_worker_1",
			turnId: "turn_graph_teammate",
		});
		teammateGraphCall = await persistModelCall(
			db,
			graphRequest({
				actorId: turn.actor_id,
				conversationId: turn.conversation_id,
				turnId: turn.turn_id,
				graphVersionId: "graph_version_teammate",
				flowRunId: "flow_run_teammate",
				nodeRunId: "node_run_teammate",
				graphNodeId: "teammate_worker_1",
				modelId: TEAMMATE_MODEL_ID,
				label: "Teammate Graph AINode",
			}),
			"graph_teammate",
			[],
		);
		return teammateGraphCall;
	};
	return Object.freeze({
		db,
		scenarioInput,
		undeclaredAuthoringInput,
		undeclaredStrictInput,
		captainCall,
		parentCall,
		childACall,
		childBCall,
		existingCall,
		reviewerOriginCall,
		reopenDb,
		persistAdditionalCaptainCall,
		resumeParentAfterInitialChildren,
		startExistingReuse,
		startReviewerReuse,
		requireReuseParentCall,
		startReviewerFailedModelHandoffAndReuse,
		completeAllSpawnTurns,
		startTeammateGraphCall,
	});
}

async function openFixtureDb(root: string): Promise<SessionDbHandle> {
	const opened = await openSessionDb({
		session_id: SESSION_ID,
		project_root: root,
		state_dir: join(root, ".nimblings", "sessions"),
	});
	return opened.db;
}

async function appendCaptainRuntime(
	db: SessionDbHandle,
): Promise<void> {
	ensureCaptainActorConversation(db, {
		actor_id: CAPTAIN_ACTOR_ID,
		conversation_id: CAPTAIN_CONVERSATION_ID,
		title: "Captain",
		created_at: "2026-07-14T02:00:00.000Z",
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: "item_captain_1",
			conversation_id: CAPTAIN_CONVERSATION_ID,
			item_kind: "user_input",
			text_body: "Create the production resolver Graph.",
			created_at: "2026-07-14T02:00:01.000Z",
		});
		createTurnInTx(tx, {
			turn_id: CAPTAIN_TURN_ID,
			conversation_id: CAPTAIN_CONVERSATION_ID,
			input_item_id: input.item_id,
			actor_id: CAPTAIN_ACTOR_ID,
			created_at: "2026-07-14T02:00:02.000Z",
		});
	});
	startTurn(db, CAPTAIN_TURN_ID, "2026-07-14T02:00:02.500Z");
}

async function appendExistingActor(
	db: SessionDbHandle,
): Promise<void> {
	const identity = productionSpawnIds.existing;
	createActorConversation(db, {
		actor_id: identity.actorId,
		actor_kind: "ordinary",
		parent_actor_id: HOST_GRAPH_ACTOR_ID,
		conversation_id: identity.conversationId,
		title: "Existing Agent",
		created_at: "2026-07-14T02:00:10.000Z",
	});
}

async function appendGraphVersion(
	db: SessionDbHandle,
	input: {
		graphVersionId: string;
		captainCall: ProductionPersistedModelCall;
		captainGraphToolCall: ModelToolCall;
		teammate?: {
			teammateId: string;
			definitionHash: string;
			displayName: string;
		};
		/** Further Teammates the Graph binds (its contract names them); they resolve like `teammate`. */
		alsoTeammates?: readonly {
			teammateId: string;
			definitionHash: string;
			displayName: string;
		}[];
	},
): Promise<{ graphId: string; graphPreviewId: string }> {
	const occurredAt =
		input.graphVersionId === PARENT_GRAPH_VERSION_ID
			? "2026-07-14T02:00:04.000Z"
			: "2026-07-14T02:01:01.000Z";
	const actor = {
		actor_id: CAPTAIN_ACTOR_ID,
		actor_kind: "captain" as const,
		captain_capability: true,
	};
	const provenance = input.captainCall.request.provenance;
	if (
		provenance.session_id !== db.session.session_id ||
		provenance.actor_id !== CAPTAIN_ACTOR_ID ||
		typeof provenance.conversation_id !== "string" ||
		typeof provenance.turn_id !== "string"
	) {
		throw new Error(
			"Captain Graph tool fixture has invalid ModelCall provenance.",
		);
	}
	const captainConversationId = provenance.conversation_id;
	const captainTurnId = provenance.turn_id;
	const existingGraph = db.sqlite
		.prepare(
			"SELECT graph_id FROM graphs ORDER BY created_at, graph_id LIMIT 1",
		)
		.get() as { graph_id: string } | undefined;
	const expectedToolId = existingGraph
		? "tool:graph.update"
		: "tool:graph.create";
	if (input.captainGraphToolCall.tool_id !== expectedToolId) {
		throw new Error(
			`Expected ${expectedToolId}, got ${input.captainGraphToolCall.tool_id}.`,
		);
	}
	const toolInvocationId = existingGraph
		? "tool_invocation_captain_graph_update_teammate"
		: "tool_invocation_captain_graph_create";
	const requester = {
		kind: "captain_tool" as const,
		captain_conversation_id: captainConversationId,
		captain_turn_id: captainTurnId,
		tool_invocation_id: toolInvocationId,
	};
	const revisionService = createGraphRevisionService({
		db,
		projectRoot: db.session.project_root,
		graphPreviewStore: resolverPreviewStore(db),
		now: () => occurredAt,
		...(input.teammate
			? {
					teammateResolver: {
						async resolveTeammateRef(ref: { teammateId: string }) {
							const bound = [input.teammate, ...(input.alsoTeammates ?? [])].find(
								(candidate) => candidate?.teammateId === ref.teammateId,
							);
							return bound
								? {
										ok: true as const,
										ref: {
											teammateId: bound.teammateId,
											definitionHash: bound.definitionHash,
											displayName: bound.displayName,
										},
									}
								: { ok: false as const, message: "Unknown Teammate." };
						},
					},
				}
			: {}),
	});
	const sourceHandler = createCaptainGraphToolRuntime().capability.handlers?.find(
		(handler) => handler.spec.tool_id === expectedToolId,
	);
	if (!sourceHandler) {
		throw new Error(`Captain ${expectedToolId} handler is missing.`);
	}
	let resolvedPreview: GraphPreviewRecord | undefined;
	const graphHandler = {
		...sourceHandler,
		async execute(rawInput: JsonValue, context: ToolExecutionContext) {
			const exactRequester = {
				...requester,
				tool_invocation_id: context.tool_invocation_id,
			};
			const base = existingGraph
				? await resolverPreviewStore(db).read(GraphSourceUpdateArgsSchema.parse(rawInput).base)
				: undefined;
			if (existingGraph && !base) throw new Error("Fixture Graph update names no stored base Preview.");
			const result = existingGraph
				? await revisionService.update({
						graph_id: base!.graph_id,
						base_preview_id: base!.graph_preview_id,
						base_preview_hash: base!.preview_hash,
						revision: sourceRevision(rawInput),
						requester: exactRequester,
						actor,
						created_by_model_call_id: input.captainCall.callContext.model_call_id,
					})
				: await revisionService.create({
						revision: sourceRevision(rawInput),
						coordinate: {
							captain_turn_ordinal: 1,
							captain_model_call_ordinal: 1,
							model_tool_call_ordinal: 1,
						},
						requester: exactRequester,
						actor,
						created_by_model_call_id: input.captainCall.callContext.model_call_id,
					});
			resolvedPreview = result.preview;
			return {
				ok: true,
				summary: existingGraph
					? "Graph revision updated."
					: "Graph revision created.",
				structured: {
					graph_id: result.graph.graph_id,
					graph_preview_id: result.preview.graph_preview_id,
					// This fixture publishes through the real Snapshot writer below
					// with its explicitly selected deterministic Snapshot ID.
					graph_snapshot_id: input.graphVersionId,
					preview_hash: result.preview.preview_hash,
					revision_ordinal: result.preview.revision_ordinal,
					name: result.preview.name,
					execution_profile: result.preview.execution_profile,
				},
			};
		},
	};
	const toolService = createToolInvocationService({
		registry: createToolRegistry([graphHandler]),
		persistence: createStorageToolInvocationPersistence({
			db,
			now: () => occurredAt,
		}),
	});
	const execution = await toolService.invokeModelToolCall({
		tool_call: input.captainGraphToolCall,
		surface: "captain_agent_tool_call",
		provenance: {
			session_id: db.session.session_id,
			actor_id: CAPTAIN_ACTOR_ID,
			conversation_id: captainConversationId,
			turn_id: captainTurnId,
			model_call_id: input.captainCall.callContext.model_call_id,
		},
		effectivePolicy: resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "captain_agent",
			actorId: CAPTAIN_ACTOR_ID,
			now: () => occurredAt,
		}).effectivePolicy,
		tool_invocation_id: toolInvocationId,
		operation_id: toolInvocationId,
	});
	if (!execution.result.ok) {
		throw new Error(`${expectedToolId} failed: ${execution.result.summary}`);
	}
	const structured = execution.result.structured;
	const graphId =
		structured && typeof structured === "object" && !Array.isArray(structured)
			? structured.graph_id
			: undefined;
	const previewId =
		structured && typeof structured === "object" && !Array.isArray(structured)
			? structured.graph_preview_id
			: undefined;
	if (typeof graphId !== "string" || typeof previewId !== "string") {
		throw new Error(
			`${expectedToolId} returned no exact Graph Preview identity.`,
		);
	}
	const preview = resolvedPreview as GraphPreviewRecord | undefined;
	if (!preview || preview.graph_id !== graphId || preview.graph_preview_id !== previewId) {
		throw new Error("Production resolver transient Preview is inconsistent.");
	}
	const graphDocument = {
		name: preview.name,
		execution_profile: preview.execution_profile,
		graph: preview.graph_payload,
	};
	if (existingGraph) {
		createGraphSnapshot(db, {
			graph_id: preview.graph_id,
			graph_snapshot_id: input.graphVersionId,
			graph_json: graphDocument,
			select: true,
			created_at: occurredAt,
		});
	} else {
		createGraphWithSnapshot(db, {
			graph_id: preview.graph_id,
			graph_snapshot_id: input.graphVersionId,
			graph_json: graphDocument,
			created_at: occurredAt,
		});
	}
	await resolverPreviewStore(db).markConfirmed(
		preview.graph_preview_id,
		input.graphVersionId,
		occurredAt,
	);
	return { graphId: preview.graph_id, graphPreviewId: preview.graph_preview_id };
}

async function appendGraphRuntimeTurn(
	db: SessionDbHandle,
	input: {
		actorId?: string;
		teammateId?: string;
		conversationId: string;
		graphVersionId: string;
		flowRunId: string;
		nodeRunId: string;
		graphNodeId: string;
		turnId: string;
	},
): Promise<{
	effectivePolicy: EffectiveAbilityPolicy;
	turn: ReturnType<typeof createAINodeTurn>;
}> {
	const parent = input.flowRunId === PARENT_FLOW_RUN_ID;
	const flowCreatedAt = parent
		? "2026-07-14T02:00:05.000Z"
		: "2026-07-14T02:01:02.000Z";
	const nodeCreatedAt = parent
		? "2026-07-14T02:00:05.100Z"
		: "2026-07-14T02:01:02.100Z";
	const turnCreatedAt = parent
		? "2026-07-14T02:00:07.000Z"
		: "2026-07-14T02:01:04.000Z";
	createFlowRun(db, {
		flow_run_id: input.flowRunId,
		graph_snapshot_id: input.graphVersionId,
		created_at: flowCreatedAt,
	});
	markFlowRunRunning(db, input.flowRunId, flowCreatedAt);
	createNodeRun(db, {
		node_run_id: input.nodeRunId,
		flow_run_id: input.flowRunId,
		graph_node_id: input.graphNodeId,
		status: "ready",
		created_at: nodeCreatedAt,
	});
	if ((input.actorId === undefined) !== (input.teammateId === undefined)) {
		throw new Error(
			"A Teammate Graph fixture requires both actorId and teammateId.",
		);
	}
	await appendProductionPolicyEvaluation(db, {
		...input,
		phase: "prior",
		occurredAt: parent
			? "2026-07-14T02:00:05.250Z"
			: "2026-07-14T02:01:02.250Z",
	});
	const effectivePolicy = await appendProductionPolicyEvaluation(db, {
		...input,
		phase: "governing",
		occurredAt: parent
			? "2026-07-14T02:00:05.500Z"
			: "2026-07-14T02:01:02.500Z",
	});
	startNodeRun(
		db,
		input.nodeRunId,
		parent
			? "2026-07-14T02:00:06.000Z"
			: "2026-07-14T02:01:03.000Z",
	);
	const turn = createAINodeTurn(db, {
		node_run_id: input.nodeRunId,
		prompt: "Run " + input.graphNodeId + ".",
		conversation_id: input.conversationId,
		input_item_id: "item_" + input.turnId,
		turn_id: input.turnId,
		...(input.teammateId
			? {
					teammate_id: input.teammateId,
					actor_id: input.actorId,
				}
			: {}),
		created_at: turnCreatedAt,
	});
	if (input.teammateId) startTurn(db, turn.turn_id, turnCreatedAt);
	return { effectivePolicy, turn };
}

async function appendProductionPolicyEvaluation(
	db: SessionDbHandle,
	input: {
		flowRunId: string;
		nodeRunId: string;
		graphNodeId: string;
		turnId: string;
		phase: "prior" | "governing" | "later";
		occurredAt: string;
	},
): Promise<EffectiveAbilityPolicy> {
	const resolved = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: input.graphNodeId,
		now: () => input.occurredAt,
	});
	const decision = resolved.decisions[0];
	if (!decision) {
		throw new Error(`Missing production policy decision for ${input.nodeRunId}.`);
	}
	const graphRow = db.sqlite
		.prepare(
			`SELECT snapshot.graph_json
			   FROM node_runs node
			   JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			   JOIN graph_snapshots snapshot
			     ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			  WHERE node.node_run_id=?`,
		)
		.get(input.nodeRunId) as { graph_json: string } | undefined;
	const graphDocument = graphRow
		? (JSON.parse(graphRow.graph_json) as {
				graph?: { nodes?: Array<Record<string, unknown>> };
			})
		: undefined;
	const node = graphDocument?.graph?.nodes?.find(
		(candidate) => candidate.graph_node_id === input.graphNodeId,
	);
	const abilityRequest =
		node?.ability_request &&
		typeof node.ability_request === "object" &&
		!Array.isArray(node.ability_request)
			? (node.ability_request as Record<string, unknown>)
			: undefined;
	if (abilityRequest?.id !== decision.policyId) {
		return resolved.effectivePolicy;
	}
	recordGuardPolicyDecision(db, {
		node_run_id: input.nodeRunId,
		policy_decision_id: `policy_${input.turnId}_${input.phase}`,
		policy_id: decision.policyId,
		outcome: decision.allowed ? "allowed" : "denied",
		reason_code: decision.reasonCode,
		detail: assertJsonSafe(decision.evidence ?? {}),
		created_at: input.occurredAt,
	});
	return resolved.effectivePolicy;
}


async function appendFlowTerminal(
	db: SessionDbHandle,
	flowRunId: string,
	graphVersionId: string,
): Promise<void> {
	const flowRun = readFlowRunSync(db, flowRunId);
	if (!flowRun || flowRun.graph_version_id !== graphVersionId) {
		throw new Error(
			`FlowRun ${flowRunId} is missing its expected GraphVersion.`,
		);
	}
	if (flowRun.status !== "running") {
		throw new Error(`FlowRun ${flowRunId} is not ready for terminalization.`);
	}
	terminalizeFlowRun(db, {
		flow_run_id: flowRunId,
		status: "succeeded",
		terminal_at: "2026-07-14T02:00:56.000Z",
	});
}

function parseFixtureJson(
	value: string | number | null,
	label: string,
): Record<string, unknown> {
	if (typeof value !== "string") throw new Error(`Missing ${label}.`);
	const parsed = JSON.parse(value) as unknown;
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid ${label}.`);
	}
	return parsed as Record<string, unknown>;
}


function captainRequest(
	text = "Create the production resolver Graph.",
	sessionId = SESSION_ID,
	turnId = CAPTAIN_TURN_ID,
): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: HOST_MODEL_ID },
		tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				text,
			},
		],
		provenance: {
			session_id: sessionId,
			actor_id: CAPTAIN_ACTOR_ID,
			conversation_id: CAPTAIN_CONVERSATION_ID,
			turn_id: turnId,
		},
	};
}

function graphRequest(input: {
	actorId?: string;
	conversationId: string;
	turnId: string;
	graphVersionId: string;
	flowRunId: string;
	nodeRunId: string;
	graphNodeId: string;
	modelId: string;
	label: string;
}): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: input.modelId },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				text: `Resolve ${input.label}.`,
			},
		],
		provenance: {
			session_id: SESSION_ID,
			...(input.actorId ? { actor_id: input.actorId } : {}),
			conversation_id: input.conversationId,
			turn_id: input.turnId,
			flow_run_id: input.flowRunId,
			node_run_id: input.nodeRunId,
			graph_version_id: input.graphVersionId,
			graph_node_id: input.graphNodeId,
		},
	};
}

function actorRequest(input: {
	actorId: string;
	conversationId: string;
	turnId: string;
	modelId: string;
	label: string;
}): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: input.modelId },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				text: `Resolve ${input.label}.`,
			},
		],
		provenance: {
			session_id: SESSION_ID,
			actor_id: input.actorId,
			conversation_id: input.conversationId,
			turn_id: input.turnId,
		},
	};
}

function persistSpawnedCall(
	db: SessionDbHandle,
	identity: SpawnIdentity,
	label: string,
	modelId = HOST_MODEL_ID,
): Promise<ProductionPersistedModelCall> {
	const request = actorRequest({
		actorId: identity.actorId,
		conversationId: identity.conversationId,
		turnId: identity.turnId,
		modelId,
		label,
	});
	const isMultiCallChild =
		identity.toolCallId === productionSpawnIds.childA.toolCallId;
	if (isMultiCallChild) {
		request.tools = [
			{
				id: productionChildSequence.toolId,
				description: "Return the exact child sequence identity.",
				kind: "framework",
				input_schema: { type: "object" },
			},
		];
	}
	return persistModelCall(
		db,
		request,
		label,
		isMultiCallChild
			? [
					{
						tool_call_id: productionChildSequence.toolCallId,
						tool_id: productionChildSequence.toolId,
						arguments_json: productionChildSequence.arguments,
					},
				]
			: [],
		isMultiCallChild
			? undefined
			: productionSpawnResponseText(identity.toolCallId),
	);
}

async function persistStartingReviewerOriginCall(
	db: SessionDbHandle,
): Promise<ProductionPersistedModelCall> {
	const request = actorRequest({
		actorId: productionSpawnIds.reviewerOrigin.actorId,
		conversationId: productionSpawnIds.reviewerOrigin.conversationId,
		turnId: productionSpawnIds.reviewerOrigin.turnId,
		modelId: TEAMMATE_MODEL_ID,
		label: "reviewer_origin",
	});
	request.output_contract = {
		result_text_required: true,
		input_request_tool: "tool:user.input_request",
		completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"],
		result_contract_text: "Return the exact child result.",
	};
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});
	const persistence = createStorageModelCallPersistence({ db });
	const ids = await persistence.allocateIds({
		requested_model_call_id: "model_call_reviewer_origin",
		requested_operation_id: "model_call_reviewer_origin",
		request,
	});
	await persistence.appendEvent({
		event_type: "model.model_call.started",
		operation_id: ids.operation_id,
		model_call_id: ids.model_call_id,
		provenance: request.provenance,
		request,
		payload: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
			provider_id: request.model.provider_id,
			model_id: request.model.model_id,
			provenance: request.provenance,
		},
	});
	return Object.freeze({
		request,
		callContext: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
		},
	});
}

export function productionSpawnResponseText(toolCallId: string): string {
	return `Normalized child response for ${toolCallId}.`;
}

async function persistModelCall(
	db: SessionDbHandle,
	request: ModelRequest,
	label: string,
	toolCalls: readonly (string | ModelToolCall)[],
	assistantText?: string,
): Promise<ProductionPersistedModelCall> {
	const adapter = new ProductionCaptureAdapter(toolCalls, assistantText);
	const modelCallId = `model_call_${label}`;
	await generateDurableModel({
		request,
		adapter,
		persistence: createStorageModelCallPersistence({ db }),
		execution: {
			model_call_id: modelCallId,
			operation_id: modelCallId,
		},
		persistProviderDebugPayloads: false,
	});
	const input = adapter.inputs[0];
	const callContext = input?.call_context;
	if (!input || !callContext) {
		throw new Error(
			"Durable production fixture did not receive exact call context.",
		);
	}
	return Object.freeze({ request: input.request, callContext });
}

async function persistMissingReviewerCall(
	db: SessionDbHandle,
	scenarioInput: LoadedScenarioInput,
	ledger: ReplayLedger,
): Promise<ProductionPersistedModelCall> {
	const request = actorRequest({
		actorId: productionSpawnIds.reviewerOrigin.actorId,
		conversationId: productionSpawnIds.reviewerOrigin.conversationId,
		turnId: productionSpawnIds.reviewerOrigin.turnId,
		modelId: TEAMMATE_MODEL_ID,
		label: "missing reviewer response",
	});
	const callContext = Object.freeze({
		model_call_id: "model_call_reviewer_origin_missing_653",
		operation_id: "model_call_reviewer_origin_missing_653",
	});
	const adapter = createReplayModelProviderAdapter({
		mode: "strict",
		ledger,
		scenario_input: scenarioInput,
		product_db: () => db,
	});
	const response = await generateDurableModel({
		request,
		adapter,
		persistence: createStorageModelCallPersistence({ db }),
		execution: callContext,
		persistProviderDebugPayloads: false,
	});
	const missingRoutes = ledger
		.readRowsForExport()
		.routes.filter(
			(route) =>
				route.model_call_id === callContext.model_call_id &&
				route.route_status === "missing" &&
				route.failure_code === "RESPONSE_MISSING",
		);
	if (response.status !== "failed" || missingRoutes.length !== 1) {
		throw new Error(
			`The reviewer failure did not stop at RESPONSE_MISSING: ${JSON.stringify({ response, rows: ledger.readRowsForExport() })}`,
		);
	}
	return Object.freeze({ request, callContext });
}

class ProductionCaptureAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly inputs: AdapterStreamInput[] = [];

	constructor(
		private readonly toolCalls: readonly (string | ModelToolCall)[],
		private readonly assistantText?: string,
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.inputs.push(input);
		if (this.assistantText)
			yield { kind: "text_delta", text: this.assistantText };
		for (const toolCall of this.toolCalls) {
			const modelToolCall: ModelToolCall =
				typeof toolCall === "string"
					? {
							tool_call_id: toolCall,
							tool_id: "tool:agent.spawn",
							arguments_json: productionSpawnToolInputForToolCall(toolCall),
						}
					: toolCall;
			yield {
				kind: "tool_call_completed",
				tool_call: modelToolCall,
			};
		}
		yield {
			kind: "completed",
			response: {
				status: "completed",
				stop_reason: this.toolCalls.length > 0 ? "tool_calls" : "stop",
			},
		};
	}
}

function scenarioWithDeclaredRoutes(
	toolCallIds: readonly string[],
	inputState: "authoring",
): LoadedScenarioInput {
	return parseScenario(toolCallIds, inputState, [
		{
			...graphChannel("spawn-parent", "host", PARENT_GRAPH_NODE_ID),
			expected_actor_kind: "teammate",
			expected_teammate_id: HOST_TEAMMATE_ID,
		},
		spawnChannel("child-a", "child-a", productionSpawnIds.childA.toolCallId),
		spawnChannel("child-b", "child-b", productionSpawnIds.childB.toolCallId),
		spawnChannel(
			"existing-agent",
			"existing",
			productionSpawnIds.existing.toolCallId,
		),
		...(toolCallIds.includes(productionSpawnIds.existingReuse.toolCallId)
			? [
					{
						...spawnChannel(
							"existing-agent-reuse",
							"existing",
							productionSpawnIds.existingReuse.toolCallId,
						),
						parent_call_ordinal: 2,
						same_actor_as_channel_id: "existing-agent",
					},
				]
			: []),
		{
			...spawnChannel(
				"reviewer-origin",
				"reviewer",
				productionSpawnIds.reviewerOrigin.toolCallId,
			),
			expected_actor_kind: "teammate",
			expected_teammate_id: REVIEWER_TEAMMATE_ID,
		},
		...(toolCallIds.includes(productionSpawnIds.reviewerReuse.toolCallId)
			? [
					{
						channel_id: "reviewer-reuse",
						kind: "spawned_agent" as const,
						actor_key: "reviewer",
						parent_channel_id: "spawn-parent",
						parent_turn_ordinal: 1,
						parent_call_ordinal: 2,
						spawn_tool_call_id:
							productionSpawnIds.reviewerReuse.toolCallId,
						same_actor_as_channel_id: "reviewer-origin",
						expected_actor_kind: "teammate" as const,
						expected_teammate_id: REVIEWER_TEAMMATE_ID,
					},
				]
			: []),
		...(toolCallIds.includes(productionSpawnIds.reviewerWaiting.toolCallId)
			? [
					{
						channel_id: "reviewer-waiting",
						kind: "spawned_agent" as const,
						actor_key: "reviewer",
						parent_channel_id: "spawn-parent",
						parent_turn_ordinal: 1,
						parent_call_ordinal: 1,
						spawn_tool_call_id: productionSpawnIds.reviewerWaiting.toolCallId,
						same_actor_as_channel_id: "reviewer-origin",
						expected_actor_kind: "teammate" as const,
						expected_teammate_id: REVIEWER_TEAMMATE_ID,
					},
				]
			: []),
		{
			...graphChannel("teammate-graph", "reviewer", "teammate_worker_1"),
			expected_actor_kind: "teammate",
			expected_teammate_id: REVIEWER_TEAMMATE_ID,
		},
	]);
}

function graphOwnerBindingScenario(input: {
	graphToolCall: ModelToolCall;
	graphNodeId: string;
	runtimeTeammateId?: string;
}): LoadedScenarioInput {
	const graphChannelDefinition = {
		...graphChannel(
			"graph-owner-binding",
			input.runtimeTeammateId ? "worker" : "captain",
			input.graphNodeId,
		),
		...(input.runtimeTeammateId
			? {
					expected_actor_kind: "teammate" as const,
					expected_teammate_id: input.runtimeTeammateId,
				}
			: {}),
	};
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "Fresh Graph owner binding fixture",
			description: "Resolve one exact default or Teammate Graph AINode.",
			classification: "large_visual_scenario",
			input_state: "authoring",
			workspace: { seed_files: [] },
			graph_bindings: [captainGraphBinding()],
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				...(input.runtimeTeammateId
					? [
							{
								actor_key: "worker",
								expected_kind: "teammate",
								teammate_id: input.runtimeTeammateId,
							},
						]
					: []),
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannelDefinition,
			],
			actions: [
				{
					action_id: "session-create-owner-binding",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "Fresh Graph owner binding fixture" },
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
				{
					action_id: "captain-turn-owner-binding",
					kind: "captain.prompt.submit",
					message_entry_id: "message-owner-binding-captain",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: { required_story: ["Fresh Graph owner binding"] },
		}),
		[
			{
				entry_id: "message-owner-binding-captain",
				channel_id: "captain",
				turn_ordinal: 1,
				kind: "message",
				role: "user",
				content: "Create the Fresh Graph owner binding fixture.",
			},
			{
				entry_id: "response-owner-binding-captain",
				channel_id: "captain",
				turn_ordinal: 1,
				call_ordinal: 1,
				kind: "model_response",
				role: "assistant",
				content: null,
				tool_calls: [input.graphToolCall],
			},
			{
				entry_id: "response-owner-binding-graph",
				channel_id: "graph-owner-binding",
				turn_ordinal: 1,
				call_ordinal: 1,
				kind: "model_response",
				role: "assistant",
				content: "Resolve the exact Graph owner binding.",
				tool_calls: [],
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

function scenarioWithReviewerOriginResponse(
	input: LoadedScenarioInput,
): LoadedScenarioInput {
	const response = {
		entry_id: "response-reviewer-origin-1-653",
		channel_id: "reviewer-origin",
		turn_ordinal: 1,
		call_ordinal: 1,
		kind: "model_response",
		role: "assistant",
		content: productionSpawnResponseText(
			productionSpawnIds.reviewerOrigin.toolCallId,
		),
		tool_calls: [],
	};
	return parseScenarioInputDocuments(
		JSON.stringify(input.scenario),
		[...input.conversation, response]
			.map((entry) => JSON.stringify(entry))
			.join("\n"),
	);
}

function scenarioWithoutSpawnedRoutes(
	toolCallIds: readonly string[],
	inputState: "authoring" | "strict_ready",
): LoadedScenarioInput {
	return parseScenario(toolCallIds, inputState, [
		{
			...graphChannel("spawn-parent", "host", PARENT_GRAPH_NODE_ID),
			expected_actor_kind: "teammate",
			expected_teammate_id: HOST_TEAMMATE_ID,
		},
	]);
}

function parseScenario(
	toolCallIds: readonly string[],
	inputState: "authoring" | "strict_ready",
	additionalChannels: readonly Record<string, unknown>[],
): LoadedScenarioInput {
	const firstParentToolCallIds = toolCallIds.filter(
		(toolCallId) =>
			toolCallId !== productionSpawnIds.existingReuse.toolCallId &&
			toolCallId !== productionSpawnIds.reviewerReuse.toolCallId &&
			toolCallId !== productionSpawnIds.reviewerWaiting.toolCallId,
	);
	const laterParentToolCallIds = toolCallIds.filter(
		(toolCallId) =>
			toolCallId === productionSpawnIds.existingReuse.toolCallId ||
			toolCallId === productionSpawnIds.reviewerReuse.toolCallId,
	);
	const actorKeys = new Set(
		additionalChannels.map((channel) => String(channel.actor_key)),
	);
	const actors: Record<string, unknown>[] = [
		{ actor_key: "captain", expected_kind: "captain" },
	];
	if (actorKeys.has("child-a")) {
		actors.push({ actor_key: "child-a", expected_kind: "nimbling" });
	}
	if (actorKeys.has("child-b")) {
		actors.push({ actor_key: "child-b", expected_kind: "nimbling" });
	}
	if (actorKeys.has("existing")) {
		actors.push({ actor_key: "existing", expected_kind: "ordinary" });
	}
	if (actorKeys.has("reviewer")) {
		actors.push({
			actor_key: "reviewer",
			expected_kind: "teammate",
			teammate_id: REVIEWER_TEAMMATE_ID,
		});
	}
	if (actorKeys.has("host")) {
		actors.push({
			actor_key: "host",
			expected_kind: "teammate",
			teammate_id: HOST_TEAMMATE_ID,
		});
	}
	const entries = [
		{
			entry_id: "message-captain-1",
			channel_id: "captain",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: "Build the production resolver fixture.",
		},
		{
			entry_id: "response-captain-1",
			channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: [captainGraphCreateToolCall(scenarioDraftGraph())],
		},
		{
			entry_id: "response-spawn-parent-1",
			channel_id: "spawn-parent",
			turn_ordinal: 1,
			call_ordinal: 1,
			kind: "model_response",
			role: "assistant",
			content: null,
			tool_calls: firstParentToolCallIds.map((toolCallId) => ({
				tool_call_id: toolCallId,
				tool_id: "tool:agent.spawn",
				arguments_json: productionSpawnToolInputForToolCall(toolCallId),
			})),
		},
		...(laterParentToolCallIds.length > 0
			? [
					{
						entry_id: "response-spawn-parent-2",
						channel_id: "spawn-parent",
						turn_ordinal: 1,
						call_ordinal: 2,
						kind: "model_response",
						role: "assistant",
						content: null,
						tool_calls: laterParentToolCallIds.map((toolCallId) => ({
							tool_call_id: toolCallId,
							tool_id: "tool:agent.spawn",
							arguments_json:
								productionSpawnToolInputForToolCall(toolCallId),
						})),
					},
				]
			: []),
	];
	return parseScenarioInputDocuments(
		JSON.stringify({
			scenario_id: "example-3-parallel-audit",
			title: "Production resolver fixture",
			description: "Resolve current production spawn and Graph lineage.",
			classification: "large_visual_scenario",
			input_state: inputState,
			workspace: { seed_files: [] },
			graph_bindings: [captainGraphBinding()],
			actors,
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				...additionalChannels,
			],
			actions: [
				{
					action_id: "session-create-01",
					kind: "session.create",
					target: { control: "new_session" },
					payload: { title: "Production resolver fixture" },
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
				{
					action_id: "captain-turn-01",
					kind: "captain.prompt.submit",
					message_entry_id: "message-captain-1",
					target: { ref: { type: "session", scope: "current" } },
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
			],
			lifecycle_controls: [],
			resource_policy: {
				require_replay_resource_scope: true,
				external_network: "deny",
				requested_loopback_ports: 0,
				cleanup_required: true,
				protected_worktree_unchanged: true,
			},
			acceptance: { required_story: ["production resolver fixture"] },
		}),
		entries.map((entry) => JSON.stringify(entry)).join("\n"),
	);
}

function graphChannel(
	channelId: string,
	actorKey: string,
	graphNodeId: string,
) {
	return {
		channel_id: channelId,
		kind: "graph_ai_node",
		actor_key: actorKey,
		graph_binding_id: CAPTAIN_GRAPH_BINDING_ID,
		graph_node_id: graphNodeId,
	};
}

function captainGraphBinding() {
	return {
		binding_id: CAPTAIN_GRAPH_BINDING_ID,
		source: {
			kind: "captain_graph_create_tool_result",
			captain_channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: 1,
			tool_call_id: CAPTAIN_GRAPH_CREATE_TOOL_CALL_ID,
		},
	};
}

function captainGraphCreateToolCall(draftGraph: unknown): ModelToolCall {
	return {
		tool_call_id: CAPTAIN_GRAPH_CREATE_TOOL_CALL_ID,
		tool_id: "tool:graph.create",
		arguments_json: assertJsonSafe({
			source: graphSourceText({
				name: "Production resolver Graph",
				execution_profile: {
					rerun: "safe",
					recovery: "resume",
					reason: "The fixture exercises deterministic local runtime lineage.",
				},
				draft_graph: draftGraph as AuthoredGraphRevision["draft_graph"],
			}),
		}),
	};
}

export function graphSourceText(revision: AuthoredGraphRevision): string {
	const exported = exportGraphSource(revision);
	if (!exported.ok) throw new Error(`Fixture Graph has no source form: ${exported.reason}`);
	return exported.text;
}

/** The revision a Graph source tool call (a create, or an update that sends the whole source) writes. */
function sourceRevision(rawInput: JsonValue): AuthoredGraphRevision {
	const update = GraphSourceUpdateArgsSchema.safeParse(rawInput);
	const text = update.success ? update.data.source : GraphSourceCreateArgsSchema.parse(rawInput).source;
	if (text === undefined) throw new Error("Fixture Graph updates send the whole source.");
	const parsed = parseGraphSource(text);
	if (!parsed.ok) throw new Error(`Fixture Graph source does not parse: ${JSON.stringify(parsed.diagnostics)}`);
	return parsed.revision;
}

function graphUpdateToolCall(input: {
	basePreviewId: string;
	revision: AuthoredGraphRevision;
}): ModelToolCall {
	return {
		tool_call_id: CAPTAIN_GRAPH_UPDATE_TOOL_CALL_ID,
		tool_id: "tool:graph.update",
		arguments_json: assertJsonSafe({
			base: input.basePreviewId,
			source: graphSourceText(input.revision),
		}),
	};
}

function spawnChannel(channelId: string, actorKey: string, toolCallId: string) {
	return {
		channel_id: channelId,
		kind: "spawned_agent",
		actor_key: actorKey,
		parent_channel_id: "spawn-parent",
		parent_turn_ordinal: 1,
		parent_call_ordinal: 1,
		spawn_tool_call_id: toolCallId,
	};
}


function resolverGraphRevision(
	graphNodeId: string,
	teammate?: { teammateId: string },
): AuthoredGraphRevision {
	const draftGraph = createGraphFixtureBuilder({
		contract: {
			teammate_refs: teammate ? [{ teammateId: teammate.teammateId }] : [],
		},
	})
		.start("start_1")
		.aiNode(graphNodeId, {
			context_mode: "fresh",
			initial_prompt: "Resolve exact production runtime lineage.",
			...(teammate
				? { teammate_ref: { teammateId: teammate.teammateId } }
				: {}),
		})
		.end("end_1")
		.edge("edge_start_worker", "start_1", graphNodeId)
		.edge("edge_worker_end", graphNodeId, "end_1")
		.build();
	return {
		name: "Production resolver Graph",
		execution_profile: {
			rerun: "safe",
			recovery: "resume",
			reason: "The fixture exercises deterministic local runtime lineage.",
		},
		draft_graph: draftGraph,
	};
}

function scenarioDraftGraph(extraBoundTeammateIds: readonly string[] = []) {
	return {
		contract: {
			variables: [],
			// The parent node hands work to the reviewer Teammate, so the Graph binds it (a node can only reach bound Teammates).
			teammate_refs: [HOST_TEAMMATE_ID, REVIEWER_TEAMMATE_ID, ...extraBoundTeammateIds].map((teammateId) => ({ teammateId: teammateId })),
		},
		nodes: [
			{ graph_node_id: "start_1", kind: "StartNode", config: {} },
			{
				graph_node_id: PARENT_GRAPH_NODE_ID,
				kind: "AINode",
				teammate_ref: { teammateId: HOST_TEAMMATE_ID },
				config: {
					initial_prompt: "Resolve exact production runtime lineage.",
					context_mode: "fresh",
				},
			},
			{
				graph_node_id: "teammate_worker_1",
				kind: "AINode",
				config: {
					initial_prompt: "Resolve the Teammate-bound runtime lineage.",
					context_mode: "fresh",
				},
			},
			{ graph_node_id: "end_1", kind: "EndNode", config: {} },
		],
		edges: [
			{ edge_id: "edge_start_worker", kind: "execution", from: { graph_node_id: "start_1" }, to: { graph_node_id: PARENT_GRAPH_NODE_ID } },
			{ edge_id: "edge_worker_teammate", kind: "execution", from: { graph_node_id: PARENT_GRAPH_NODE_ID }, to: { graph_node_id: "teammate_worker_1" } },
			{ edge_id: "edge_teammate_end", kind: "execution", from: { graph_node_id: "teammate_worker_1" }, to: { graph_node_id: "end_1" } },
		],
	};
}
