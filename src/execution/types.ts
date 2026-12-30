import type { TransportConversationInput } from "../core";
import type { TeammateRegistry } from "../config";
import type { AINodeTurnRunner } from "../turnLoop";
import type { EffectiveAbilityPolicy, JsonValue } from "../core";
import type { GraphDefinition, IncomingResult } from "../graph";
import type {
	GuardRunner,
} from "../guards";
import type {
	SkillCandidateSummary,
	NodeAbilityPolicyResolver,
} from "../abilityPolicy";
import type { LoadedSkillFragmentSnapshot } from "../modelContext";
import { DurableModelCallIntentionalYieldError } from "../model";
import type { TeammateIdleRuntime, SessionDbHandle } from "../storage";
import type {
	ManagedShellProcessSnapshot,
	ScratchDirectoryManager,
	ShellSupervisorStopResult,
	ToolInvocationService,
	ToolTerminalPersistenceCleanupFailureCode,
	ToolTerminalPersistenceFallbackFailureCode,
} from "../tools";
import type { TypeScriptExecutionService } from "../typescriptExecution";
import type { AgentRuntime } from "./agents/agentRuntime";
import type { FlowRunModelCancellationRegistry } from "./flowRuns/flowRunCancellation";

export type ExecutionLimits = {
	maxModelCallsPerTurn: number | null;
	maxToolInvocationsPerTurn: number | null;
	maxRepairAttemptsPerNode: number;
	maxNodeRunsPerFlowRun: number | null;
};

export type FlowRunStatus =
	| "queued"
	| "running"
	| "pausing"
	| "paused"
	| "waiting_input"
	| "waiting_interaction"
	| "waiting_agent"
	| "waiting_tool"
	| "succeeded"
	| "failed"
	| "cancelled"
	| "interrupted";

export type NodeRunStatus =
	| "pending"
	| "ready"
	| "running"
	| "paused"
	| "waiting_input"
	| "waiting_interaction"
	| "waiting_agent"
	| "succeeded"
	| "failed"
	| "cancelled"
	| "interrupted";

export type ExecutionIdSource = {
	next(prefix: string): string;
};

export type FlowRunExecutionStartBoundary =
	| "node_run_ready"
	| "node_run_running"
	| "model_call"
	| "tool_invocation"
	| "child_turn";

export type ExecutionServicesDeps = {
	db: SessionDbHandle;
	ids?: ExecutionIdSource;
	now?: () => string;
	aiNodeTurnRunner?: AINodeTurnRunner;
	typescript?: TypeScriptExecutionService;
	guard?: GuardRunner;
	policyResolver?: NodeAbilityPolicyResolver;
	toolInvocationService?: ToolInvocationService;
	agentRuntime?: AgentRuntime;
	skillCandidateProvider?: SkillCandidateProvider;
	loadedSkillFragmentProvider?: LoadedSkillFragmentProvider;
	teammateGraphRefValidator?: TeammateGraphRefValidator;
	teammateRegistry?: TeammateRegistry;
	shellProcessController?: FlowRunShellProcessController;
	scratchManager?: ScratchDirectoryManager;
	/**
	 * What only the host's memory knows (the processes it still holds), read fresh by every FlowRun-creating entry for its
	 * Teammate idle check. Left out, no process counts as held.
	 */
	teammateIdleRuntime?: () => TeammateIdleRuntime;
	mcpRuntimeCleanupService?: FlowRunMcpRuntimeCleanupService;
	modelCancellationRegistry?: FlowRunModelCancellationRegistry;
	/** A node cleanup observation committed after the initiating HTTP command returned. */
	onNodeInterruptCleanupObserved?: (input: { conversationId: string; commandId: string; eventSeq: number }) => void;
	runtimeLimits?: Partial<ExecutionLimits>;
	/** Deterministic test synchronization immediately before start arbitration. */
	beforeFlowExecutionStart?: (input: {
		kind: FlowRunExecutionStartBoundary;
		flowRunId: string;
		nodeRunId?: string;
		turnId?: string;
	}) => Promise<void> | void;
	/** Deterministic test synchronization immediately after start commit. */
	afterFlowExecutionStart?: (input: {
		kind: FlowRunExecutionStartBoundary;
		flowRunId: string;
		nodeRunId?: string;
		turnId?: string;
	}) => Promise<void> | void;
};

export type FlowRunShellProcessController = {
	snapshot?(processRef: string): ManagedShellProcessSnapshot | undefined;
	/** Every process_ref the host still holds; Flow admission needs it to tell a stop_failed process from a finished one. */
	heldProcessRefs?(): string[];
	hasTerminalStopReceipt?(processRef: string): boolean;
	stop(input: {
		processRef: string;
		signal?: string;
		reason?: ShellProcessCleanupReason;
	}): Promise<ShellSupervisorStopResult> | ShellSupervisorStopResult;
};

export type ShellProcessCleanupReason =
	| "flow_terminal"
	| "turn_interrupted"
	| "session_close"
	| "recovery_cancel"
	| "session_kill"
	| "natural_exit"
	| "lost_reconciliation";

export type ShellProcessCleanupObservation = {
	processRef: string;
	operationId: string;
	flowRunId?: string;
	status: string;
	/** The process was stopped but the record of its end could not be written: a stopped process whose record needs checking, not a failed stop. */
	endConfirmationNotWritten?: { message: string; note: string };
	latestEventSeq?: number;
};

export type ShellProcessCleanupSkipped = {
	processRef: string;
	operationId: string;
	flowRunId?: string;
	reason: "inactive" | "lifecycle_policy" | "not_found";
};

export type ExecutionCleanupFailure =
	| {
			component: "shell_process";
			code: "shell_process_cleanup_failed";
			processRef: string;
			retryable: true;
			attempts?: number;
			fallback_terminal_failure_code?: ToolTerminalPersistenceFallbackFailureCode;
			last_failure_code?: ToolTerminalPersistenceCleanupFailureCode;
	  }
	| {
			component: "mcp_runtime";
			code: "mcp_runtime_cleanup_failed";
			serverId?: string;
			retryable: true;
	  };

export type ShellProcessCleanupResult = {
	reason: ShellProcessCleanupReason;
	observations: ShellProcessCleanupObservation[];
	skipped: ShellProcessCleanupSkipped[];
	failures?: ExecutionCleanupFailure[];
	latestEventSeq?: number;
};

export type ShellProcessCleanupService = {
	cleanupManagedProcesses(input: {
		reason: ShellProcessCleanupReason;
		flowRunId?: string;
		nodeRunId?: string;
		turnId?: string;
		retryMcpServerIds?: readonly string[];
	}): Promise<ShellProcessCleanupResult>;
	observeNaturalExitedProcesses(input: {
		snapshots: readonly ManagedShellProcessSnapshot[];
	}): Promise<ShellProcessCleanupResult>;
	observeLostManagedProcesses(input: {
		processRefs: readonly string[];
	}): Promise<ShellProcessCleanupResult>;
};

export type FlowRunMcpRuntimeCleanupResult = {
	reason: ShellProcessCleanupReason;
	stoppedServerIds: readonly string[];
	failedServerIds?: readonly string[];
};

export type FlowRunMcpRuntimeCleanupService = {
	cleanupMcpRuntime(input: {
		/** Cancel only matching calls; keep shared server connections intact. */
		exactTurnOnly?: boolean;
		reason: ShellProcessCleanupReason;
		flowRunId?: string;
		nodeRunId?: string;
		turnId?: string;
		retryMcpServerIds?: readonly string[];
	}): Promise<FlowRunMcpRuntimeCleanupResult> | FlowRunMcpRuntimeCleanupResult;
};

export type TeammateGraphRefAdmissionIssue = {
	teammateId: string;
	status: "missing";
};

export type TeammateGraphRefAdmissionResult =
	| { ok: true }
	| {
			ok: false;
			code: "teammate_refs_missing";
			message: string;
			issues: TeammateGraphRefAdmissionIssue[];
	  }
	| {
			ok: false;
			code: "graph_capability_unsupported";
			message: string;
	  };

export type GraphVersionRunAdmissionRejection =
	| Exclude<TeammateGraphRefAdmissionResult, { ok: true }>
	| {
			ok: false;
			code: "graph_snapshot_not_owned";
			message: string;
	  }
	| {
			ok: false;
			code:
				| "graph_stale"
				| "captain_turn_stopped"
				| "graph_run_cancelled"
				| "queued_graph_run_exists"
				| "session_execution_paused"
				| "graph_capability_unsupported"
				| "flow_continuation_invalid"
				| "flow_continuation_replay_mismatch"
				| "flow_initial_variables_invalid"
				| "flow_teammates_busy"
				| "session_paused"
				| "session_kill_in_progress"
				| "flow_queue_held"
				| "flow_queue_pending";
			message: string;
			details?: import("../core").FlowTeammatesBusyDetails;
	  }
	| {
			ok: false;
			code: "active_flow_run_exists";
			message: string;
			activeFlowRunId: string;
			activeGraphVersionId: string;
	  };

export type TeammateGraphRefValidator = (input: {
	graphVersionId: string;
	graph: GraphDefinition;
}) =>
	| TeammateGraphRefAdmissionResult
	| Promise<TeammateGraphRefAdmissionResult>;

export type SkillCandidateProvider = (input: {
	node: Extract<GraphDefinition["nodes"][number], { kind: "AINode" }>;
	flowRunId: string;
	graphVersionId: string;
	graphNodeId: string;
	nodeRunId: string;
	attempt: number;
	incomingResults: readonly IncomingResult[];
	effectivePolicy: EffectiveAbilityPolicy;
	now: () => string;
}) =>
	| readonly SkillCandidateSummary[]
	| Promise<readonly SkillCandidateSummary[]>;

export type LoadedSkillFragmentProvider = (input: {
	node: Extract<GraphDefinition["nodes"][number], { kind: "AINode" }>;
	flowRunId: string;
	graphVersionId: string;
	graphNodeId: string;
	nodeRunId: string;
	attempt: number;
	actorId?: string;
	conversationId?: string;
	turnId?: string;
	incomingResults: readonly IncomingResult[];
	effectivePolicy: EffectiveAbilityPolicy;
	now: () => string;
}) =>
	| readonly LoadedSkillFragmentSnapshot[]
	| Promise<readonly LoadedSkillFragmentSnapshot[]>;

export type FlowRunService = {
	startGraphVersionRun(
		input: StartGraphVersionRunInput,
	): Promise<StartGraphVersionRunResult>;
	startSelectedFlowRun?(input: {
		graphId: string;
		clientCommandId: string;
		requestedBy: StartGraphVersionRunInput["requestedBy"];
		initialVariables?: Record<string, JsonValue>;
		continueFromNodeRunId?: string;
		/** Synchronous current-process fence immediately before durable admission. */
		beforeAdmission?: () => void;
	}): Promise<StartGraphVersionRunResult>;
};

export type FlowRunScheduler = {
	kick(input: KickFlowRunRuntimeInput): Promise<KickFlowRunRuntimeResult>;
	/** Ask an in-flight pass to check for runnable work again. */
	wakeActivePass?(): void;
};

/**
 * An internal scheduler boundary may intentionally stop after durable work has
 * reached a coherent pending state. This class identity is the authority for
 * propagating that stop without misreporting it as a recoverable runtime crash.
 */
const executionIntentionalYieldBrand = new WeakSet<object>();

export class ExecutionIntentionalYieldError extends DurableModelCallIntentionalYieldError {
	constructor(message: string) {
		super(message);
		this.name = "FlowRuntimeIntentionalYieldError";
		executionIntentionalYieldBrand.add(this);
	}
}

export function isExecutionIntentionalYieldError(
	value: unknown,
): value is ExecutionIntentionalYieldError {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		executionIntentionalYieldBrand.has(value)
	);
}

/** The one reason a Session close gives for stopping new work; other IntentionalYield errors mean other boundaries. */
export const SESSION_RUNTIME_CLOSING_MESSAGE = "Session runtime is closing.";

export function isSessionRuntimeClosingYield(value: unknown): value is ExecutionIntentionalYieldError {
	return isExecutionIntentionalYieldError(value) && (value as Error).message === SESSION_RUNTIME_CLOSING_MESSAGE;
}

export type ExecutionControlService = {
	pauseFlowRun(
		input: FlowRunControlCommandInput,
	): Promise<ExecutionControlCommandResult>;
	resumeFlowRun(
		input: FlowRunControlCommandInput,
	): Promise<ExecutionControlCommandResult>;
	cancelFlowRun(
		input: FlowRunControlCommandInput,
	): Promise<ExecutionControlCommandResult>;
	/**
	 * The runtime half of cancelling a Flow whose cancellation was committed elsewhere (a Session-wide Stop or Kill): abort its live
	 * model calls and end the Shell commands it owns, exactly as `cancelFlowRun` does after its own commit. Never a second kill path.
	 */
	abortCancelledFlowRun?(input: { flowRunId: string }): Promise<void>;
	answerInputRequest(
		input: AnswerInputRequestCommandInput,
	): Promise<ExecutionControlCommandResult>;
	submitAINodeUserMessage?(
		input: SubmitAINodeUserMessageCommandInput,
	): Promise<ExecutionControlCommandResult>;
	continueAINodeAfterTurn?(
		input: ContinueAINodeAfterTurnCommandInput,
	): Promise<ExecutionControlCommandResult>;
	recoveryRestart(
		input: RecoveryCommandInput,
	): Promise<ExecutionControlCommandResult>;
	recoveryCancel(
		input: RecoveryCommandInput,
	): Promise<ExecutionControlCommandResult>;
	/** Restart a terminal (failed or interrupted) Flow as a fresh FlowRun of the same Snapshot. */
	restartFlowRun(
		input: RestartFlowRunCommandInput,
	): Promise<ExecutionControlCommandResult>;
	/** Interrupt a Conversation's current execution without ending it: an AINode Turn pauses its node and Flow. */
	interruptConversation(
		input: InterruptConversationCommandInput,
	): Promise<ExecutionControlCommandResult>;
};

export type RestartFlowRunCommandInput = FlowRunControlCommandInput & {
	initialVariables?: Record<string, JsonValue>;
};

export type InterruptConversationCommandInput = {
	conversationId: string;
	expectedTurnId?: string;
	clientCommandId: string;
	requestedBy: FlowRunControlCommandInput["requestedBy"];
};

export type StartGraphVersionRunInput = {
	/** Synchronous current-process fence; never stored in a Run Command. */
	beforeAdmission?: () => void;
	graphId?: string;
	graphVersionId: string;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
	runtimeLimits?: Partial<ExecutionLimits>;
	/** Declared-variable overrides for this new Run (names, types and size are checked against the bound Snapshot). */
	initialVariables?: Record<string, JsonValue>;
	/** An attempt of an ended Run of this Graph that the new Run continues from. */
	continueFromNodeRunId?: string;
};

export type StartGraphVersionRunResult = {
	commandId: string;
	flowRunId: string;
	graphVersionId: string;
	status:
		| "accepted"
		| "already_applied"
		| "retry_same"
		| "rejected"
		| "command_conflict";
	rejection?: GraphVersionRunAdmissionRejection;
};

export type KickFlowRunRuntimeInput = {
	flowRunId: string;
	reason?:
		| "after_start"
		| "after_input_answer"
		| "after_ai_node_message"
		| "after_interaction_continue"
		| "after_pause"
		| "after_resume"
		| "test_drain";
};

export type SchedulerStepResult =
	| { kind: "made_progress"; flowRunId: string }
	| { kind: "idle"; flowRunId: string }
	| {
			kind: "blocked";
			flowRunId: string;
			reason:
				| "paused"
				| "waiting_input"
				| "waiting_interaction"
				| "waiting_agent";
	  }
	| {
			kind: "terminal";
			flowRunId: string;
			status: Extract<
				FlowRunStatus,
				"succeeded" | "failed" | "cancelled" | "interrupted"
			>;
	  };

export type KickFlowRunRuntimeResult = {
	flowRunId: string;
	result: SchedulerStepResult;
};

export type DrainSchedulerResult = {
	flowRunId: string;
	steps: SchedulerStepResult[];
	terminalStatus?: string;
};

export type RuntimeGraphView = {
	graphVersionId: string;
	graph: GraphDefinition;
};

export type FlowRunControlCommandInput = {
	flowRunId: string;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type ExecutionControlCommandResult = {
	commandId: string;
	commandType:
		| "flow_run.pause"
		| "flow_run.resume"
		| "flow_run.cancel"
		| "input_request.answer"
		| "ai_node.message"
		| "ai_node.continue"
		| "recovery.resume"
		| "recovery.restart"
		| "recovery.cancel"
		| "flow_run.restart"
		| "conversation.interrupt";
	flowRunId: string;
	status:
		| "completed"
		| "failed"
		| "already_applied"
		| "retry_same"
		| "command_conflict";
	inputRequestId?: string;
	nodeRunId?: string;
	messageId?: string;
	conversationId?: string;
	turnId?: string;
	targetStatus?: FlowRunStatus;
	latestEventSeq?: number;
	diagnostics?: Array<{ code: string; message: string; details?: import("../core").FlowTeammatesBusyDetails }>;
	/** Internal AppServer target-update publication eligibility. */
	targetUpdatePublicationEligible?: boolean;
	/** Internal exact post-commit wake target; never exposed as an applied ref. */
	runtimeWakeFlowRunId?: string;
};

export type ContinueAINodeAfterTurnCommandInput = {
	nodeRunId: string;
	handoffText?: string;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type SubmitAINodeUserMessageCommandInput = {
	nodeRunId: string;
	messageText: string;
	inputContent?: TransportConversationInput;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type AnswerInputRequestCommandInput = {
	inputRequestId: string;
	answer: JsonValue;
	clientCommandId: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type RecoveryCommandInput = FlowRunControlCommandInput & {
	recoveryId: string;
	/** Restart only: declared-variable overrides for the fresh Run. */
	initialVariables?: Record<string, JsonValue>;
};
