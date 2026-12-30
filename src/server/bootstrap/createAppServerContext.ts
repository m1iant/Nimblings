import { randomBytes } from "node:crypto";
import { defaultRestartResolveCapability } from "../sessions/restartResolveCapabilities";
import { supportsGuide } from "../captain/turnDriver";
import { teammateIdleRuntimeOf } from "../settings/teammateIdle";
import { deliverAgentSpawnNoticesAndKick, deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "../captain/captainRuntimeNotices";
import { createScratchDirectoryManager, type ShellHandbackCapability, ShellProcessSupervisor } from "../../tools";
import { publishShellProcessUpdated } from "../operations/operationShell";
import { shellBackgroundDenial } from "../operations/shellNotifyCaller";
import {
	subscribeAgentSpawnNoticeReady,
	type StorageReader,
	createSessionImageResolver,
	createStorageModelCallPersistence,
	type SessionDbHandle,
	recordToolDetachmentInTx,
} from "../../storage";
import { createInterruptExecutionService } from "../conversations/interruptExecution";
import { createSessionKillCleanupService } from "../sessions/sessionKillCleanup";
import {
	captureRuntimeModelSelection,
	currentModelSelection,
	validateModelAndReasoningEffort,
	validateTeammateModelSelection,
} from "../settings/modelSelection";
import { type TeammateRegistry, type ResolvedModelRuntimeConfig } from "../../config";
import { type EffectiveAbilityPolicy, type ModelLimitsOverrides, resolveModelLimits } from "../../core";
import {
	type AINodeExecutionServices,
	type TeammateGraphRefValidator,
	type CreateAINodeExecutionServicesInput,
	createAINodeExecutionServices,
} from "../../execution";
import { type GraphLayoutCache, type GraphLayoutEngine } from "../../graphCanvas";
import { createFlowRunAINodeInteractionService } from "../conversations/aiNodeInteractions";
import { type AppServerContext, type GraphPreviewStore, type CaptainInteractionService } from "./contextTypes";
import { createDurableGraphPreviewStore } from "../graphs/graphPreviewStore";
import { createGraphRevisionService } from "../graphs/graphRevisionService";
import { saveShellConsoleOutputsTo } from "../operations/shellConsoleOutput";
import { createShellProcessExitObserver } from "../operations/shellProcessExitObserver";
import {
	createLiveModelCallPersistenceDecorator,
	createModelContentDeltaPublisher,
	createShellContentDeltaPublisher,
	publishConversationTargetUpdated,
	type ServerPushBus,
} from "../live";
import { createCaptainEffectivePolicy } from "../captain/captainToolSet";
import { createCaptainGraphToolRuntime } from "../captain/captainGraphToolRegistration";
import { defaultManagedAsyncRealShellCapability, shellProcessController } from "../operations/shellCapabilities";
import {
	defaultAgentStopCapability,
	defaultCancelReminderCapability,
	defaultScheduleReminderCapability,
	defaultShellStopCapability,
	defaultStorageIntrospectionCapability,
} from "../operations/controlCapabilities";
import { configuredTeammateCapability } from "../operations/teammateCapability";
import {
	createCaptainService,
	type CaptainTurnServiceInput,
	type CaptainProjectContext,
	type CaptainProjectContextProvider,
} from "../../turnLoop";
import {
	type ModelCallPersistence,
	type ModelCancellationToken,
	type ModelProviderAdapter,
	type ModelProviderEnvReader,
	type ModelProviderRef,
	createRoutingModelProviderAdapter,
	createRuntimeModelProviderAdapters,
	resolveRuntimeModelInference,
	resolveRuntimeModelRefs,
	selectModelProviderAdapter,
} from "../../model";
import { CaptainExecutionStoppedError } from "../captain/captainExecutionControl";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../captain/captainFlowTerminalNotices";
import { createCaptainInteractionService, type CaptainRuntimeLimits } from "../captain/captainInteractions";


/**
 * The durable half of handback: when the handback time of a foreground shell.exec has come, the
 * tool asks the supervisor to release the command, and the supervisor calls this first, in the same synchronous step. It writes the
 * same fact as the user's "Move to background" (a row in tool_invocation_detachments), tagged `handback`, so the call's result is stored
 * through the same path (the process is tracked, its end is told to its caller, Interrupt no longer reaches it). It answers whether the
 * fact was written; a call that ended meanwhile, or that the table refuses, is not released.
 */
export function createShellHandbackCapability(deps: { db: () => SessionDbHandle; now?: () => string; schedule?: ShellHandbackCapability["schedule"] }): ShellHandbackCapability {
	return {
		...(deps.schedule ? { schedule: deps.schedule } : {}),
		record(context) {
			try {
				const at = deps.now?.() ?? new Date().toISOString();
				return deps.db().transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: context.tool_invocation_id, at, by: "handback" })).kind === "recorded";
			} catch {
				return false;
			}
		},
	};
}




export type CreateAppServerContextWithoutCaptainInput = Omit<
	CreateAINodeExecutionServicesInput,
	"modelStreamSink" | "onManagedShellStarted"
> & {
	sessionId: string;
	projectRoot?: string;
	shellRuntime?: "managed_async" | "disabled";
	shellSupervisor?: ShellProcessSupervisor;
	scratchBaseDir?: string;
	shellProcessSnapshotSource?: AppServerContext["shellProcessSnapshotSource"];
	shellProcessNaturalExitSource?: AppServerContext["shellProcessNaturalExitSource"];
	shellConsoleSource?: AppServerContext["shellConsoleSource"];
	shellForegroundSource?: AppServerContext["shellForegroundSource"];
	/** Test seam: arms the timer of a shell.exec handback (the default is setTimeout). */
	shellHandbackSchedule?: ShellHandbackCapability["schedule"];
	teammateRegistry?: TeammateRegistry;
	/** Shared workspace notification after a Teammate definition changes through a tool. */
	onTeammatesChanged?: () => void;
	graphPreviewStore?: GraphPreviewStore;
	captainInteractionService?: CaptainInteractionService;
	enableCaptainGraphTools?: boolean;
	captainEffectivePolicy?: EffectiveAbilityPolicy;
	graphRevisionService?: AppServerContext["graphRevisionService"];
	sessionCreationService?: AppServerContext["sessionCreationService"];
	serverPushBus?: ServerPushBus;
	graphLayoutEngine?: GraphLayoutEngine;
	graphLayoutCache?: GraphLayoutCache;
	onRuntimeServices?: (services: AINodeExecutionServices) => void;
};

export function createAppServerContextWithoutCaptain(
	input: CreateAppServerContextWithoutCaptainInput,
): AppServerContext {
	const shellRuntime = input.shellRuntime ?? "managed_async";
	const defaultShellSupervisor =
		shellRuntime === "managed_async"
			? (input.shellSupervisor ??
				new ShellProcessSupervisor({
					outputChunkSink: createShellContentDeltaPublisher({
						sessionId: input.sessionId,
						bus: input.serverPushBus,
						now: input.now,
					}),
				}))
			: undefined;
	if (defaultShellSupervisor) saveShellConsoleOutputsTo(defaultShellSupervisor, input.db);
	const scratchManager =
		input.scratchManager ??
		createScratchDirectoryManager({
			...(input.scratchBaseDir ? { baseDir: input.scratchBaseDir } : {}),
			namespace: `session-${input.sessionId}-${randomBytes(4).toString("hex")}`,
		});
	const defaultShellCwd = input.projectRoot ?? input.db.session.project_root;
	const defaultShellProcessController = defaultShellSupervisor
		? shellProcessController(defaultShellSupervisor)
		: undefined;
	const runtimeShellProcessController =
		input.shellProcessController ?? defaultShellProcessController;
	const graphPreviewStore =
		input.graphPreviewStore ?? createDurableGraphPreviewStore(input.db);
	const graphRevisionService =
		input.graphRevisionService ??
		createGraphRevisionService({
			db: input.db,
			projectRoot: input.projectRoot ?? input.db.session.project_root,
			graphPreviewStore,
			teammateResolver: input.teammateRegistry
				? {
						async resolveTeammateRef(ref) {
							const result = await input.teammateRegistry?.resolveRefs({
								projectRoot: input.projectRoot ?? input.db.session.project_root,
								refs: [ref],
							});
							if (!result?.ok) {
								return {
									ok: false as const,
									message:
										result?.diagnostics[0]?.message ??
										`Missing Teammate ${ref.teammateId}.`,
								};
							}
							const resolved = result.refs.find(
								(item) => item.teammateId === ref.teammateId,
							);
							return resolved
								? { ok: true as const, ref: resolved }
								: {
										ok: false as const,
										message: `Missing Teammate ${ref.teammateId}.`,
									};
						},
					}
				: undefined,
			now: input.now,
		});
	const captainGraphToolRuntime = input.enableCaptainGraphTools
		? createCaptainGraphToolRuntime()
		: undefined;
	const captainEffectivePolicy =
		input.captainEffectivePolicy ?? createCaptainEffectivePolicy();
	let shellExitObserver: AppServerContext["shellProcessExitObserver"];
	const services = createAINodeExecutionServices({
		...input,
		onNodeInterruptCleanupObserved: ({ conversationId, commandId, eventSeq }) => {
			publishConversationTargetUpdated(context, { conversationId,
				serverMessageId: `node_interrupt_cleanup_${commandId}_${eventSeq}` });
		},
		onManagedShellStarted: (launchingToolInvocationId) => {
			shellExitObserver?.wake();
			// The left column's Processes list and the launching call's detail show the new process at once.
			void publishShellProcessUpdated(context, launchingToolInvocationId);
		},
		// `context` exists by the time any child round ends.
		onAgentSpawnNoticeReady: (childTurnId) => {
			deliverAgentSpawnNoticesAndKick(context);
			deliverTeammateRuntimeNoticesAndKick(context);
			// The child's end changes the Processes list; announce it now instead of waiting for whichever push comes next
			// (Captain's notice Turn may be held by Pause or Queue Hold). The push carries session_processes (see processHints).
			try {
				const row = input.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(childTurnId) as { conversation_id: string } | undefined;
				if (row) publishConversationTargetUpdated(context, { conversationId: row.conversation_id, serverMessageId: `agent_round_ended_${childTurnId}` });
			} catch { /* a push is best effort; the database may be closing */ }
		},
		captainEffectivePolicy,
		modelCallPersistenceDecorator: createLiveModelCallPersistenceDecorator({
			sessionId: input.sessionId,
			db: input.db,
			bus: input.serverPushBus,
			now: input.now,
			baseDecorator: input.modelCallPersistenceDecorator,
		}),
		shellProcessController: runtimeShellProcessController,
		scratchManager,
		// Flow admission reads the processes this host still holds each time it checks a Teammate.
		teammateIdleRuntime: () => teammateIdleRuntimeOf(runtimeShellProcessController),
		teammateGraphRefValidator:
			input.teammateGraphRefValidator ??
			createTeammateGraphRefValidator(input, () => context),
		extraCapabilities: [
			...(defaultShellSupervisor
				? [
						defaultManagedAsyncRealShellCapability(
							defaultShellSupervisor,
							defaultShellCwd,
							(toolContext, what) => shellBackgroundDenial(input.db, toolContext, what),
							createShellHandbackCapability({ db: () => input.db, now: () => context.now?.() ?? new Date().toISOString(), ...(input.shellHandbackSchedule ? { schedule: input.shellHandbackSchedule } : {}) }),
							scratchManager,
						),
					]
				: []),
			defaultStorageIntrospectionCapability(input, () => context),
			defaultAgentStopCapability(() => context),
			defaultRestartResolveCapability(() => context),
			defaultShellStopCapability(() => context),
			defaultScheduleReminderCapability(() => context),
			defaultCancelReminderCapability(() => context),
			...(captainGraphToolRuntime ? [captainGraphToolRuntime.capability] : []),
			...(input.teammateRegistry
				? [
						configuredTeammateCapability({
							...input,
							teammateRegistry: input.teammateRegistry,
							modelSelections: () => context,
						}),
					]
				: []),
			...(input.extraCapabilities ?? []),
		],
		modelStreamSink: input.serverPushBus
			? createModelContentDeltaPublisher({
					sessionId: input.sessionId,
					bus: input.serverPushBus,
					now: input.now,
				})
			: undefined,
	});
	const context: AppServerContext = {
		runtimeModelSelections: Object.freeze({
			agent: captureRuntimeModelSelection({ scope: "agent", model: input.agent?.model ?? input.model }),
			nimbling: captureRuntimeModelSelection({ scope: "nimbling", model: input.nimbling?.model ?? input.model }),
			flow: captureRuntimeModelSelection({ scope: "flow", model: input.model }),
		}),
		sessionId: input.sessionId,
		now: input.now,
		db: input.db,
		supportsTurnSteer: (target) => {
			return supportsGuide({
				kind: "agent-or-node", db: input.db, target,
				agentSupportsGuide: () => services.agentRuntime.supportsTurnSteer === true,
				nodeSupportsGuide: () => services.aiNodeTurnRunner.supportsTurnSteer === true,
			});
		},
		flowRunService: services.flowRunService,
		flowRuntimeService: services.flowRuntimeService,
		maxNodeRunsPerFlowRun: input.runtimeLimits?.maxNodeRunsPerFlowRun,
		executionControlService: services.executionControlService,
		toolInvocationService: services.toolInvocationService,
		agentRuntime: services.agentRuntime,
		toolRuntimeManifest: services.toolRuntimeManifest,
		captainEffectivePolicy,
		captainGraphToolRuntime: captainGraphToolRuntime?.runtime,
		graphRevisionService,
		shellProcessCleanupService: services.shellProcessCleanupService,
		shellProcessController: runtimeShellProcessController,
		shellProcessSnapshotSource:
			input.shellProcessSnapshotSource ?? defaultShellSupervisor,
		shellProcessNaturalExitSource:
			input.shellProcessNaturalExitSource ?? defaultShellSupervisor,
		shellConsoleSource: input.shellConsoleSource ?? defaultShellSupervisor,
		shellForegroundSource: input.shellForegroundSource ?? defaultShellSupervisor,
		projectRoot: input.projectRoot,
		scratchManager,
		teammateRegistry: input.teammateRegistry,
		graphPreviewStore,
		captainInteractionService: input.captainInteractionService,
		sessionCreationService: input.sessionCreationService,
		serverPushBus: input.serverPushBus,
		graphLayoutEngine: input.graphLayoutEngine,
		graphLayoutCache: input.graphLayoutCache,
	};
	context.interruptExecutionService = createInterruptExecutionService(context, {aiNodeRuntimeAvailable: services.aiNodeTurnRunner.supportsTurnSteer === true, modelCancellationRegistry: services.modelCancellationRegistry, mcpRuntimeCleanupService: input.mcpRuntimeCleanupService});
	context.sessionKillCleanupService = createSessionKillCleanupService(context);
	input.onRuntimeServices?.(services);
	context.aiNodeInteractionService =
		createFlowRunAINodeInteractionService(context);
	shellExitObserver = createShellProcessExitObserver(context);
	context.shellProcessExitObserver = shellExitObserver;
	// A Stop that ended a background child no drain was running (queued, waiting for input) has no drain
	// callback: check Captain's notices once the Stop commits. The newest context of a database owns this.
	noticeSubscriptions.get(input.db.sqlite)?.();
	noticeSubscriptions.set(input.db.sqlite, subscribeAgentSpawnNoticeReady(input.db, () =>
		queueMicrotask(() => { deliverAgentSpawnNoticesAndKick(context); deliverCaptainRuntimeNoticesAndKick(context); deliverTeammateRuntimeNoticesAndKick(context); })));
	return context;
}

const noticeSubscriptions = new WeakMap<object, () => void>();

function createTeammateGraphRefValidator(
	input: CreateAppServerContextWithoutCaptainInput,
	getContext: () => Pick<AppServerContext, "runtimeModelSelections">,
): TeammateGraphRefValidator {
	const projectRoot = input.projectRoot ?? input.db.session.project_root;
	return async ({ graphVersionId, graph }) => {
		const selections = getContext();
		const refs = graph.contract.teammate_refs;
		if (refs.length > 0 && input.teammateRegistry) {
			const resolved = await input.teammateRegistry.resolveRefs({
				projectRoot,
				refs: refs.map((ref) => ({ teammateId: ref.teammateId })),
			});
			if (!resolved.ok) {
				const diagnosticTeammateIds = new Set(
					resolved.diagnostics.flatMap((diagnostic) =>
						diagnostic.teammate_id ? [diagnostic.teammate_id] : [],
					),
				);
				const missing =
					diagnosticTeammateIds.size > 0
						? refs.filter((ref) => diagnosticTeammateIds.has(ref.teammateId))
						: refs;
				return {
					ok: false,
					code: "teammate_refs_missing",
					message: `GraphVersion ${graphVersionId} references missing Teammate definitions.`,
					issues: missing.map((ref) => ({
						teammateId: ref.teammateId,
						status: "missing" as const,
					})),
				};
			}
			for (const ref of resolved.refs) {
				const definition = await input.teammateRegistry.get(
					projectRoot,
					ref.teammateId,
				);
				if (!definition) continue;
				const validation = validateTeammateModelSelection(selections, {
					model: definition.model,
					reasoningEffort: definition.reasoningEffort,
					validateExisting: true,
				});
				if (!validation.ok) {
					return {
						ok: false,
						code: "graph_capability_unsupported",
						message: `Teammate "${definition.id}" cannot run in GraphVersion ${graphVersionId}: ${validation.message}`,
					};
				}
			}
		}
		const hasUnboundAiNode = graph.nodes.some(
			(node) => node.kind === "AINode" && !node.teammate_ref,
		);
		if (hasUnboundAiNode) {
			const flowSelection = currentModelSelection(selections, "flow");
			if (flowSelection.status === "available" && flowSelection.provider_id) {
				const validation = validateModelAndReasoningEffort({
					providerId: flowSelection.provider_id,
					modelId: flowSelection.model_id,
					explicitModelId: flowSelection.model_id,
					explicitReasoningEffort: flowSelection.reasoning_effort,
				});
				if (!validation.ok) {
					return {
						ok: false,
						code: "graph_capability_unsupported",
						message: `Default flow model cannot run GraphVersion ${graphVersionId}: ${validation.message}`,
					};
				}
			}
		}
		return { ok: true };
	};
}

export type CreateProviderBackedCaptainGraphGeneratorAppServerContextInput = Omit<
	CreateAppServerContextWithoutCaptainInput,
	"adapter" | "captainInteractionService" | "model" | "modelRetry"
> & {
	contextFactory?: (input: CreateAppServerContextWithoutCaptainInput) => AppServerContext;
	adapter?: ModelProviderAdapter;
	model?: ModelProviderRef;
	modelRuntimeConfig?: ResolvedModelRuntimeConfig;
	graphGeneratorModel?: ModelProviderRef;
	modelAdapters?: readonly ModelProviderAdapter[];
	liveProviderCalls?: boolean;
	readEnv?: ModelProviderEnvReader;
	projectContext?: CaptainProjectContext | string;
	projectContextProvider?: CaptainProjectContextProvider;
	recordingRequestMatchKey?: (input: CaptainTurnServiceInput) => string | undefined;
	captainRuntimeLimits?: Partial<CaptainRuntimeLimits>;
	captainContextCompactionThresholdTokens?: number;
	/** Per-model limit overrides for tests/Replay; Settings overrides arrive through modelRuntimeConfig. */
	modelLimits?: ModelLimitsOverrides;
	/** Replay-only Captain model cancellation; ordinary product contexts omit it. */
	modelCancellation?: ModelCancellationToken;
};

export function createProviderBackedCaptainGraphGeneratorAppServerContext(
	input: CreateProviderBackedCaptainGraphGeneratorAppServerContextInput,
): AppServerContext {
	const {
		contextFactory = createAppServerContextWithoutCaptain,
		adapter,
		graphGeneratorModel,
		liveProviderCalls,
		model,
		modelAdapters,
		modelRuntimeConfig,
		projectContext,
		projectContextProvider,
		readEnv,
		recordingRequestMatchKey,
		captainRuntimeLimits,
		captainContextCompactionThresholdTokens,
		modelCancellation,
		modelLimits: explicitModelLimits,
		...contextInput
	} = input;
	const modelRefs = resolveRuntimeModelRefs({
		runtimeConfig: modelRuntimeConfig,
		flowRuntimeModel: model,
		captainGraphGeneratorModel: graphGeneratorModel,
	});
	// Project Settings are already the registered Settings layer; only the caller's explicit table travels here.
	const modelLimitsOverrides: ModelLimitsOverrides = explicitModelLimits ?? {};
	const runtimeAdapters = createRuntimeModelProviderAdapters({
		runtimeConfig: modelRuntimeConfig,
		adapters: [...(adapter ? [adapter] : []), ...(modelAdapters ?? [])],
		liveProviderCalls,
		readEnv,
	});
	const selectedCaptainAdapter = selectModelProviderAdapter(
		runtimeAdapters,
		modelRefs.captainGraphGeneratorModel,
	);
	if (!selectedCaptainAdapter.ok) {
		throw new Error(captainGraphGeneratorAdapterError(selectedCaptainAdapter.error));
	}
	const selectedFlowRunAdapter = selectModelProviderAdapter(
		runtimeAdapters,
		modelRefs.flowRuntimeModel,
	);
	if (!selectedFlowRunAdapter.ok) {
		throw new Error(captainGraphGeneratorAdapterError(selectedFlowRunAdapter.error));
	}
	const selectedNimblingAdapter = selectModelProviderAdapter(runtimeAdapters, modelRefs.nimblingModel);
	if (!selectedNimblingAdapter.ok) throw new Error(captainGraphGeneratorAdapterError(selectedNimblingAdapter.error));
	const captainAdapter = createRoutingModelProviderAdapter(runtimeAdapters, selectedCaptainAdapter.adapter);
	const flowRunAdapter = createRoutingModelProviderAdapter(runtimeAdapters, selectedFlowRunAdapter.adapter);
	const nimblingAdapter = createRoutingModelProviderAdapter(runtimeAdapters, selectedNimblingAdapter.adapter);
	const agentInference = resolveRuntimeModelInference({ slot: "captain_graph_generator", model: modelRefs.captainGraphGeneratorModel, runtimeConfig: modelRuntimeConfig });
	const flowRunInference = resolveRuntimeModelInference({ slot: "flow_runtime", model: modelRefs.flowRuntimeModel, runtimeConfig: modelRuntimeConfig });
	const nimblingInference = resolveRuntimeModelInference({ slot: "nimbling_agent", model: modelRefs.nimblingModel, runtimeConfig: modelRuntimeConfig });
	const captainService = createCaptainService({
		model: modelRefs.captainGraphGeneratorModel,
		limits: resolveModelLimits(modelRefs.captainGraphGeneratorModel, modelLimitsOverrides),
		inference: agentInference,
		adapter: captainAdapter,
		persistence: decorateCaptainModelCallPersistence(contextInput),
		imageResolver: createSessionImageResolver(contextInput.db),
		persistProviderDebugPayloads:
			modelRuntimeConfig?.debug.persistRawModelPayloads,
		modelRetry: modelRuntimeConfig?.retry ?? {},
		projectContext,
		projectContextProvider,
		recordingRequestMatchKey,
		modelStreamSink: contextInput.serverPushBus
			? createModelContentDeltaPublisher({
					sessionId: contextInput.sessionId,
					bus: contextInput.serverPushBus,
					now: contextInput.now,
				})
			: undefined,
		modelCancellation,
	});
	const context = contextFactory({
		...contextInput,
		modelLimits: modelLimitsOverrides,
		enableCaptainGraphTools: true,
		model: modelRefs.flowRuntimeModel,
		inference: flowRunInference,
		agent: { model: modelRefs.captainGraphGeneratorModel, adapter: captainAdapter, inference: agentInference },
		nimbling: { model: modelRefs.nimblingModel, adapter: nimblingAdapter, inference: nimblingInference },
		adapter: flowRunAdapter,
		modelRetry: modelRuntimeConfig?.retry,
		persistProviderDebugPayloads:
			modelRuntimeConfig?.debug.persistRawModelPayloads,
	});
	const customAdapters = [...(adapter ? [adapter] : []), ...(modelAdapters ?? [])];
	context.availableModelProviderIds = Object.freeze(
		Array.from(new Set(runtimeAdapters.map((entry) => entry.id))),
	);
	context.runtimeModelSelections = Object.freeze({
		agent: captureRuntimeModelSelection({ scope: "agent", model: modelRefs.captainGraphGeneratorModel, runtimeConfig: modelRuntimeConfig, customAdapters }),
		nimbling: captureRuntimeModelSelection({ scope: "nimbling", model: modelRefs.nimblingModel, runtimeConfig: modelRuntimeConfig, customAdapters }),
		captain: captureRuntimeModelSelection({ scope: "captain", model: modelRefs.captainGraphGeneratorModel, runtimeConfig: modelRuntimeConfig, customAdapters }),
		flow: captureRuntimeModelSelection({ scope: "flow", model: modelRefs.flowRuntimeModel, runtimeConfig: modelRuntimeConfig, customAdapters }),
	} satisfies NonNullable<AppServerContext["runtimeModelSelections"]>);
	context.sessionTitleModel = { model: modelRefs.captainGraphGeneratorModel, adapter: selectedCaptainAdapter.adapter };
	context.captainInteractionService = createCaptainInteractionService({
		context,
		captainAgentService: captainService,
		runtimeLimits: captainRuntimeLimits,
		contextCompactionThresholdTokens: captainContextCompactionThresholdTokens,
		ids: contextInput.ids,
		now: contextInput.now,
	});
	const runtime = context.flowRuntimeService;
	if (runtime) context.flowRuntimeService = {
		...runtime,
		async kick(input) {
			try { return await runtime.kick(input); }
			finally {
				try {
					// One scheduler kick can also run later queued Graph commands: the scan covers every Flow that ended.
					deliverCaptainFlowRunTerminalNoticesAndKick(context, input.flowRunId);
				}
				catch (error) {
					// A failed follow-up must not overwrite the Flow's committed outcome.
					// Its queued Captain command or the startup reconciliation owns retry.
					console.error(`[nimblings] Captain notification failed for ${input.flowRunId}:`, error);
				}
			}
		},
	};
	return context;
}

function decorateCaptainModelCallPersistence(
	input: Pick<
		CreateAppServerContextWithoutCaptainInput,
		| "db"
		| "ids"
		| "modelCallPersistenceDecorator"
		| "now"
		| "serverPushBus"
		| "sessionId"
	>,
): ModelCallPersistence {
	const durable = createStorageModelCallPersistence({
		db: input.db,
		ids: input.ids,
		now: input.now,
	});
	const persistence = createLiveModelCallPersistenceDecorator({
		sessionId: input.sessionId,
		db: input.db,
		bus: input.serverPushBus,
		now: input.now,
		baseDecorator: input.modelCallPersistenceDecorator,
	})(durable);
	return captainStoppedTurnFencedModelCallPersistence(input.db, persistence);
}

function captainStoppedTurnFencedModelCallPersistence(
	db: StorageReader,
	base: ModelCallPersistence,
): ModelCallPersistence {
	return {
		resolveModelSelection: base.resolveModelSelection?.bind(base),
		allocateIds: (allocation) => base.allocateIds(allocation),
		writeArtifact: (artifact) => base.writeArtifact(artifact),
		appendEvent(event) {
			const turnId = event.provenance.turn_id;
			const turn = turnId
				? (db.sqlite
						.prepare(`
							SELECT turn_row.turn_id, turn_row.status, actor.actor_kind
							FROM turns turn_row
							LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
							WHERE turn_row.turn_id=?
						`)
						.get(turnId) as
						| { turn_id: string; status: string; actor_kind: string | null }
						| undefined)
				: undefined;
			const turnIsTerminal =
				turn?.status === "completed" ||
				turn?.status === "failed" ||
				turn?.status === "cancelled" ||
				turn?.status === "interrupted";
			if (
				event.event_type === "model.model_call.started" &&
				turn?.actor_kind === "captain" &&
				turn.status !== "running"
			) {
				throw new CaptainExecutionStoppedError();
			}
			if (event.event_type !== "model.model_call.started") {
				const row = db.sqlite
					.prepare(`
						SELECT operation.operation_status
						FROM model_calls call
						JOIN operations operation
						  ON operation.operation_id=call.model_call_id
						WHERE call.model_call_id=?
					`)
					.get(event.model_call_id) as { operation_status: string } | undefined;
				if (event.model_call_id !== event.operation_id) {
					throw new Error(
						`Captain ModelCall ${event.model_call_id} operation identity changed.`,
					);
				}
				if (
					row &&
					event.event_type !== "model.model_call.retry_state" &&
					(row.operation_status === "finished" ||
						row.operation_status === "crashed")
				) {
					return;
				}
				if (turn?.actor_kind === "captain" && turnIsTerminal) {
					if (
						row?.operation_status === "starting" ||
						row?.operation_status === "running"
					) {
						throw new Error(
							`Terminal Captain Turn ${turn.turn_id} retained a running ModelCall.`,
						);
					}
					return;
				}
			}
			return base.appendEvent(event);
		},
	};
}

function captainGraphGeneratorAdapterError(error: {
	message: string;
	recovery_hint?: string;
}): string {
	return error.recovery_hint
		? `${error.message} ${error.recovery_hint}`
		: error.message;
}
