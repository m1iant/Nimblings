import type { InterruptExecutionService } from "../conversations/interruptExecution";
import type { TransportConversationInput, ModelInputContentPart } from "../../core";
import type { z } from "zod";

import type {
	TeammateRegistry,
} from "../../config";
import type {
	CommandResultDTO,
	EffectiveAbilityPolicy,
	readModelHintSchema,
	runtimeRefSchema,
} from "../../core";
import type {
	AgentRuntime,
	ExecutionControlService,
	FlowRunService,
	FlowRunScheduler,
	ShellProcessCleanupService,
} from "../../execution";
import type {
	DraftGraph,
	GraphDiagnostic,
	GraphExecutionProfile,
	GraphDefinition,
	GraphRevisionRequester,
	GraphTemplateSnapshot,
	ResolvedAINodeContextOrigin,
} from "../../graph";
import type {
	GraphLayoutCache,
	GraphLayoutEngine,
} from "../../graphCanvas";
import type { SessionDbHandle } from "../../storage";
import type { AINodeInteractionService } from "../conversations/aiNodeInteractions";
import type { SessionCreateService } from "../sessions/sessionCommands";
import type { SessionKillCleanupService } from "../sessions/sessionKillCleanup";
import type { ModelProviderAdapter, ModelProviderRef } from "../../model";
import type {
	ManagedShellProcessSnapshot,
	ScratchDirectoryManager,
	ToolInvocationService,
	ToolRuntimeManifest,
} from "../../tools";
import type { GraphRevisionService } from "../graphs/graphRevisionService";
import type { ServerPushBus } from "../live";
import type { CaptainGraphToolRuntime } from "../captain/captainGraphToolRegistration";
import type { RuntimeModelSelections } from "../settings/modelSelectionContracts";

export type AppServerContext = {
	runtimeModelSelections?: RuntimeModelSelections;
	availableModelProviderIds?: readonly string[];
	readCurrentSkillCatalogSnapshot?: () => import("../../skills").SkillCatalogSnapshot;
	sessionId: string;
	/** Shared runtime clock for durable command and execution transitions. */
	now?: () => string;
	db: SessionDbHandle;
	flowRunService: FlowRunService;
	flowRuntimeService?: FlowRunScheduler;
	/** Same configured budget used by runtime recovery admission. */
	maxNodeRunsPerFlowRun?: number | null;
	/** Product-host scheduler wake; durable commands never await background work. */
	wakeFlowRuntime?: (flowRunId: string) => void;
	/** Only actual model-backed runtimes expose this exact Turn capability. */
	interruptExecutionService?: InterruptExecutionService;
	supportsTurnSteer?: (target: { conversationId: string; turnId: string }) => boolean;
	executionControlService?: ExecutionControlService;
	toolInvocationService?: ToolInvocationService;
	agentRuntime?: AgentRuntime;
	toolRuntimeManifest?: ToolRuntimeManifest;
	captainEffectivePolicy?: EffectiveAbilityPolicy;
	captainGraphToolRuntime?: CaptainGraphToolRuntime;
	graphRevisionService?: GraphRevisionService;
	shellProcessCleanupService?: ShellProcessCleanupService;
	shellProcessSnapshotSource?: ShellProcessSnapshotSource;
	shellProcessNaturalExitSource?: ShellProcessNaturalExitSource;
	/** Live console output of running Shell commands, foreground or async. */
	shellConsoleSource?: ShellConsoleSource;
	/** Releases a running foreground Shell command into a managed background process: the user's "Move to background". */
	shellForegroundSource?: ShellForegroundSource;
	shellProcessExitObserver?: {
		wake(): void;
		waitForIdle(): Promise<void>;
		close(): Promise<void>;
	};
	projectRoot?: string;
	scratchManager?: ScratchDirectoryManager;
	teammateRegistry?: TeammateRegistry;
	shellProcessController?: ShellProcessController;
	graphPreviewStore?: GraphPreviewStore;
	captainInteractionService?: CaptainInteractionService;
	/**
	 * The physical cleanup of a Session Kill (session-kill-cleanup.ts). The Kill route starts `run`
	 * after its transaction commits (the service itself tells the Turns to stop, so each step can say whether this host ran them), and
	 * the retry route hands `retry` the failed steps. Without a service the Kill stays recorded.
	 */
	sessionKillCleanupService?: SessionKillCleanupService;
	/** The Captain model and adapter, for the one request that names a new Session (session-title.ts). */
	sessionTitleModel?: Readonly<{ model: ModelProviderRef; adapter: ModelProviderAdapter }>;
	sessionCreationService?: SessionCreateService;
	aiNodeInteractionService?: AINodeInteractionService;
	serverPushBus?: ServerPushBus;
	graphLayoutEngine?: GraphLayoutEngine;
	graphLayoutCache?: GraphLayoutCache;
};

export type ShellProcessNaturalExitSnapshot = Parameters<
	ShellProcessCleanupService["observeNaturalExitedProcesses"]
>[0]["snapshots"][number];

export type ShellProcessSnapshotSource = {
	snapshot(processRef: string): ShellProcessNaturalExitSnapshot | undefined;
};

export type ShellForegroundSource = {
	detachForeground(processRef: string, beforeRelease: () => boolean): "detached" | "not_foreground" | "refused";
};

export type ShellConsoleSource = {
	consoleSnapshot(processRef: string): import("../../tools").ShellConsoleSnapshot | undefined;
};

export type ShellProcessNaturalExitSource = ShellProcessSnapshotSource & {
	subscribeNaturalExits?(listener: () => void): () => void;
	listExitedProcesses(): ShellProcessNaturalExitSnapshot[];
	forgetExitedProcess(processRef: string): boolean;
};

export type ServerPushRuntimeRef = z.input<typeof runtimeRefSchema>;
export type ServerPushReadModelHint = z.input<typeof readModelHintSchema>;

export type GraphPreviewRequestedBy = {
	actorId: string;
	conversationId?: string;
	turnId?: string;
};

export type CaptainUserMessageRequestedBy = {
	actorId: string;
	conversationId?: string;
	turnId?: string;
};

export type CaptainUserMessageServiceInput = {
	sessionId: string;
	projectRoot: string;
	commandId: string;
	clientCommandId: string;
	messageText: string;
	inputContent?: TransportConversationInput;
	acceptedInputContent?: ModelInputContentPart[];
	conversationId?: string;
	/** Distinct execution Turn created for this Captain prompt. */
	turnId: string;
	requestedBy: CaptainUserMessageRequestedBy;
};

export type CaptainUserMessageServiceResult = {
	conversationId?: string;
	turnId?: string;
	userMessageId?: string;
	assistantMessageId?: string;
	graphId?: string;
	graphPreviewId?: string;
	summary?: string;
	resultRef?: ServerPushRuntimeRef;
	readModelHint?: ServerPushReadModelHint;
};

export type CaptainMessageQueueState = {
	status: "idle" | "queued" | "running" | "pausing" | "paused";
	pendingCount: number;
	held?: boolean;
	activeTurnId?: string;
	/** Exact durable active Turn only when this runtime has registered controls. */
	controllableTurnId?: string;
};

export type CaptainTurnRecoveryOutcome =
	| {
			kind: "terminal";
			turnId: string;
			status: "completed" | "failed" | "cancelled" | "interrupted";
			error?: unknown;
	  }
	| {
			kind: "unresolved";
			turnId: string;
			status?: string;
			error?: unknown;
	  };

export type CaptainInteractionService = {
	supportsInputInterruption?: boolean;
	/** Synchronous abort of this service's exact, durably fenced Turn; true when it was running here (false: nothing of this service ran it). */
	abortFencedTurn?(turnId: string): void | boolean;
	dispose?(error?: Error): void;
	waitForCommand?(commandId: string, fallback: CaptainUserMessageServiceResult): Promise<CaptainUserMessageServiceResult>;
	/** Wake durable Captain work after Session Continue without duplicating live owners. */
	continueSessionExecution?(): Promise<void>;
	waitForIdle?(): Promise<void>;
	submitUserMessage(
		input: CaptainUserMessageServiceInput,
		persisted: CaptainUserMessageServiceResult,
		options?: { completion: "admitted" | "settled" },
	): Promise<CaptainUserMessageServiceResult> | CaptainUserMessageServiceResult;
	getMessageQueueState?(
		conversationId: string,
	): Promise<CaptainMessageQueueState> | CaptainMessageQueueState;
	/** Idempotently drains only work durably owned by this runtime. */
	kickCaptainQueue?(conversationId: string): Promise<void> | void;
	/**
	 * Continues a Captain Turn whose questionnaire was just answered. A live execution sees the answer itself; one lost
	 * to a restart while it waited is re-entered here, in the background.
	 */
	resumeAnsweredTurn?(turnId: string): void;
	/** Re-enters and classifies one already-applied Captain Turn after process loss. */
	recoverTurn?(
		turnId: string,
	): Promise<CaptainTurnRecoveryOutcome> | CaptainTurnRecoveryOutcome;
	controlTurn?(input: {
		conversationId: string;
		turnId: string;
		clientCommandId: string;
		action: "pause" | "continue" | "stop" | "resume";
		requestedBy: CaptainUserMessageRequestedBy;
	}): Promise<CommandResultDTO> | CommandResultDTO;
};

export type GraphPreviewRecord = {
	session_id: string;
	graph_id: string;
	graph_preview_id: string;
	graph_snapshot_id: string;
	preview_hash: string;
	revision_ordinal: number;
	graph_hash: string;
	name: string;
	execution_profile: GraphExecutionProfile;
	draft_graph: DraftGraph;
	graph_payload: GraphDefinition;
	ai_node_context_origins: Record<string, ResolvedAINodeContextOrigin>;
	provenance: Record<string, unknown>;
	requester: GraphRevisionRequester;
	parent_preview_id?: string;
	parent_preview_hash?: string;
	restored_from_preview_id?: string;
	restored_from_preview_hash?: string;
	diagnostics: GraphDiagnostic[];
	eligible_for_confirmation: boolean;
	created_by_actor_id: string;
	created_by_conversation_id?: string;
	created_by_turn_id?: string;
	created_by_model_call_id?: string;
	created_at: string;
	confirmed_graph_version_id?: string;
	/** The Graph source text Captain wrote for this revision; absent for an internally constructed or restored revision without source text. */
	source_text?: string;
	template_snapshots?: Record<string, GraphTemplateSnapshot>;
};

export type GraphPreviewStore = {
	read(
		previewId: string,
	): Promise<GraphPreviewRecord | null> | GraphPreviewRecord | null;
	readLatestByGraph(
		graphId: string,
	): Promise<GraphPreviewRecord | null> | GraphPreviewRecord | null;
	listByGraph(
		graphId: string,
	): Promise<GraphPreviewRecord[]> | GraphPreviewRecord[];
	listBySession(
		sessionId: string,
	): Promise<GraphPreviewRecord[]> | GraphPreviewRecord[];
	write(record: GraphPreviewRecord): Promise<void> | void;
	markConfirmed(
		previewId: string,
		graphVersionId: string,
		confirmedAt: string,
	): Promise<void> | void;
};

export type ShellOutputSnapshotDTO = {
	text: string;
	bytes: number;
	truncated: boolean;
};

export type ShellProcessStopResult = {
	process_ref: string;
	found: boolean;
	status: "not_found" | "exited" | "stopped" | "killed" | "kill_failed";
	stop_signal: string;
	escalated: boolean;
	exit_code: number | null;
	signal: string | null;
	stdout: ShellOutputSnapshotDTO;
	stderr: ShellOutputSnapshotDTO;
	duration_ms: number;
};

export type ShellProcessController = {
	snapshot?(processRef: string): ManagedShellProcessSnapshot | undefined;
	/** Every process_ref the host still holds (the ones snapshot() answers for). */
	heldProcessRefs?(): string[];
	hasTerminalStopReceipt?(processRef: string): boolean;
	stop(input: {
		processRef: string;
		signal?: string;
	}): Promise<ShellProcessStopResult> | ShellProcessStopResult;
};
