import { cleanupDeadScratchNamespaces } from "../../tools";
import { prepareSessionRuntimeStartup } from "../../storage";
import { sampleSessionReopenReportSync, collectReopenKillResultsSync, collectReopenRecoveryResults,
	collectReopenReminderResultsSync, collectReopenDetachedResultSync, sealSessionReopenReport, type ReopenReportSample } from "../../storage";
import { createWorkspaceMcpRuntime, detachWorkspaceMcpContext } from "../runtime/workspaceMcpRuntime";
import { deliverAgentSpawnNoticesAndKick, deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "../captain/captainRuntimeNotices";
import { recoverSessionKillAtStartup } from "../sessions/sessionKillCleanup";
import type { McpClientFactory } from "../../mcp";
import { readCommandByIdSync, readSessionExecutionStateSync, updateConversationTitle } from "../../storage";
import { closePhase } from "./closePhases";
import { isSessionRuntimeClosingYield } from "../../execution";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../captain/captainFlowTerminalNotices";
import { reattachCaptainFlowRunWaiters, settleDetachedShellCalls } from "../captain/captainFlowRunReattach";
import { resumeQueuedFlowRun } from "../sessions/sessionExecutionCommands";
import { checkOrphanAsyncSourcesAfterStartup } from "../runtime/orphanAsyncCheck";
import { checkCaptainReminders } from "../runtime/reminderWatch";
import { createConfiguredSkillContextFactory } from "../operations/skillCapability";
import { existsSync, readdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { warnIfRipgrepMissing } from "../../tools";
import type {
	LoadProjectConfigResult,
	ResolvedModelRuntimeConfig,
} from "../../config";
import {
	createTeammateRegistry,
	lookupWorkspaceStoragePaths,
	executionLimitsFromConfig,
	loadProjectConfig,
	resolveDefaultProductModelRuntimeConfig,
} from "../../config";
import { commandResultDTOSchema, resolveModelLimits } from "../../core";
import {
	createBackgroundFlowRunRuntimeDrainer,
	type FlowRunModelCancellationRegistry,
} from "../../execution";
import {
	createDotLayoutEngine,
	type GraphLayoutCache,
	type GraphLayoutDTO,
} from "../../graphCanvas";
import type {
	AdapterStreamInput,
	ModelCallPersistenceDecorator,
	ModelCapabilities,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelStreamEvent,
} from "../../model";
import {
	closeSessionDb,
	ensureCaptainActorConversation,
	newStorageId,
	openSessionDb,
	recoverSessionStartup,
	type StartupRecoveryResult,
	type SessionDbHandle,
} from "../../storage";
import {
	type CreateWebFetchToolHandlerInput,
	createFileSystemToolHandlers,
	type FileSystemToolHandlersInput,
	type ImageGenerationBackend,
	ShellProcessSupervisor,
	type WebSearchBackend,
} from "../../tools";
import type { AppServerContext } from "./contextTypes";
import type { SessionCreateService } from "../sessions/sessionCommands";
import { createDurableGraphPreviewStore } from "../graphs/graphPreviewStore";
import {
	type AppServerNodeHttpListener,
	type ListenAppServerNodeHttpServerInput,
	listenAppServerNodeHttpServer,
} from "../http/nodeListener";
import { createProductImageRuntimeCapabilities } from "../settings/imageRuntimeCapabilities";
import { createSettingsService, SettingsServiceError } from "../settings/settingsService";
import { applyHostModelLimits, applySettingsModelLimits, mergeRemoteModelLimits, type ModelLimitsOverrides } from "../../core";
import {
	acquireModelProxyBridgeLease,
	createModelProxyFetch,
	fetchCodexModelCatalog,
	readCodexModelCatalogCache,
} from "../../model";
import { assertSettingsSessionIdle, createSettingsRuntimeGate, waitForSettingsRuntimeIdle } from "../settings/settingsRuntime";
import { createInMemoryServerPushBus } from "../live";
import { publishConversationTargetUpdated, publishFlowRunTargetUpdated } from "../live/publish";
import { generateSessionTitle } from "../sessions/sessionTitle";
import { createProviderBackedCaptainGraphGeneratorAppServerContext } from "./createAppServerContext";
import {
	createCaptainGraphGeneratorProjectContextFileProvider,
} from "../captain/captainGraphProjectContext";
import { createProjectContextFileReader } from "../captain/captainGraphProjectContext";
import { createProductHostFlowRunScheduler } from "../runtime/runtimeKick";
import { createDraftSessionAdmission } from "../../storage";
import { cleanupOrphanDraftHelpers, createWorkspaceSessionCatalog, deletePersistedSession } from "../../storage";
import { createWorkspaceRouteHandler } from "../http/workspaceRoutes";
import { createWorkspaceFileRouteHandler } from "../http/workspaceFileRoutes";
import { createWorkspaceExplorerRouteHandler } from "../http/workspaceExplorerRoutes";
import { createRemoteAuthGate, type RemoteAuthConfig } from "../http/remoteAuth";
import { createStaticWebRouteHandler } from "../http/staticWebRoutes";
import { createWorkspaceTeammateService } from "../settings/workspaceTeammateService";
import { createSetupService } from "../setup/setupService";
import { createDictationService } from "../dictation/dictationService";
import { captureRuntimeModelSelection } from "../settings/modelSelection";
import { resolveRuntimeModelRefs } from "../../model";
import { createProductWebRuntimeCapabilities } from "../settings/webRuntimeCapabilities";

import {
	type ProductSessionRuntime,
	closeProductSessionRuntime,
	closeReplayProductServerResources,
	createReplayAppServerCancellation,
	createReplayProductServerClose,
	disposeReplacedProductSessionRuntime,
	replayModelCancellation,
	replayProductServerCloseTasks,
	settleReplayListenerStartupFailure,
	settleReplayPartialSessionConstructionFailure,
	shutdownProductSessionExecutionWaiters,
} from "./serverResourceClose";

export {
	createReplayAppServerCancellation,
	createReplayProductServerClose,
	settleReplayAppServerCloseTasks,
	settleReplayListenerStartupFailure,
	settleReplayPartialSessionConstructionFailure,
	settleReplaySessionCloseTasks,
	shutdownProductSessionExecutionWaiters,
} from "./serverResourceClose";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3210;
const DEFAULT_SESSION_ID = "default";
const PRODUCT_SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/;
const UNCONFIGURED_PROVIDER_ID = "nimblings-unconfigured";
const UNCONFIGURED_MODEL_ID = "unconfigured";

function createProductBackgroundDrainerCallbacks(
	context: AppServerContext,
): Pick<
	Parameters<typeof createBackgroundFlowRunRuntimeDrainer>[0],
	"onFlowRunUpdated" | "onError"
> {
	return {
		async onFlowRunUpdated(update) {
			await publishFlowRunTargetUpdated(context, {
				flowRunId: update.flowRunId,
				latestEventSeq: update.latestEventSeq,
				serverMessageId: `server_push_drainer_${update.flowRunId}_${update.latestEventSeq}`,
			});
			deliverCaptainFlowRunTerminalNoticesAndKick(context, update.flowRunId);
		},
		async onError(diagnostic) {
			console.error(
				`[nimblings] FlowRun drainer ${diagnostic.phase} failed${diagnostic.flowRunId ? ` for ${diagnostic.flowRunId}` : ""}:`,
				diagnostic.error instanceof Error
					? diagnostic.error.message
					: String(diagnostic.error),
			);
		},
	};
}

export type StartNimblingsServerInput = {
	/** Explicit transport seam for isolated integration tests and embedders. */
	mcpClientFactory?: McpClientFactory;
	workspaceRoot?: string;
	sessionId?: string;
	host?: string;
	trustedHosts?: readonly string[];
	port?: number;
	/** Built WebUI directory (e.g. dist/web) to serve directly from this single port. */
	webDistDir?: string;
	/** Optional remote access password auth gate. */
	remoteAuth?: RemoteAuthConfig;
	/** External URL (e.g. https://nim.example.com) when behind a reverse proxy or tunnel. */
	publicUrl?: string;
	configPath?: string;
	globalConfigPath?: string;
	/** Embedding/test home for default skill folders; normal startup uses the user home. */
	skillUserHome?: string;
	liveProviderCalls?: boolean;
	/** Name a Session from its first input with one Captain-model request; defaults to on with live provider calls. */
	generateSessionTitles?: boolean;
	/** Optional embedding/test override; normal CLI startup uses project config. */
	modelAdapters?: readonly ModelProviderAdapter[];
	/** Optional embedding/test override for Flow/child model work. */
	model?: ModelProviderRef;
	/** Optional embedding/test per-model limits applied on top of project Settings (e.g. the replay model's window). */
	modelLimits?: ModelLimitsOverrides;
	/** Optional embedding/test override for Captain GraphGenerator work. */
	graphGeneratorModel?: ModelProviderRef;
	/** Request-bound behavioral selector factory for Captain recording/replay. */
	captainRecordingRequestMatchKey?: Parameters<
		typeof createProviderBackedCaptainGraphGeneratorAppServerContext
	>[0]["recordingRequestMatchKey"];
	/** Request-bound behavioral selector factory for AINode recording/replay. */
	aiNodeRecordingRequestMatchKey?: Parameters<
		typeof createProviderBackedCaptainGraphGeneratorAppServerContext
	>[0]["aiNodeRecordingRequestMatchKey"];
	/** Replay-only shell ownership seam; absent during ordinary product startup. */
	shellSupervisor?: ShellProcessSupervisor;
	/** Replay/embedding-only managed scratch root override; normal startup uses OS tmpdir. */
	scratchBaseDir?: string;
	/** Replay-only File mutation boundary; absent during ordinary product startup. */
	replayMutationBoundary?: FileSystemToolHandlersInput["replayMutationBoundary"];
	/** Replay-only close policy; waits for runtime quiescence before returning. */
	replayWaitForQuiescence?: boolean;
	/** Replay-only cancellation shared with HTTP work and Captain model generation. */
	replayCancellationSignal?: AbortSignal;
	/** Optional already-durable ModelCall observer; normalized Replay supplies it. */
	modelCallPersistenceDecorator?: ModelCallPersistenceDecorator;
	/** Optional supported Web search adapter for embedding and offline tests. */
	webSearchBackend?: WebSearchBackend;
	/** Optional fetch DNS/transport seam for embedding and offline tests. */
	webFetchRuntime?: CreateWebFetchToolHandlerInput;
	/** Optional image-generation backend for embedding and offline tests. */
	imageGenerationBackend?: ImageGenerationBackend;
	/** Optional embedding gate after Session DB open and before startup recovery. */
	beforeSessionRuntimeStart?: (
		input: Readonly<{
			sessionId: string;
			db: SessionDbHandle;
		}>,
	) => void | Promise<void>;
	/** Explicit offline-test capability; never read from project config or HTTP. */
	testCheckpointTakeover?: (input: Readonly<{ sessionId: string; db: SessionDbHandle; context: AppServerContext }>) =>
		StartupRecoveryResult | undefined | Promise<StartupRecoveryResult | undefined>;
	now?: () => string;
};

export type StartedNimblingsServer = {
	workspaceRoot: string;
	nimblingsDir: string;
	configPath: string;
	sessionId: string;
	db: SessionDbHandle;
	context: AppServerContext;
	config: LoadProjectConfigResult;
	modelRuntime: Readonly<{
		source: "project_config" | "built_in_default" | "invalid_project_config";
		config?: ResolvedModelRuntimeConfig;
	}>;
	listener: AppServerNodeHttpListener;
	url: string;
	/** Embedding-only lookup for a Session already opened by this product host. */
	getSessionDb(sessionId: string): SessionDbHandle | undefined;
	/**
	 * Explicit Replay-only lifecycle. This is absent from ordinary product hosts.
	 * It quiesces owned work and closes storage without recording a normal stop,
	 * so the replacement product runtime owns crash detection and recovery.
	 */
	replayLifecycle?: Readonly<{
		/** Stop scheduling and join background/Captain work at the final Replay export boundary. */
		waitForBackgroundWork(): Promise<void>;
		closeUncleanForRestart(): Promise<void>;
	}>;
	close(): Promise<void>;
};

export async function runProductSessionStartupSequence<TRecovery = void>(
	input: Readonly<{
		sessionId: string;
		db: SessionDbHandle;
		beforeSessionRuntimeStart?: StartNimblingsServerInput["beforeSessionRuntimeStart"];
		/** Only a test host can substitute a fully reattached, otherwise quiet snapshot. */
		testCheckpointTakeover?: () => TRecovery | undefined | Promise<TRecovery | undefined>;
		/** The Session clock for what the Kill recovery stamps; the real time when absent. */
		now?: () => string;
		recover?: (report?: ReopenReportSample) => TRecovery | Promise<TRecovery>;
		startRuntime(recovery: TRecovery | undefined, report?: ReopenReportSample): void | Promise<void>;
	}>,
): Promise<void> {
	await input.beforeSessionRuntimeStart?.({
		sessionId: input.sessionId,
		db: input.db,
	});
	const takeover = input.testCheckpointTakeover ? await input.testCheckpointTakeover() : undefined;
	// A Session Kill that was recorded but whose cleanup never finished (the host went down) is finished first: its remaining steps
	// are written as not running / unknown, so that no queue, notice scan, reminder timer or Flow recovery below starts while the
	// Session still reads as being killed, and nothing the Kill stopped runs again.
	// An explicit offline checkpoint continues its copied, still-open execution epoch.
	// Starting a new epoch would hold all subsequent notices for a user reopen input.
	// Ordinary startup always records its real lost/opened boundary as before.
	if (takeover === undefined) prepareSessionRuntimeStartup(input.db, input.now?.());
	const report = takeover === undefined ? sampleSessionReopenReportSync(input.db) : undefined;
	const killSteps = recoverSessionKillAtStartup(input.db, input.now);
	collectReopenKillResultsSync(input.db, report, killSteps);
	const recovery = takeover ?? await input.recover?.(report);
	await input.startRuntime(recovery, report);
}

export async function resumeRecoveredCaptainAndAgentWork(
	context: AppServerContext,
	recovery: StartupRecoveryResult | undefined,
): Promise<void> {
	if (!recovery) return;
	if (readSessionExecutionStateSync(context.db).status !== "running") return;
	await resumeAppliedCaptainTurnsForStartup(context, recovery.captainTurnIds);
	if (recovery.agentTurnIds.length > 0) {
		if (!context.agentRuntime) {
			throw new Error("Fresh Agent startup recovery service is unavailable.");
		}
		await context.agentRuntime.drainReadyTurns();
	}
	// A recovered child Agent may have atomically settled its source Tool and
	// changed an applied Captain parent from waiting_agent back to queued. Ordinary
	// queue kicking cannot see an already-applied Command, so reclaim that exact
	// durable Turn through the same Captain recovery entry after Agent drainage.
	await resumeAppliedCaptainTurnsForStartup(
		context,
		readAppliedCaptainTurnIds(context),
	);
}

export async function resumeAppliedCaptainTurnsForStartup(
	context: AppServerContext,
	turnIds: readonly string[],
): Promise<void> {
	if (turnIds.length > 0 && !context.captainInteractionService?.recoverTurn) {
		throw new Error("Fresh Captain startup recovery service is unavailable.");
	}
	for (const turnId of turnIds) {
		const outcome = await context.captainInteractionService?.recoverTurn?.(turnId);
		if (!outcome || outcome.kind === "unresolved") {
			throw (
				outcome?.error ??
				new Error(`Fresh Captain startup recovery remained unresolved: ${turnId}`)
			);
		}
	}
}

function readAppliedCaptainTurnIds(context: AppServerContext): string[] {
	return (
		context.db.sqlite
			.prepare(`
				SELECT turn_row.turn_id FROM commands command
				JOIN turns turn_row ON turn_row.turn_id=command.applied_turn_id
				JOIN actors actor ON actor.actor_id=turn_row.actor_id
				WHERE command.command_type IN (
				  'captain.send_message','turn.retry_interrupted'
				)
				  AND command.status='applied' AND actor.actor_kind='captain'
				  AND turn_row.status IN ('queued','running')
				ORDER BY turn_row.ready_event_seq, turn_row.turn_id
			`)
			.all() as Array<{ turn_id: string }>
	).map((row) => row.turn_id);
}

/**
 * What Captain is owed after a restart, in this order (a test pins it): the calls that were open at the restart are settled
 * first (a graph.run waits on its exact Flow again; a call the user moved to the background gets its one result), so that the scans below see
 * their deliveries; then the Flow end, spawn, Shell, Teammate and reminder notices are scanned once each; the Captain queues are
 * kicked last.
 */
export async function runCaptainStartupDeliveries(context: AppServerContext, isClosing: () => boolean = () => false, report?: ReopenReportSample): Promise<void> {
	// Shell calls the user moved to the background whose result was never stored are settled once as moved, not crashed.
	settleDetachedShellCalls(context, id => collectReopenDetachedResultSync(context.db, report, id));
	// Captain graph.run calls admitted before the restart wait on their exact Flow again.
	reattachCaptainFlowRunWaiters(context, isClosing);
	// Flows that ended before the restart and were never told to Captain (the ones a graph.run above waits on return it themselves).
	deliverCaptainFlowRunTerminalNoticesAndKick(context);
	// Notify results that ended before the restart and never reached Captain or the Teammate that started them, once each.
	deliverAgentSpawnNoticesAndKick(context);
	// Async Shell commands that ended (or were lost) before the restart and never reached Captain, once each.
	deliverCaptainRuntimeNoticesAndKick(context);
	// The same for the commands a named Teammate started, queued in that Teammate's own conversation.
	deliverTeammateRuntimeNoticesAndKick(context);
	// Reminders Captain scheduled: those whose time passed while the host was down fire now (and reach Captain once); the timer is armed for the rest.
	const firedReminders = checkCaptainReminders(context);
	collectReopenReminderResultsSync(context.db, report, firedReminders);
	// Each Teammate's queue (direct chat messages, notices) kept across the restart: nothing else starts it when no recovered
	// Turn or new notice does. Started beside Captain's queue, not after it: Captain's queue waits for its whole Turn.
	if (!isClosing() && context.agentRuntime) {
		void context.agentRuntime.drainReadyTurns().catch((error: unknown) => {
			if (isSessionRuntimeClosingYield(error)) return;
			console.error("[nimblings] Teammate queues did not start after the restart:", error);
		});
	}
	if (!isClosing()) await kickRecoveredCaptainQueues(context);
}

async function kickRecoveredCaptainQueues(context: AppServerContext): Promise<void> {
	if (!context.captainInteractionService?.kickCaptainQueue) return;
	const conversationIds = (
		context.db.sqlite
			.prepare(`
				SELECT conversation.conversation_id
				FROM conversations conversation
				JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
				WHERE actor.actor_kind='captain'
				ORDER BY conversation.conversation_id
			`)
			.all() as Array<{ conversation_id: string }>
	).map((row) => row.conversation_id);
	for (const conversationId of conversationIds) {
		await context.captainInteractionService.kickCaptainQueue(conversationId);
	}
}

export type StartedNimblingsWorkspaceServer = Omit<StartedNimblingsServer, "sessionId" | "db" | "context"> & {
	trustedHosts: ReadonlySet<string>;
	addTrustedHost(host: string): void;
	sessionId?: string;
	db?: SessionDbHandle;
	context?: AppServerContext;
};

/** Explicit embedding entry point retains eager Session/Replay construction. */
export async function startNimblingsServer(input: StartNimblingsServerInput = {}): Promise<StartedNimblingsServer> {
	return await startNimblingsHost(input, false) as StartedNimblingsServer;
}

/** Ordinary product startup has only Workspace services until a valid first Send. */
export function startNimblingsWorkspaceServer(input: StartNimblingsServerInput = {}): Promise<StartedNimblingsWorkspaceServer> {
	return startNimblingsHost(input, true);
}

async function startNimblingsHost(input: StartNimblingsServerInput, lazy: boolean): Promise<StartedNimblingsWorkspaceServer> {
	cleanupDeadScratchNamespaces({ baseDir: input.scratchBaseDir });
	if (input.testCheckpointTakeover && input.liveProviderCalls !== false)
		throw new Error("Checkpoint takeover requires an explicitly configured offline test host.");
	if (!input.replayWaitForQuiescence) warnIfRipgrepMissing();
	const requestedInitialId = input.sessionId ? requireProductSessionId(input.sessionId) : undefined;
	const sessionId = lazy ? requestedInitialId : requestedInitialId ?? DEFAULT_SESSION_ID;
	const workspaceRoot = resolve(input.workspaceRoot ?? process.cwd());
	const nimblingsDir = join(workspaceRoot, ".nimblings");
	let config = await loadProjectConfig({
		projectRoot: workspaceRoot,
		configPath: input.configPath,
		globalConfigPath: input.globalConfigPath,
		userHome: input.skillUserHome,
	});
	let modelRuntime = productModelRuntime(config);
	// Layers stay separate so a family entry in Settings still applies under an exact host entry.
	applySettingsModelLimits(modelRuntime.config?.modelLimits);
	applyHostModelLimits(input.modelLimits);
	const proxyBridgeLease = acquireModelProxyBridgeLease();
	let proxyLeaseTransferred = false;
	try {
	const allowLiveHostDiscovery =
		!input.modelAdapters &&
		input.liveProviderCalls !== false &&
		input.replayWaitForQuiescence !== true;
	const initialCodexAdmitted =
		allowLiveHostDiscovery &&
		config.config.localOAuthAdmissions?.openai === true &&
		modelRuntime.config?.providers.openai?.authSource === "codex_chatgpt";
	if (initialCodexAdmitted) {
		await applyCodexModelCatalogLimits(modelRuntime, input);
	}
	const settingsRuntimeGate = createSettingsRuntimeGate();
	const workspaceMcp = createWorkspaceMcpRuntime({clientFactory: input.mcpClientFactory, now: input.now});
	const configuredMcpServers = (loaded: LoadProjectConfigResult) => input.replayWaitForQuiescence === true ? [] : loaded.config.mcpServers;
	let settingsApplyGeneration = 0;
	const settingsService = await createSettingsService({
		projectRoot: workspaceRoot, configPath: input.configPath, globalConfigPath: input.globalConfigPath,
		userHome: input.skillUserHome, activeRevisions: config.source.revisions,
		allowNetworkDiscovery: allowLiveHostDiscovery,
		allowHostDiscovery: allowLiveHostDiscovery,
		readMcpRuntime: () => workspaceMcp.read(),
		reconnectMcpRuntime: (serverId, assertCurrent) => settingsRuntimeGate.apply(async () => {
			for (const runtime of sessions.values()) assertSettingsSessionIdle(runtime.context);
			assertCurrent();
			await workspaceMcp.reconnect(serverId);
		}),
		applyRuntime: (nextConfig, assertCurrent) => settingsRuntimeGate.apply(async () => {
			if (openingSessions.size) throw new SettingsServiceError(409, "A Session is opening. Retry after it is ready.");
			const previous = [...sessions.entries()];
			for (const [, runtime] of previous) assertSettingsSessionIdle(runtime.context);
			const generation = ++settingsApplyGeneration;
			const prepared = new Map<string, ProductSessionRuntime>();
			const stoppedDrainers = new Map<ProductSessionRuntime, Promise<unknown>>();
			let committed = false;
			let mcpChanged = false;
			let settingsLayerSwapped = false;
			try {
				// A lazy recovery continuation may still start the old drainer. Join it
				// before stopping or replacing that runtime, under the same bounded gate.
				await waitForSettingsRuntimeIdle(Promise.all(previous.map(([, runtime]) => runtime.startupWork)));
				for (const [, runtime] of previous) assertSettingsSessionIdle(runtime.context);
				// Joining the drainer also joins late Flow completion / Captain notifications.
				for (const [, runtime] of previous) stoppedDrainers.set(runtime, runtime.drainer?.stop() ?? Promise.resolve());
				await waitForSettingsRuntimeIdle(Promise.all([...stoppedDrainers.values()]));
				for (const [, runtime] of previous) assertSettingsSessionIdle(runtime.context);
				await waitForSettingsRuntimeIdle(Promise.all(previous.map(async ([, runtime]) => {
					await runtime.context.captainInteractionService?.waitForIdle?.();
					await runtime.agentRuntime.waitForIdle();
					await runtime.context.shellProcessExitObserver?.waitForIdle();
				})));
				// Replacement contexts resolve their model limits now, so the new Settings layer must already be registered.
				settingsLayerSwapped = true;
				applySettingsModelLimits(productModelRuntime(nextConfig).config?.modelLimits);
				for (const [id, runtime] of previous) {
					prepared.set(id, await createProductSessionRuntime(id, undefined, { previous: runtime, config: nextConfig }));
				}
				for (const [, runtime] of previous) assertSettingsSessionIdle(runtime.context);
				assertCurrent();
				await workspaceMcp.configure(configuredMcpServers(nextConfig));
				mcpChanged = true;
				assertCurrent();
				// No await between the final revision/idle checks and replacing every context.
				config = nextConfig;
				modelRuntime = productModelRuntime(nextConfig);
				applySettingsModelLimits(modelRuntime.config?.modelLimits);
				for (const [id, runtime] of prepared) sessions.set(id, runtime);
				committed = true;
				for (const runtime of prepared.values()) {
					runtime.drainer?.start();
					// The replaced context's reminder timer was disposed with it: fire what came due meanwhile and arm the new one.
					checkCaptainReminders(runtime.context);
				}
				listener?.disconnectLiveStreams?.();
			} finally {
				if (!committed && settingsLayerSwapped) applySettingsModelLimits(modelRuntime.config?.modelLimits);
				if (!committed && mcpChanged) await workspaceMcp.configure(configuredMcpServers(config));
				const retired = committed ? previous.map(([, runtime]) => runtime) : [...prepared.values()];
				await Promise.all(retired.map(disposeReplacedProductSessionRuntime));
				if (!committed) for (const [id, runtime] of previous) {
					// Never overlap a replacement loop with a still-unwinding kick.
					void stoppedDrainers.get(runtime)?.then(() => {
						if (!settingsRuntimeGate.isClosing() && generation === settingsApplyGeneration && sessions.get(id) === runtime) runtime.drainer?.start();
					}).catch(() => { console.error("[nimblings] Settings rollback drainer did not settle."); });
				}
			}
		}),
	});
	const setupService = createSetupService({
		projectRoot: workspaceRoot,
		configPath: input.configPath,
		globalConfigPath: input.globalConfigPath,
		userHome: input.skillUserHome,
		settingsService,
		allowHostDiscovery: allowLiveHostDiscovery,
	});
	const dictationService = createDictationService({
		projectRoot: workspaceRoot,
		configPath: input.configPath,
		globalConfigPath: input.globalConfigPath,
		userHome: input.skillUserHome,
		allowHostDiscovery: allowLiveHostDiscovery,
	});
	const fallbackModel: ModelProviderRef = {
		provider_id: UNCONFIGURED_PROVIDER_ID,
		model_id: UNCONFIGURED_MODEL_ID,
	};
	const teammateRegistry = createTeammateRegistry({ now: input.now });
	const serverPushBus = createInMemoryServerPushBus();
	const graphLayouts = new Map<string, GraphLayoutDTO>();
	const graphLayoutCache: GraphLayoutCache = {
		get: (key) => Promise.resolve(graphLayouts.get(key) ?? null),
		put: (key, layout) => {
			if (!graphLayouts.has(key) && graphLayouts.size >= 128) {
				const oldest = graphLayouts.keys().next().value;
				if (oldest) graphLayouts.delete(oldest);
			}
			graphLayouts.set(key, layout);
			return Promise.resolve();
		},
	};
	const graphLayoutEngine = createDotLayoutEngine();
	const sessions = new Map<string, ProductSessionRuntime>();
	const openingSessions = new Map<string, Promise<ProductSessionRuntime>>();
	const deletingSessions = new Set<string>();
	const requests = new Map<string, Set<{ ready: Promise<void>; close?: () => void }>>();

	// Drain requests that already own this Session, including upload admission.
	// Live streams signal readiness at headers and can then be closed individually.
	function beginSessionRequest(id: string) {
		if (deletingSessions.has(id)) throw new SettingsServiceError(409, "This session is being deleted.");
		const active = requests.get(id) ?? new Set();
		requests.set(id, active);
		let ready!: () => void;
		const request = { ready: new Promise<void>(resolve => { ready = resolve; }), close: undefined as (() => void) | undefined };
		active.add(request);
		return {
			live(close: () => void) { request.close = close; ready(); },
			end() {
				ready();
				active.delete(request);
				if (!active.size) requests.delete(id);
			},
		};
	}

	async function deleteSession(id: string) {
		if (deletingSessions.has(id)) return { status: "session_in_use" as const, session_id: id };
		deletingSessions.add(id);
		try {
			const active = [...(requests.get(id) ?? [])];
			await Promise.all(active.map(request => request.ready));
			for (const request of active) request.close?.();
			await openingSessions.get(id)?.catch(() => undefined);
			titleRequests.get(id)?.abort();
			const runtime = sessions.get(id);
			if (runtime) await closeProductSessionRuntime(runtime, { sessionId: id, sessions });
			const accepted = admission.takeSessionDb(id);
			if (accepted) await closeSessionDb(accepted);
			return deletePersistedSession({ project_root: workspaceRoot, session_id: id });
		} finally {
			deletingSessions.delete(id);
		}
	}
	if (!input.modelAdapters && input.liveProviderCalls !== false) {
		await settingsService.warmupProviderCatalog?.();
	}
	// Transfer accepted storage ownership before asynchronous context construction.
	const openingDbs = new Map<string, SessionDbHandle>();
	const getOpenDb = (id: string) => sessions.get(id)?.db ?? openingDbs.get(id);
	cleanupOrphanDraftHelpers(workspaceRoot);
	const catalog = createWorkspaceSessionCatalog({ project_root: workspaceRoot, getOpenDb });
	const admission = createDraftSessionAdmission({ project_root: workspaceRoot, getOpenDb });
	function workspaceModelSelections() {
		const runtimeConfig = productModelRuntime(config).config;
		const refs = resolveRuntimeModelRefs({ runtimeConfig,
			flowRuntimeModel: input.model ?? (runtimeConfig ? undefined : fallbackModel),
			captainGraphGeneratorModel: input.graphGeneratorModel ?? input.model ?? (runtimeConfig ? undefined : fallbackModel) });
		const selection = captureRuntimeModelSelection({ scope: "agent", model: refs.captainGraphGeneratorModel, runtimeConfig, customAdapters: input.modelAdapters });
		return { runtimeModelSelections: { agent: selection, captain: { ...selection, scope: "captain" as const } } };
	}
	function onTeammatesChanged() {
		for (const [id, runtime] of sessions) publishConversationTargetUpdated(runtime.context, {
			conversationId: "conversation_captain", serverMessageId: newStorageId("server_push"),
			extraReadModelHints: [{ kind: "teammate_list", session_id: id }],
		});
	}
	const workspaceTeammates = createWorkspaceTeammateService({
		projectRoot: workspaceRoot, registry: teammateRegistry,
		modelSelections: workspaceModelSelections,
		onChanged: onTeammatesChanged,
	});
	const replayCancellation =
		input.replayWaitForQuiescence === true
			? createReplayAppServerCancellation(input.replayCancellationSignal)
			: undefined;
	const replayCancellationSignal =
		replayCancellation?.signal ?? input.replayCancellationSignal;
	let sessionCreationService: SessionCreateService;

	async function openProductSession(
		sessionId: string,
		title?: string,
	): Promise<ProductSessionRuntime> {
		requireProductSessionId(sessionId);
		if (deletingSessions.has(sessionId)) throw new SettingsServiceError(409, "This session is being deleted.");
		const existing = sessions.get(sessionId);
		if (existing) return existing;
		const pending = openingSessions.get(sessionId);
		if (pending) return pending;

		const opening = createProductSessionRuntime(sessionId, title, undefined, admission.takeSessionDb(sessionId));
		openingSessions.set(sessionId, opening);
		try {
			return await opening;
		} finally {
			openingSessions.delete(sessionId);
			openingDbs.delete(sessionId);
		}
	}

	async function createProductSessionRuntime(
		sessionId: string,
		title?: string,
		replacement?: { previous: ProductSessionRuntime; config: LoadProjectConfigResult },
		acceptedDb?: SessionDbHandle,
	): Promise<ProductSessionRuntime> {
		const runtimeConfig = replacement?.config ?? config;
		const modelRuntimeConfig = productModelRuntime(runtimeConfig).config;
		const productWebCapabilities = createProductWebRuntimeCapabilities({
			modelRuntimeConfig,
			liveProviderCalls: input.liveProviderCalls ?? true,
			replayMode: input.replayWaitForQuiescence === true,
			searchBackend: input.webSearchBackend,
			modelAdapters: input.modelAdapters,
			fetch: input.webFetchRuntime,
		});
		const productImageCapabilities = createProductImageRuntimeCapabilities({
			modelRuntimeConfig,
			imageGenerationConfig: runtimeConfig.config.imageGeneration,
			liveProviderCalls: input.liveProviderCalls ?? true,
			replayMode: input.replayWaitForQuiescence === true,
			workspaceRoot,
			backend: input.imageGenerationBackend,
		});
		assertNoCaseVariantSessionDb(workspaceRoot, sessionId);
		const db = replacement?.previous.db ?? acceptedDb ?? (
			await openSessionDb({
				session_id: sessionId,
				project_root: workspaceRoot,
			})
		).db;
		if (!replacement) openingDbs.set(sessionId, db);
		let constructionContext: AppServerContext | undefined;
		try {
			if (!replacement) await ensureCaptainSessionFacts(db, title, input.now);
			const readProjectContext = createProjectContextFileReader();
			let modelCancellationRegistry: FlowRunModelCancellationRegistry | undefined;
			const configuredContextFactory = await createConfiguredSkillContextFactory({
				db, projectRoot: workspaceRoot, now: input.now,
				skillCaptainConfig: { skills: runtimeConfig.config.skills, source: runtimeConfig.source, diagnostics: runtimeConfig.config.skills.diagnostics },
			});
			const contextFactory = (contextInput: Parameters<typeof configuredContextFactory>[0]) => {
				const context = workspaceMcp.attach(contextInput, configuredContextFactory);
				// Keep partial construction reachable if later Captain wiring fails.
				constructionContext = context;
				return context;
			};
			const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
				contextFactory,
				sessionId,
				db,
				projectRoot: workspaceRoot,
				ids: { next: newStorageId },
				now: input.now,
				runtimeLimits: executionLimitsFromConfig(runtimeConfig.config.runtimeLimits),
				captainRuntimeLimits: {
					maxModelCallsPerTurn:
						runtimeConfig.config.runtimeLimits.maxCaptainModelCallsPerTurn,
					maxToolInvocationsPerTurn:
						runtimeConfig.config.runtimeLimits.maxCaptainToolInvocationsPerTurn,
				},
				modelRuntimeConfig,
				model: input.model ?? (modelRuntimeConfig ? undefined : fallbackModel),
				graphGeneratorModel:
					input.graphGeneratorModel ??
					input.model ??
					(modelRuntimeConfig ? undefined : fallbackModel),
				modelAdapters:
					input.modelAdapters ??
					(modelRuntimeConfig
						? Object.entries(modelRuntimeConfig.providers)
								.filter(([, provider]) => provider?.authSource === "unavailable")
								.map(([providerId]) => new UnconfiguredModelProviderAdapter(providerId))
						: [new UnconfiguredModelProviderAdapter()]),
				liveProviderCalls: input.liveProviderCalls ?? true,
				teammateRegistry: teammateRegistry,
				onTeammatesChanged,
				graphLayoutEngine,
				graphLayoutCache,
				graphPreviewStore: createDurableGraphPreviewStore(db),
				projectContextProvider:
					createCaptainGraphGeneratorProjectContextFileProvider(),
				sessionProjectContextProvider: readProjectContext,
				recordingRequestMatchKey: input.captainRecordingRequestMatchKey,
				aiNodeRecordingRequestMatchKey: input.aiNodeRecordingRequestMatchKey,
				...(input.modelLimits ? { modelLimits: input.modelLimits } : {}),
				modelCallPersistenceDecorator: input.modelCallPersistenceDecorator,
				...(replayCancellationSignal
					? {
							modelCancellation: replayModelCancellation(
								replayCancellationSignal,
							),
						}
					: {}),
				serverPushBus,
				sessionCreationService,
				shellSupervisor: replacement?.previous.context.shellProcessSnapshotSource instanceof ShellProcessSupervisor
					? replacement.previous.context.shellProcessSnapshotSource : input.shellSupervisor,
				...(replacement?.previous.context.scratchManager
					? { scratchManager: replacement.previous.context.scratchManager }
					: input.scratchBaseDir
						? { scratchBaseDir: input.scratchBaseDir }
						: {}),
				extraHandlers: createFileSystemToolHandlers({
					defaultCwd: workspaceRoot,
					replayMutationBoundary: input.replayMutationBoundary,
					// image.read refuses at call time when the calling model's definition says it reads no images.
					modelAcceptsImages: (toolContext) => {
						const call = toolContext.provenance.model_call_id
							? db.sqlite.prepare("SELECT provider_id, model_id FROM model_calls WHERE model_call_id=?")
								.get(toolContext.provenance.model_call_id) as { provider_id: string; model_id: string } | null | undefined
							: undefined;
						return call ? resolveModelLimits(call).image_input : undefined;
					},
				}),
				extraCapabilities: [
					...productWebCapabilities,
					...productImageCapabilities,
				],
				onRuntimeServices(runtimeServices) {
					modelCancellationRegistry = runtimeServices.modelCancellationRegistry;
					if (replayCancellationSignal) {
						if (
							!modelCancellationRegistry.bindReplayCancellationSignal ||
							!modelCancellationRegistry.cancelAll
						) {
							throw new Error(
								"Replay Flow cancellation registry does not support structured shutdown.",
							);
						}
						modelCancellationRegistry.bindReplayCancellationSignal(
							replayCancellationSignal,
						);
					}
				},
			});
			constructionContext = context;
			const baseFlowRunScheduler = context.flowRuntimeService;
			const drainer = baseFlowRunScheduler
				? createBackgroundFlowRunRuntimeDrainer({
						db,
						flowRuntimeService: baseFlowRunScheduler,
						...createProductBackgroundDrainerCallbacks(context),
					})
				: undefined;
			if (replacement && baseFlowRunScheduler && drainer) {
				context.wakeFlowRuntime = drainer.wake;
				context.flowRuntimeService = createProductHostFlowRunScheduler({ context, baseFlowRuntimeService: baseFlowRunScheduler, drainer });
			}
			let continueStartup: (() => Promise<void>) | undefined;
			if (!replacement) await runProductSessionStartupSequence({
				sessionId,
				db,
				now: input.now,
				beforeSessionRuntimeStart: input.beforeSessionRuntimeStart,
				...(input.testCheckpointTakeover ? { testCheckpointTakeover: () => input.testCheckpointTakeover?.({ sessionId, db, context }) } : {}),
				recover: report => {
					const recovery = recoverSessionStartup({ db, now: input.now, observeReopenReport: Boolean(report) });
					collectReopenRecoveryResults(report, recovery.reopenReportItems);
					return recovery;
				},
				async startRuntime(recovery, report) {
					const startWork = async () => {
					if (settingsRuntimeGate.isClosing()) return;
					await resumeRecoveredCaptainAndAgentWork(context, recovery);
					// Recovered model work can settle after close has already stopped the drainer.
					if (settingsRuntimeGate.isClosing()) return;
					if (baseFlowRunScheduler && drainer) {
						context.wakeFlowRuntime = drainer.wake;
						context.flowRuntimeService = createProductHostFlowRunScheduler({
							context,
							baseFlowRuntimeService: baseFlowRunScheduler,
							drainer,
						});
						drainer.start();
						for (const flowRunId of recovery?.flowRunIds ?? []) {
							drainer.wake(flowRunId);
						}
					}
					await resumeQueuedFlowRun(context, () => settingsRuntimeGate.isClosing());
					if (settingsRuntimeGate.isClosing()) return;
					await runCaptainStartupDeliveries(context, () => settingsRuntimeGate.isClosing(), report);
					if (!settingsRuntimeGate.isClosing() && report?.items.length) sealSessionReopenReport(db, report, input.now?.() ?? new Date().toISOString());
					// Only after the deliveries and the queue kick: before them "not registered yet" and "not told yet" are legal. A log, no writes.
					if (!settingsRuntimeGate.isClosing()) checkOrphanAsyncSourcesAfterStartup(context, { recovery, flowSchedulerRunning: drainer?.isRunning() ?? true });
					};
					// A checkpoint may yield at its first missing authored response. Register
					// the Session before recovering its Turn so the host can export and close it.
					if (lazy || input.testCheckpointTakeover) continueStartup = startWork;
					else await startWork();
				},
			});
			if (!modelCancellationRegistry) {
				throw new Error(
					"Product Flow cancellation registry was not initialized.",
				);
			}
			if (!context.agentRuntime) {
				throw new Error("Normalized Agent runtime was not initialized.");
			}
			const runtime: ProductSessionRuntime = {
				db,
				context,
				drainer,
				agentRuntime: context.agentRuntime,
				modelCancellationRegistry,
				now: input.now ?? (() => new Date().toISOString()),
			};
			if (!replacement) sessions.set(sessionId, runtime);
			if (continueStartup) runtime.startupWork = continueStartup().catch((error: unknown) => {
				console.error(`[nimblings] Session ${sessionId} startup work failed:`, error instanceof Error ? error.message : String(error));
			});
			return runtime;
		} catch (error) {
			if (constructionContext) detachWorkspaceMcpContext(constructionContext);
			if (replacement) {
				constructionContext?.captainInteractionService?.dispose?.();
				await constructionContext?.agentRuntime?.stop();
				await constructionContext?.shellProcessExitObserver?.close();
				throw error;
			}
			if (replayCancellation) {
				await settleReplayPartialSessionConstructionFailure({
					startupError: error,
					async closeDatabase() {
						await constructionContext?.shellProcessExitObserver?.close();
						await closeSessionDb(db);
					},
				});
			}
			await constructionContext?.shellProcessExitObserver?.close();
			await closeSessionDb(db);
			throw error;
		}
	}

	sessionCreationService = {
		async createSession(createInput) {
			const targetSessionId = requireProductSessionId(
				createInput.targetSessionId,
			);
			await openProductSession(targetSessionId, createInput.title);
			return commandResultDTOSchema.parse({
				status: "completed",
				command_id: createInput.commandId,
				command_type: "session.create",
				result_ref: { kind: "session", session_id: targetSessionId },
				read_model_hint: {
					kind: "session_page",
					session_id: targetSessionId,
				},
			});
		},
	};

	// Real providers only: scripted test adapters answer the Captain, not a naming request.
	const generateSessionTitles = input.generateSessionTitles ?? input.liveProviderCalls !== false;
	const titleRequests = new Map<string, AbortController>();
	async function nameSession(id: string, title: { input: string; initial: string }): Promise<void> {
		const target = sessions.get(id)?.context.sessionTitleModel;
		if (!target || settingsRuntimeGate.isClosing() || deletingSessions.has(id)) return;
		const controller = new AbortController();
		titleRequests.set(id, controller);
		const name = await generateSessionTitle({ ...target, sessionId: id, firstInput: title.input, signal: controller.signal })
			.finally(() => { if (titleRequests.get(id) === controller) titleRequests.delete(id); });
		// Settings Apply may have replaced the runtime meanwhile; write through the current one.
		const runtime = sessions.get(id);
		if (!name || !runtime || controller.signal.aborted) return;
		if (!updateConversationTitle(runtime.db, "conversation_captain", name, input.now?.(), title.initial)) return;
		publishConversationTargetUpdated(runtime.context, {
			conversationId: "conversation_captain", serverMessageId: newStorageId("server_push"),
			extraReadModelHints: [{ kind: "session_list", session_id: id }],
		});
	}

	await workspaceMcp.configure(configuredMcpServers(config));
	const initial = sessionId && (!lazy || persistedSessionExists(workspaceRoot, sessionId))
		? await openProductSession(sessionId).catch(async (error) => {
			 replayCancellation?.cancel(); replayCancellation?.dispose(); admission.dispose(); await workspaceMcp.close(); throw error;
		}) : undefined;
	const trustedHosts = new Set<string>();
	function addTrustedHost(host: string) {
		trustedHosts.add(host.trim().toLowerCase());
	}
	input.trustedHosts?.forEach(addTrustedHost);
	for (const host of process.env.NIMBLINGS_TRUSTED_HOSTS?.split(",") ?? []) {
		if (host.trim()) addTrustedHost(host);
	}
	let parsedPublicUrl: URL | undefined;
	if (input.publicUrl) {
		parsedPublicUrl = new URL(input.publicUrl);
		if (parsedPublicUrl.protocol !== "http:" && parsedPublicUrl.protocol !== "https:") {
			throw new Error(`--public-url must use http:// or https:// (received ${input.publicUrl}).`);
		}
		addTrustedHost(parsedPublicUrl.host);
	}
	const remoteAuth = createRemoteAuthGate(
		input.remoteAuth
			? {
				...input.remoteAuth,
				secureCookie: input.remoteAuth.secureCookie ?? parsedPublicUrl?.protocol === "https:",
			}
			: undefined,
	);
	const staticWebRoute = input.webDistDir
		? createStaticWebRouteHandler({ webDistDir: input.webDistDir })
		: undefined;
	const fileAccess = {
		projectRoot: workspaceRoot,
		activeDbPaths: () => [
			...Array.from(sessions.values(), runtime => runtime.db.session.db_path),
			...Array.from(openingDbs.values(), db => db.session.db_path),
		],
	};
	const files = createWorkspaceFileRouteHandler(fileAccess);
	const explorer = createWorkspaceExplorerRouteHandler({
		...fileAccess,
		trustedHosts,
		allowAnyHost: remoteAuth.enabled && !parsedPublicUrl,
		authSessionId: remoteAuth.enabled ? remoteAuth.sessionIdFor : undefined,
	});
	let listener: AppServerNodeHttpListener | undefined;
	try {
		await explorer.restoreUploads().catch(() => console.warn("[nimblings] Explorer upload cleanup failed"));
		listener = await listenAppServerNodeHttpServer(initial?.context, {
			...listenerInput(input, replayCancellationSignal), settingsService, setupService, settingsRuntimeGate,
			remoteAuth,
			staticWebRoute,
			workspaceFileRoute: async (request, response) => await files(request, response) || explorer(request, response),
			beginSessionRequest,
			workspaceRoute: createWorkspaceRouteHandler({
				getOpenDb,
				deleteSession,
				projectRoot: workspaceRoot,
				allowDrafts: lazy, initialDraftSessionId: lazy && !initial ? sessionId : undefined,
				catalog, admission, teammates: workspaceTeammates, now: input.now,
				captainModelSelection: () => workspaceModelSelections().runtimeModelSelections.captain,
				setupSummary: () => setupService.workspaceSummary(),
				dictationService,
				startSession(id, commandId, title) {
					const opened = openProductSession(id);
					void opened.then(async (runtime) => {
						await runtime.startupWork;
						if (settingsRuntimeGate.isClosing()) return;
						const command = readCommandByIdSync(runtime.db, commandId);
						// Report Resume is already applied to a retry Turn during admission;
						// it has no queued command for the ordinary Captain queue to select.
						if (command?.status === "applied" && command.captain_pending_choice === "resume_with_report" && command.applied_turn_id) {
							runtime.context.captainInteractionService?.resumeAnsweredTurn?.(command.applied_turn_id);
						} else {
							await runtime.context.captainInteractionService?.kickCaptainQueue?.("conversation_captain");
						}
					}).catch((error: unknown) => {
						console.error(`[nimblings] Accepted Session ${id} could not start:`, error instanceof Error ? error.message : String(error));
					});
					// Beside the Captain queue, never after it: kickCaptainQueue waits for the whole drain.
					if (title && generateSessionTitles) void opened.then(() => nameSession(id, title)).catch((error: unknown) => {
						console.error(`[nimblings] Session ${id} keeps its initial title:`, error instanceof Error ? error.message : String(error));
					});
				},
				onRenamed(id) {
					const context = sessions.get(id)?.context;
					if (context) publishConversationTargetUpdated(context, { conversationId: "conversation_captain", serverMessageId: newStorageId("server_push") });
				},
			}),
			async resolveContext({ segments }) {
				const requestedSessionId = sessionIdFromSegments(segments);
				if (!requestedSessionId) return sessionId ? sessions.get(sessionId)?.context : undefined;
				if (deletingSessions.has(requestedSessionId) || !isProductSessionId(requestedSessionId)) return undefined;
				const current = sessions.get(requestedSessionId);
				if (current) return current.context;
				if (!persistedSessionExists(workspaceRoot, requestedSessionId)) return undefined;
				return (await openProductSession(requestedSessionId)).context;
			},
		});
		if (listener.host && listener.port) {
			const address = listener.host.includes(":") ? `[${listener.host}]` : listener.host;
			addTrustedHost(`${address}:${listener.port}`);
			if (["127.0.0.1", "::1", "localhost"].includes(listener.host)) {
				addTrustedHost(`localhost:${listener.port}`);
			}
			if (listener.host === "0.0.0.0" || listener.host === "::") {
				addTrustedHost(`127.0.0.1:${listener.port}`);
				addTrustedHost(`localhost:${listener.port}`);
				for (const entries of Object.values(networkInterfaces())) {
					for (const entry of entries ?? []) {
						if (entry.internal) continue;
						const hostAddr = entry.family === "IPv6" ? `[${entry.address}]` : entry.address;
						addTrustedHost(`${hostAddr}:${listener.port}`);
					}
				}
			}
		}
		const replayClose =
			input.replayWaitForQuiescence === true
				? createReplayProductServerClose({
						...replayProductServerCloseTasks({
							listener,
							sessions,
							cancelReplayWork: () => replayCancellation?.cancel(),
						}),
						disposeReplayCancellation: () => replayCancellation?.dispose(),
					})
				: undefined;
		const replayRestartClose =
			input.replayWaitForQuiescence === true
				? createReplayProductServerClose({
						...replayProductServerCloseTasks({
							listener,
							sessions,
							cancelReplayWork: () => replayCancellation?.cancel(),
						}),
						disposeReplayCancellation: () => replayCancellation?.dispose(),
					})
				: undefined;
		const closeRuntime =
			replayClose ??
			(async () => {
				await closePhase("AppServer listener", () => listener?.close());
				await closePhase("sessions still opening", () => Promise.allSettled([...openingSessions.values()]));
				// Every open Session gets its own close, so one that cannot settle does not leave another's commands running. A
				// failed Session stays registered and keeps its database; the failures are reported together.
				const failures: unknown[] = [];
				for (const [runtimeSessionId, runtime] of [...sessions]) {
					try {
						await closeProductSessionRuntime(runtime, { sessionId: runtimeSessionId, sessions });
					} catch (error) {
						failures.push(error);
					}
				}
				if (failures.length === 1) throw failures[0];
				if (failures.length > 1) throw new AggregateError(failures, `${failures.length} Sessions could not be closed.`);
			});
		let closing: Promise<void> | undefined;
		const close = () => closing ??= (async () => {
			for (const controller of titleRequests.values()) controller.abort();
			remoteAuth.revokeAll();
			// Close is also a synchronous admission boundary for named Captain work.
			// A completed provider response must not start a tool while listener
			// and settings joins are still awaiting their own shutdown.
			if (!replayClose) for (const runtime of sessions.values()) shutdownProductSessionExecutionWaiters(runtime.context);
			await closePhase("settings runtime gate", () => settingsRuntimeGate.close());
			await closePhase("Explorer", explorer.close);
			await closeRuntime();
			admission.dispose();
			await closePhase("workspace MCP", () => workspaceMcp.close());
			await closePhase("model proxy bridge", () => proxyBridgeLease.release());
		})().catch((error) => { closing = undefined; throw error; });
		proxyLeaseTransferred = true;
		return {
			workspaceRoot,
			nimblingsDir,
			configPath: config.source.configPath,
			sessionId: initial ? sessionId : undefined,
			db: initial?.db,
			get context() { return sessionId ? sessions.get(sessionId)?.context : undefined; },
			get config() { return config; },
			get modelRuntime() { return modelRuntime; },
			listener,
			url: listener.url,
			trustedHosts,
			addTrustedHost,
			getSessionDb(requestedSessionId) {
				return sessions.get(requestedSessionId)?.db;
			},
			...(replayRestartClose
				? {
						replayLifecycle: Object.freeze({
							async waitForBackgroundWork() {
								// Replay is freezing this host: join the Flow drainer first,
								// including its terminal-notice enqueue, then its Captain/child work.
								await Promise.all([...sessions.values()].map(async (runtime) => {
									await runtime.drainer?.stop();
									await runtime.context.captainInteractionService?.waitForIdle?.();
									await runtime.agentRuntime.waitForIdle();
								}));
							},
							async closeUncleanForRestart() {
								await settingsRuntimeGate.close();
								await explorer.close();
								await replayRestartClose();
								admission.dispose();
								await workspaceMcp.close();
								await proxyBridgeLease.release();
							},
						}),
					}
				: {}),
			close,
		};
	} catch (error) {
		await explorer.close().catch(() => undefined);
		if (input.replayWaitForQuiescence === true) {
			await settleReplayListenerStartupFailure({
				startupError: error,
				cleanup: () =>
					closeReplayProductServerResources({
						listener,
						sessions,
						cancelReplayWork: () => replayCancellation?.cancel(),
					}),
				disposeReplayCancellation: () => replayCancellation?.dispose(),
			});
		}
		await listener?.close();
		for (const [runtimeSessionId, runtime] of sessions) {
			await closeProductSessionRuntime(runtime, {
				sessionId: runtimeSessionId,
				sessions,
			}).catch(() => undefined);
		}
		admission.dispose();
		await workspaceMcp.close();
		throw error;
	}
	} finally {
		if (!proxyLeaseTransferred) {
			await proxyBridgeLease.release().catch(() => undefined);
		}
	}
}

/**
 * Codex ChatGPT login exposes the backend model catalog (window, tool-output cap,
 * reasoning-summary support). Read it once at startup as the remote layer of the
 * model limits table; any failure keeps the built-in table and says so once.
 * Embedded/test hosts with injected adapters never touch the network here.
 */
async function applyCodexModelCatalogLimits(
	modelRuntime: StartedNimblingsServer["modelRuntime"],
	input: Pick<StartNimblingsServerInput, "modelAdapters" | "liveProviderCalls">,
): Promise<void> {
	if (input.modelAdapters || input.liveProviderCalls === false) return;
	if (modelRuntime.config?.providers.openai?.authSource !== "codex_chatgpt") return;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 5_000);
	try {
		const fetchImpl = createModelProxyFetch(
			modelRuntime.config?.providers.openai?.effectiveProxy,
		);
		const live = await fetchCodexModelCatalog({
			fetch: fetchImpl,
			signal: controller.signal,
		});
		const catalog = live.ok ? live : readCodexModelCatalogCache();
		if (!catalog.ok) {
			console.warn(`[nimblings] Model catalog unavailable; using built-in model limits. ${live.ok ? catalog.message : live.message}`);
			return;
		}
		mergeRemoteModelLimits(catalog.models, "openai");
		const current = catalog.models.find((model) => model.model_id === modelRuntime.config?.defaultModelId);
		const sourceLabel = live.ok ? "Codex ChatGPT" : "local Codex cache";
		console.log(`Model catalog: ${catalog.models.length} models from ${sourceLabel}${current?.context_window ? ` (${current.model_id}: ${current.context_window.toLocaleString("en-US")} token window)` : ""}.`);
	} catch (error) {
		console.warn(`[nimblings] Model catalog unavailable; using built-in model limits. ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		clearTimeout(timer);
	}
}

function productModelRuntime(config: LoadProjectConfigResult): StartedNimblingsServer["modelRuntime"] {
	if (config.config.models.configured) {
		return config.config.models.ok
			? Object.freeze({ source: "project_config", config: config.config.models.config })
			: Object.freeze({ source: "invalid_project_config" });
	}
	const builtIn = resolveDefaultProductModelRuntimeConfig();
	const admissions = config.config.localOAuthAdmissions;
	if (!admissions) {
		return Object.freeze({ source: "built_in_default", config: builtIn });
	}
	const nextProviders = { ...builtIn.providers };
	if (
		nextProviders.openai?.authSource === "codex_chatgpt" &&
		!admissions.openai
	) {
		const { apiKey: _removed, ...rest } = nextProviders.openai;
		nextProviders.openai = {
			...rest,
			authSource: "unavailable",
			apiKeyEnv: "",
		};
	}
	if (
		nextProviders.anthropic?.authSource === "claude_oauth" &&
		!admissions.anthropic
	) {
		const { apiKey: _removed, ...rest } = nextProviders.anthropic;
		nextProviders.anthropic = {
			...rest,
			authSource: "unavailable",
			apiKeyEnv: "",
		};
	}
	return Object.freeze({
		source: "built_in_default",
		config: { ...builtIn, providers: nextProviders },
	});
}

function sessionIdFromSegments(
	segments: readonly string[],
): string | undefined {
	return segments[0] === "sessions" && segments.length > 1
		? segments[1]
		: undefined;
}

function persistedSessionExists(
	workspaceRoot: string,
	sessionId: string,
): boolean {
	if (!isProductSessionId(sessionId)) return false;
	const sessionsDir = lookupWorkspaceStoragePaths(workspaceRoot)?.sessionsDir;
	if (!sessionsDir || !existsSync(sessionsDir)) return false;
	const expectedName = `${sessionId}.sqlite`;
	return readdirSync(sessionsDir, { withFileTypes: true }).some(
		(entry) => entry.isFile() && entry.name === expectedName,
	);
}

function isProductSessionId(sessionId: string): boolean {
	return sessionId.length <= 256 && PRODUCT_SESSION_ID_PATTERN.test(sessionId);
}

function requireProductSessionId(sessionId: string): string {
	if (isProductSessionId(sessionId)) return sessionId;
	throw new Error(
		`Invalid Nimblings Session ID ${JSON.stringify(sessionId)}. Product-host Session IDs must be lowercase, start with an ASCII letter or digit, and contain only lowercase ASCII letters, digits, period, underscore, or hyphen so each ID maps to one storage filename.`,
	);
}

function assertNoCaseVariantSessionDb(
	workspaceRoot: string,
	sessionId: string,
): void {
	const sessionsDir = lookupWorkspaceStoragePaths(workspaceRoot)?.sessionsDir;
	if (!sessionsDir || !existsSync(sessionsDir)) return;
	const expectedName = `${sessionId}.sqlite`;
	const alias = readdirSync(sessionsDir, { withFileTypes: true }).find(
		(entry) =>
			entry.isFile() &&
			entry.name !== expectedName &&
			entry.name.toLowerCase() === expectedName,
	);
	if (!alias) return;
	throw new Error(
		`Cannot open product Session ${JSON.stringify(sessionId)} because non-normalized storage file ${JSON.stringify(alias.name)} aliases ${JSON.stringify(expectedName)}.`,
	);
}

export async function ensureCaptainSessionFacts(
	db: SessionDbHandle,
	title: string | undefined,
	now: (() => string) | undefined,
): Promise<void> {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
		title: title?.trim() || "Nimblings session",
		created_at: now?.(),
	});
}

function listenerInput(
	input: StartNimblingsServerInput,
	replayCancellationSignal: AbortSignal | undefined,
): ListenAppServerNodeHttpServerInput {
	return {
		host: input.host ?? DEFAULT_HOST,
		port: input.port ?? DEFAULT_PORT,
		...(replayCancellationSignal ? { replayCancellationSignal } : {}),
	};
}

class UnconfiguredModelProviderAdapter implements ModelProviderAdapter {
	readonly id: string;

	constructor(providerId: string = UNCONFIGURED_PROVIDER_ID) {
		this.id = providerId;
	}

	capabilities(_ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield {
			kind: "failed",
			error: {
				code: "adapter_configuration_error",
				message:
					this.id === UNCONFIGURED_PROVIDER_ID
						? "Model runtime is not configured. Open Settings -> Setup Guide or add models config before running AI work."
						: `Model provider '${this.id}' is not enabled yet. Open Settings -> Setup Guide to add a model provider before running AI work.`,
				retryable: false,
				provider_id: input.request.model.provider_id,
				model_id: input.request.model.model_id,
			},
		};
	}
}
