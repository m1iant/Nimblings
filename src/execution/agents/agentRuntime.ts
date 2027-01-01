import { readAgentConversationHistory, storedItemText } from "./agentHistory";
import type { AgentTurnRow } from "./agentHistory";
export { readToolResultFollowups } from "./agentHistory";
import { buildAgentAbilityLayers, nimblingToolListPolicy } from "./agentAbilityLayers";
import { turnRefusalContext } from "../context/turnRefusalContext";
import { invokeAgentTool, invokeAgentToolBatch } from "./agentToolInvocation";
import { type TurnPhaseResult, type TurnPhaseGenerator, type TurnToolsResult, type ModelTurnLoopOwner, runModelTurn, wait } from "../../turnLoop";
import { namedAgentTurnSql, countTurnModelCalls as modelCallCount, type StorageReader } from "../../storage";
import { prepareAINodeModelRequest } from "../flowRuns/nodes/aiNodeModelHistory";
import { withoutClosingPeriod } from "../../core";
import { type ModelLimitsOverrides, resolveModelLimits, toolOutputByteLimit,
	TurnInterruptCleanupPendingError, TurnSteerSelectionStaleError, TurnSteerContinuationRequiredError, copyTurnSteerSelection,
} from "../../core";
import { deliverTurnNotices, deliverRuntimeNoticesForTurn } from "./captainRuntimeNotices";
import { maybeCompactAgentContext } from "./agentContextCompaction";
import { readPendingTurnSteersSync, hasTurnSteerAfterModelCallSync } from "../../storage";
import { fitModelRequestToBudget, ModelContextBudgetError } from "../../modelContext";
import {
	toolCatalogSpecsFromInvocationService, callTurnModel,
} from "../../turnLoop";
import { ledgerCalibrationFor, readConversationContextLedger } from "../../storage";
import { getModelRequestRecordingNormalizationAuthority, registerReadProgressScope } from "../../modelContext";
import {
	AI_NODE_AGENT_IDENTITY_PROMPT,
	BASE_INSTRUCTIONS_PROMPT,
	TEAMMATE_IDENTITY_PROMPT,
	NIMBLING_BASE_PROMPT,
	NIMBLING_ROLE_PROMPT,
	SESSION_PROJECT_PROMPT,
	SPAWNED_AGENT_PROMPT,
} from "../../prompts";
import { buildConversationTurnRequest } from "./teammateConversationRequest";
import { canListTeammatePeers, readTurnTeammateCatalog } from "../context/teammateCatalog";
import { baselineContextVersions, rebaseTurnContext, settleTurnContext } from "../context/conversationContext";
import { readConversationResultHandoffs } from "../flowRuns/nodes/aiNodeModelHistory";
import type { ContextVersions } from "../../storage";
import { turnScratchScopeKey, type ScratchDirectoryManager } from "../../tools";
import { appendRuntimeNoticeEndCorrectionsForTurn, attachStopSummaryForTurn, notifySessionExecutionChanged, waitForSessionExecution, sessionExecutionTargetStoppedSync, materializeQueuedAgentDirectMessages,
	applyIdleConversationQueuedSends,
} from "../../storage";
import { createSessionImageResolver, readCommandQueueStateSync, readAutomaticConversationInputCommandIdSync } from "../../storage";
import type { TeammateDefinition } from "../../config";
import { NIMBLINGS_BASE_PROMPT } from "../../prompts";
import { agentSpawnBackgroundSql, agentSpawnForegroundSql, type EffectiveAbilityPolicy, type JsonValue } from "../../core";
import { type SkillCandidateSummary, type NodeAbilityPolicyResolver } from "../../abilityPolicy";
import {
	buildPolicyFilteredAbilityLayer,
	type LoadedSkillFragmentSnapshot,
	markModelRequestForRecordingNormalization,
	markModelInputItemForRecordingNormalization,
	renderToolReadProgressWarning,
	contextToolResultSource,
	type ModelInputItem,
	type ModelOutputContract,
	type ModelRequest,
	renderLoadedSkillFragments,
	selectLoadedSkillFragments,
} from "../../modelContext";
import {
	createModelCancellationController,
	modelFinalText,
	MODEL_EMPTY_RESPONSE_CODE,
	MODEL_EMPTY_RESPONSE_MESSAGE,
	isDurableModelCallIntentionalYieldError,
	capModelRetryAttempts,
	type ModelRetryExecutionOptions,
	type ModelCallPersistence,
	type ModelCancellationController,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelResponse,
	type ModelToolCall,
	type ModelToolSpec,
} from "../../model";
import {
	cancelAgentChildRound,
	cancelAgentSpawnNotifyChild,
	completeAgentChildRound,
	failAgentChildRound,
	completeTurnWithAssistantOutput,
	terminalizeTurn,
} from "../../storage";
import { readLatestDurableModelResponse } from "../../storage";
import type { SessionDbHandle } from "../../storage";
import type {
	ToolInvocationExecution,
	ToolInvocationService,
	ToolSpec,
} from "../../tools";
import type { ToolCancellationToken } from "../../tools";
import {
	AGENT_SPAWN_TOOL_ID, createToolCancellationController,
	USER_INPUT_REQUEST_TOOL_ID,
} from "../../tools";
import type { AgentSpawnAdmission } from "./agentSpawn";
import type { AgentAdmissionRecovery } from "./agentRecovery";
import {
	teammateInference,
	teammateListPolicy,
	resolveCurrentTeammateExecutionPolicy,
} from "./teammateExecutionPolicy";
import {
	type TeammateTurnLane,
	TeammateTurnResolutionError,
} from "./teammateTurnLane";
import { ExecutionIntentionalYieldError, isExecutionIntentionalYieldError, isSessionRuntimeClosingYield, SESSION_RUNTIME_CLOSING_MESSAGE } from "../types";
import { AgentTurnHeldByPauseError, clearPausedRoundFailures, dropPausedRoundFailures, type PausedTurnFailure, readPausedRoundFailure, registerPausedRoundFailureOwner, rememberPausedRoundFailure } from "./agentPausedTurnFailures";

function agentModelFailure(response: ModelResponse) {
	return {
		code: response.error?.code ?? "agent_model_failed",
		message: response.error?.message ?? `Agent ModelCall ended ${response.status}.`,
		retryable: response.error?.retryable ?? false,
	};
}

const AGENT_OUTPUT_CONTRACT: ModelOutputContract = {
	result_text_required: true,
	completion_tools: [],
	input_request_tool: "tool:user.input_request",
	result_contract_text: SPAWNED_AGENT_PROMPT().resultContract,
};

type AgentAdmissionRegistry = {
	register(admission: AgentSpawnAdmission): void;
	read(turnId: string): AgentSpawnAdmission | undefined;
	forget(turnId: string): void;
};

type AgentSkillContext = {
	actorId: string;
	conversationId: string;
	turnId: string;
	teammate?: TeammateDefinition;
	delegatedInput: string;
	effectivePolicy: EffectiveAbilityPolicy;
	now: () => string;
};

export type AgentSkillCandidateProvider = (
	input: AgentSkillContext,
) =>
	| readonly SkillCandidateSummary[]
	| Promise<readonly SkillCandidateSummary[]>;

export type AgentLoadedSkillFragmentProvider = (
	input: AgentSkillContext,
) =>
	| readonly LoadedSkillFragmentSnapshot[]
	| Promise<readonly LoadedSkillFragmentSnapshot[]>;

/**
 * Holds only the current-process parent policy boundary for accepted child
 * Turns.  The source Tool-call remains the durable business request; no
 * Teammate or policy snapshot is written here.
 */
export function createAgentAdmissionRegistry(): AgentAdmissionRegistry {
	const byTurn = new Map<string, AgentSpawnAdmission>();
	return {
		register(admission) {
			const existing = byTurn.get(admission.childTurnId);
			if (existing && existing.agentSpawnId !== admission.agentSpawnId) {
				throw new Error(
					`normalized_agent_admission_conflict: ${admission.childTurnId}`,
				);
			}
			byTurn.set(admission.childTurnId, admission);
		},
		read(turnId) {
			return byTurn.get(turnId);
		},
		forget(turnId) {
			byTurn.delete(turnId);
		},
	};
}

type AgentDrainResult = {
	turnId: string;
	status:
		| "completed"
		| "failed"
		| "cancelled"
		| "interrupted"
		| "queued"
		| "waiting_input"
		| "waiting_agent"
		| "waiting_tool";
};

type AgentStopResult = {
	status: "stopped" | "timed_out";
	remainingTurnIds: string[];
};

export type AgentRuntime = {
	readonly supportsTurnSteer?: boolean;
	drainTurn(turnId: string): Promise<AgentDrainResult>;
	drainReadyTurns(): Promise<AgentDrainResult[]>;
	drainParentDependencies(
		parentTurnId: string,
	): Promise<AgentDrainResult[]>;
	stop(input?: { timeoutMs?: number }): Promise<AgentStopResult>;
	/** Synchronous host-close admission fence, before asynchronous owners are joined. */
	beginHostClose?(): void;
	waitForIdle(): Promise<void>;
	/** Abort only the supplied already-fenced Turns; other Agents remain live. */
	abortFencedTurns(turnIds: readonly string[]): number;
	/** Whether this runtime holds the child Turn now: its admission is registered or a drain of it is active (the startup self-check reads it). */
	holdsChildTurn?(turnId: string): boolean;
	teammateLane: TeammateTurnLane;
	model: ModelProviderRef;
};

export type AgentModelRuntime = {
	model: ModelProviderRef;
	adapter: ModelProviderAdapter;
	inference?: ModelRequest["inference"];
};

export function createAgentRuntime(input: {
	modelRetry?: ModelRetryExecutionOptions;
	persistProviderDebugPayloads?: boolean;
	/** Settings/remote per-model limit overrides for Agent requests. */
	modelLimits?: ModelLimitsOverrides;
	db: SessionDbHandle;
	model: ModelProviderRef;
	adapter: ModelProviderAdapter;
	inference?: ModelRequest["inference"];
	nimbling?: AgentModelRuntime;
	modelPersistence: ModelCallPersistence;
	toolInvocationService: ToolInvocationService;
	teammateLane: TeammateTurnLane;
	admissionRegistry?: AgentAdmissionRegistry;
	recoverAdmission?: AgentAdmissionRecovery;
	scratchManager?: ScratchDirectoryManager;
	now?: () => string;
	baseInstructions?: string;
	sessionProjectContext?: string;
	sessionProjectContextProvider?: (
		projectRoot: string,
	) => { text: string; title?: string } | undefined | Promise<{ text: string; title?: string } | undefined>;
	skillCandidateProvider?: AgentSkillCandidateProvider;
	loadedSkillFragmentProvider?: AgentLoadedSkillFragmentProvider;
	/** Resolves the Session's AINode policy a Teammate's tools are listed under (as the Flow runtime does). */
	policyResolver?: NodeAbilityPolicyResolver;
	/** Called when a settled direct chat leaves a queued AINode Turn waiting in the same Conversation. */
	wakeFlow?: (flowRunId: string) => void;
	/** Called after any Agent Turn settles, so a node Turn parked on the same Teammate lane re-checks it. */
	onTurnSettled?: () => void;
	/** Called after the child round of a background spawn ended: its result can now be delivered to the caller. */
	onAgentSpawnNoticeReady?: (childTurnId: string) => void;
}): AgentRuntime {
	type ActiveDrain = {
		controller: ModelCancellationController;
		hostCloseNamedTurnClosure: boolean;
		/**
		 * Ends this Turn's current tool work. Child Tasks commit their durable fence first; a named Agent's own direct
		 * chat yields without a terminal fence, retaining completed results for recovery.
		 */
		toolCancellation: ReturnType<typeof createToolCancellationController>;
		promise: Promise<AgentDrainResult>;
	};
	type DrainFailure = { turnId: string; error: unknown };
	const activeDrains = new Map<string, ActiveDrain>();
	// A timed-out stop may be retried after its last Tool writer has left the drain.
	const waitingToolClosures = new Set<string>();
	const drainFailures: DrainFailure[] = [];
	const now = () => input.now?.() ?? new Date().toISOString();
	let stopping = false;
	/** One follow-up drain per tick, however many Turns settle in it. */
	let readyDrainScheduled = false;

	const runtime: AgentRuntime = {
		supportsTurnSteer: true,
		teammateLane: input.teammateLane,
		model: input.model,
		beginHostClose() { stopping = true; },
		drainTurn(turnId) {
			const active = activeDrains.get(turnId);
			if (active) return active.promise;
			if (stopping) return stoppedDrainResult(input.db, turnId);
			const controller = createModelCancellationController();
			const toolCancellation = createToolCancellationController();
			const hostCloseNamedTurnClosure = isHostClosingNamedTurnClosure(input.db, turnId);
			let outcome: string | undefined;
			const drain = drainAgentTurn(
				input,
				runtime,
				turnId,
				now,
				controller,
				toolCancellation,
				() => stopping && hostCloseNamedTurnClosure,
			)
				.then((result) => {
					outcome = result.status;
					return result;
				})
				.catch((error) => {
					if (!isExecutionIntentionalYieldError(error)) {
						drainFailures.push({ turnId, error });
					}
					throw error;
				})
				.finally(() => {
					if (activeDrains.get(turnId)?.promise === drain) {
						activeDrains.delete(turnId);
						if (stopping && hostCloseNamedTurnClosure) forgetAgentExecution(input, turnId);
						const pending = input.db.sqlite.prepare(`SELECT 1 FROM conversation_items item
							WHERE item.item_id GLOB 'item_agent_direct_*'
							AND NOT EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=item.item_id) LIMIT 1`).get();
						// A Turn that left the queue frees the Conversation for the next queued Agent Turn behind it (a
						// second background task handed to the same Teammate). Nobody waits for a background child, so nothing
						// else would start it. Read the Turn's own durable state, not the drain result: a Turn that is
						// still queued or still running made no progress (a busy lane must not keep waking itself), and
						// one that failed on its way out has still left the queue.
						const settledRow = input.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string } | undefined;
						const leftQueue = settledRow !== undefined && agentTurnLeftQueue(settledRow.status);
						const queuedBehind = leftQueue && input.db.sqlite.prepare(`SELECT 1 FROM turns waiting
							WHERE waiting.conversation_id=(SELECT conversation_id FROM turns WHERE turn_id=?)
							  AND waiting.status='queued' AND waiting.turn_id<>? LIMIT 1`).get(turnId, turnId);
						// A message queued as a command of this Conversation (a Teammate's chat, an AINode-page message) is applied
						// once its Turn has left: only when the queue has an automatic head, so a held queue does not keep waking it.
						const settledConversation = (input.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(turnId) as { conversation_id: string } | undefined)?.conversation_id;
						const queuedCommand = leftQueue && settledConversation !== undefined
							&& readCommandQueueStateSync(input.db, `conversation:${settledConversation}`).automatic_head_command_id !== undefined;
						if (((pending && leftQueue) || queuedBehind || queuedCommand) && !stopping && !readyDrainScheduled) {
							readyDrainScheduled = true;
							queueMicrotask(() => {
								readyDrainScheduled = false;
								if (stopping) return;
								void runtime.drainReadyTurns().catch((error) => {
									if (!isSessionRuntimeClosingYield(error)) console.error("[nimblings] Queued Agent message dispatch failed:", error);
								});
							});
						}
						// A node Turn parked behind this chat resumes once the Conversation is idle.
						const waitingNode = input.db.sqlite.prepare(`SELECT node.flow_run_id FROM turns waiting
							JOIN node_runs node ON node.node_run_id=waiting.node_run_id
							JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
							WHERE waiting.conversation_id=(SELECT conversation_id FROM turns WHERE turn_id=?)
							  AND waiting.status='queued' AND flow.status IN ('running','waiting_input','waiting_agent','waiting_tool')
							LIMIT 1`).get(turnId) as { flow_run_id: string } | undefined;
						// Only a Turn that actually left the queue frees anything: a drain that
						// merely found the lane busy must not wake the lane waiters again, or
						// the two sides would keep waking each other without progress.
						if (outcome !== "queued") {
							// A node Turn parked on this Teammate's lane is waiting for lane
							// progress, not for a new kick; tell it the Conversation is free.
							input.onTurnSettled?.();
							if (waitingNode && !stopping) input.wakeFlow?.(waitingNode.flow_run_id);
						}
						// A background child's end, or the end of a Teammate Turn that may have outlived a notice (the child ended after
						// its last model request), is when a notice may have become due. Read the Turn's stored end, not the drain's result:
						// a drain that threw (a Turn stopped together with its caller) has none. Not while the host is shutting down.
						if (settledRow && isAgentTerminal(settledRow.status) && !stopping && (isBackgroundSpawnChild(input.db, turnId) || isTeammateTurn(input.db, turnId)))
							input.onAgentSpawnNoticeReady?.(turnId);
					}
				});
			activeDrains.set(turnId, { controller, toolCancellation, hostCloseNamedTurnClosure, promise: drain });
			return drain;
		},
		async drainReadyTurns() {
			if (stopping) return [];
			const results: AgentDrainResult[] = [];
			for (;;) {
				// A stop that began while the last batch ran ends the drain here: nothing more is applied or started.
				if (stopping) return results;
				// Queued AINode-page messages and sidebar messages both become direct
				// chat Turns once their Conversation is idle.
				applyIdleConversationQueuedSends(input.db, { now: now() });
				materializeQueuedAgentDirectMessages(input.db, now());
				const ready = readReadyAgentTurnIds(
					input.db,
					input.admissionRegistry,
					input.recoverAdmission,
				).filter((turnId) => !activeDrains.has(turnId));
				if (ready.length === 0) return results;
				const batch = await Promise.all(
					ready.map((turnId) => runtime.drainTurn(turnId)),
				);
				results.push(...batch);
				const madeProgress = batch.some((result) => result.status !== "queued");
				if (!madeProgress) return results;
			}
		},
		async drainParentDependencies(parentTurnId) {
			if (stopping) return [];
			const childTurnIds = readUnsettledChildTurnIds(
				input.db,
				parentTurnId,
				input.admissionRegistry,
				input.recoverAdmission,
			);
			if (childTurnIds.length === 0) return [];
			const direct = await Promise.all(
				childTurnIds.map((turnId) => runtime.drainTurn(turnId)),
			);
			await runtime.drainReadyTurns();
			return direct;
		},
		async waitForIdle() {
			while (activeDrains.size > 0) {
				await Promise.allSettled(
					[...activeDrains.values()].map((active) => active.promise),
				);
			}
			if (drainFailures.length > 0) {
				throw new AggregateError(
					drainFailures.map(
						(failure) =>
							new Error(`Normalized Agent drain failed: ${failure.turnId}`, {
								cause: failure.error,
							}),
					),
					"Normalized Agent drain failure after every active drain settled.",
				);
			}
		},
		holdsChildTurn(turnId) {
			return activeDrains.has(turnId) || input.admissionRegistry?.read(turnId) !== undefined;
		},
		abortFencedTurns(turnIds) {
			// A Turn parked by Flow Pause (an AINode Turn letting the
			// Teammate chat) is not fenced and is not this runtime's
			// drain: there is nothing to abort here. Every other Turn must already
			// carry its durable terminal fence before the provider abort is visible.
			const fenced = turnIds.filter((turnId) => {
				const row = input.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as {status:string}|undefined;
				if (!row) throw new Error(`agent_interrupt_requires_fence: ${turnId}`);
				if (row.status === "pausing" || row.status === "paused") return false;
				if (!isAgentTerminal(row.status)) throw new Error(`agent_interrupt_requires_fence: ${turnId}`);
				return true;
			});
			let count = 0;
			dropPausedRoundFailures(input, fenced);
			for (const turnId of fenced) {
				const drain = activeDrains.get(turnId);
				if (!drain) continue;
				// The fence is committed (checked above); now end the real work too, so a foreground command the Turn is
				// running stops with it instead of running on past the stop.
				const status = (input.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string }).status;
				drain.toolCancellation.abort(status === "interrupted" ? "interrupted" : "cancelled");
				if (drain.controller.abort("interrupted")) count += 1;
			}
			return count;
		},
		async stop(stopInput = {}) {
			stopping = true;
			clearPausedRoundFailures(input);
			const active = [...activeDrains.entries()];
			const fenceFailures: unknown[] = [];
			// The durable child/Model/Tool fence must commit before provider abort is
			// observable. Every active Turn is attempted even if another fence fails.
			for (const [turnId, drain] of active) {
				// The named parent yields for Resume, but its foreground child owes it
				// a definite close result. Background children keep the reopen contract.
				if (drain.hostCloseNamedTurnClosure && readAgentTurn(input.db, turnId)?.mode !== "foreground") continue;
				try {
					// A real Tool must observe cancellation and commit its own result
					// before its child Turn can end. Model-only fences still precede abort.
					if (drain.hostCloseNamedTurnClosure && foregroundClosureHasUnsettledTools(input.db, turnId)) {
						waitingToolClosures.add(turnId);
						continue;
					}
					fenceActiveAgentTurnForShutdown(input.db, turnId, now);
				} catch (error) {
					fenceFailures.push(error);
				}
			}
			notifySessionExecutionChanged(input.db);
			for (const [, drain] of active) {
				drain.toolCancellation.abort(drain.hostCloseNamedTurnClosure ? "host_closing" : "interrupted");
				drain.controller.abort("shutdown");
			}
			let settled = false;
			let drainFailure: unknown;
			try {
				settled = await settlesWithin(
					runtime.waitForIdle(),
					stopInput.timeoutMs ?? 10_000,
				);
			} catch (error) {
				drainFailure = error;
			}
			for (const turnId of waitingToolClosures) {
				try {
					if (!settled && !drainFailure && foregroundClosureHasUnsettledTools(input.db, turnId)) continue;
					fenceActiveAgentTurnForShutdown(input.db, turnId, now);
					waitingToolClosures.delete(turnId);
				} catch (error) {
					fenceFailures.push(error);
				}
			}
			if (drainFailure) {
				if (fenceFailures.length > 0) {
					throw new AggregateError(
						[...fenceFailures, drainFailure],
						"Normalized Agent shutdown fencing and drain wait both failed.",
					);
				}
				throw drainFailure;
			}
			if (fenceFailures.length > 0) {
				throw new AggregateError(
					fenceFailures,
					"Normalized Agent shutdown fence failed.",
				);
			}
			const remainingTurnIds = [...activeDrains.keys()].sort();
			return {
				status:
					settled && remainingTurnIds.length === 0 ? "stopped" : "timed_out",
				remainingTurnIds,
			};
		},
	};
	registerPausedRoundFailureOwner(runtime, input);
	return runtime;
}

/** Foreground delegations are settled by the child fence; other Tools own their actual close result. */
function foregroundClosureHasUnsettledTools(db: StorageReader, turnId: string): boolean {
	return Boolean(db.sqlite.prepare(`WITH RECURSIVE children(turn_id) AS (
	  SELECT ? UNION ALL SELECT spawn.child_turn_id FROM children parent
	  JOIN turns child ON child.parent_turn_id=parent.turn_id
	  JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id AND ${agentSpawnForegroundSql("spawn")}
	) SELECT 1 FROM tool_invocations tool
	LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
	WHERE COALESCE(call.turn_id,tool.direct_turn_id) IN (SELECT turn_id FROM children)
	  AND NOT EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.agent_spawn_id=tool.tool_invocation_id)
	  AND (operation.operation_status NOT IN ('finished','crashed') OR operation.outcome='unknown') LIMIT 1`).get(turnId));
}

/** Named direct replies and their actual spawned tasks yield for the host cut. */
function isHostClosingNamedTurnClosure(db: StorageReader, turnId: string): boolean {
	return Boolean(db.sqlite.prepare(`WITH RECURSIVE ancestors(turn_id) AS (
 SELECT ? UNION SELECT parent.turn_id FROM ancestors child JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id
 JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns parent ON parent.turn_id=call.turn_id)
 SELECT 1 FROM turns t JOIN actors a ON a.actor_id=t.actor_id WHERE t.turn_id IN (SELECT turn_id FROM ancestors)
 AND (t.node_run_id IS NOT NULL OR ${namedAgentTurnSql("t", "a")}) LIMIT 1`).get(turnId));
}

function stoppedDrainResult(
	db: StorageReader,
	turnId: string,
): Promise<AgentDrainResult> {
	const turn = readAgentTurn(db, turnId);
	if (!turn) return Promise.reject(new Error(`agent_turn_missing: ${turnId}`));
	return Promise.resolve({ turnId, status: dependencyStatus(turn.status) });
}

async function settlesWithin(
	promise: Promise<void>,
	timeoutMs: number,
): Promise<boolean> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then(() => true),
			new Promise<boolean>((resolve) => {
				timeout = setTimeout(() => resolve(false), timeoutMs);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function drainAgentTurn(
	input: {
		modelRetry?: ModelRetryExecutionOptions;
		persistProviderDebugPayloads?: boolean;
		modelLimits?: ModelLimitsOverrides;
		db: SessionDbHandle;
		model: ModelProviderRef;
		adapter: ModelProviderAdapter;
		inference?: ModelRequest["inference"];
		nimbling?: AgentModelRuntime;
		modelPersistence: ModelCallPersistence;
		toolInvocationService: ToolInvocationService;
		teammateLane: TeammateTurnLane;
		admissionRegistry?: AgentAdmissionRegistry;
		recoverAdmission?: AgentAdmissionRecovery;
		scratchManager?: ScratchDirectoryManager;
		baseInstructions?: string;
		sessionProjectContext?: string;
		sessionProjectContextProvider?: (
			projectRoot: string,
		) => { text: string; title?: string } | undefined | Promise<{ text: string; title?: string } | undefined>;
		skillCandidateProvider?: AgentSkillCandidateProvider;
		loadedSkillFragmentProvider?: AgentLoadedSkillFragmentProvider;
		policyResolver?: NodeAbilityPolicyResolver;
	},
	runtime: AgentRuntime,
	turnId: string,
	now: () => string,
	cancellation: ModelCancellationController,
	toolCancellation: ToolCancellationToken,
	shouldYieldForHostClose: () => boolean,
): Promise<AgentDrainResult> {
	/** A pause holds the Turn: keep the failure it would have ended with (if any) for after Continue and let it go. */
	const letGoIfHeld = (failure?: PausedTurnFailure): AgentDrainResult | undefined => {
		const row = readAgentTurn(input.db, turnId);
		if (row?.status !== "pausing" && row?.status !== "paused") return undefined;
		if (failure) rememberPausedRoundFailure(input, turnId, failure, (kept) => { const keptRow = readAgentTurn(input.db, kept); return !keptRow || isAgentTerminal(keptRow.status); });
		input.teammateLane.release(turnId);
		return { turnId, status: dependencyStatus(row.status) };
	};
	/**
	 * Before new work in a round (a model call, its retry, a compaction, tools): a pause holding the Turn lets it go.
	 * So does a Turn that Continue already queued again while this drain slept (a retry wait spanning the whole
	 * pause): the next drain takes it up and runs it again.
	 */
	const workCheckpoint = async () => {
		await checkpoint();
		const row = input.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string } | undefined;
		if (row?.status === "pausing" || row?.status === "paused" || row?.status === "queued") throw new AgentTurnHeldByPauseError(turnId);
	};
	const checkpoint = async () => {
		if (shouldYieldForHostClose()) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
		await waitForSessionExecution(input.db, {
			stopped: () => shouldYieldForHostClose() || sessionExecutionTargetStoppedSync(input.db, { turn_id: turnId }),
			onPark: () => input.teammateLane.release(turnId),
		});
		if (shouldYieldForHostClose()) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
	};

	type RoundExit = Exclude<TurnPhaseResult<AgentDrainResult>, { kind: "proceed" }>;
	class AgentTurnRound {
		admission!: AgentSpawnAdmission;
		acquisition!: Extract<Awaited<ReturnType<TeammateTurnLane["acquire"]>>, { kind: "acquired" }>;
		turn!: NonNullable<ReturnType<typeof readAgentTurn>>;
		effectivePolicy!: EffectiveAbilityPolicy;
		durableResponse: ReturnType<typeof readLatestDurableModelResponse>;
		replayDurableResponse!: boolean;
		maxTurns: number | undefined;
		roleModel!: AgentModelRuntime;
		buildRequest!: () => ReturnType<typeof buildAgentModelRequest>;
		request!: ModelRequest;
		visibleToolIds!: ReadonlySet<string>; listedToolIds!: ReadonlySet<string>;
		compact!: (force: boolean) => ReturnType<typeof maybeCompactAgentContext>;
		toolCalls!: ModelToolCall[];
	}
	class AgentTurnOwner implements ModelTurnLoopOwner<AgentDrainResult, ModelResponse> {
		round!: AgentTurnRound;
		// Over budget means compact, never drop history. Another compaction may follow once a normal call has run;
		// a call right after a compaction that still does not fit (or is refused again) fails the round.
		compactedBeforeThisCall = false;
		*enterRound(): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> {
			this.round = new AgentTurnRound();

			(yield* wait(checkpoint()));
			const existing = readAgentTurn(input.db, turnId);
			if (!existing) throw new Error(`agent_turn_missing: ${turnId}`);
			if (isAgentTerminal(existing.status)) {
				forgetAgentExecution(input, turnId);
				return { kind: "return", result: { turnId, status: existing.status } };
			}
			if (existing.status !== "queued" && existing.status !== "running") {
				input.teammateLane.release(turnId);
				return { kind: "return", result: { turnId, status: dependencyStatus(existing.status) } };
			}
			let admission = input.admissionRegistry?.read(turnId);
			if (!admission && input.recoverAdmission) {
				admission = (yield* wait(input.recoverAdmission(turnId)));
				input.admissionRegistry?.register(admission);
			}
			if (!admission) {
				return { kind: "return", result: { turnId, status: "queued" } };
			}

			let acquisition: Awaited<ReturnType<TeammateTurnLane["acquire"]>>;
			try {
				acquisition =
					existing.status === "running"
						? (yield* wait(input.teammateLane.recover(turnId)))
						: (yield* wait(input.teammateLane.acquire(turnId)));
			} catch (error) {
				// A replacement Turn whose interruption cleanup is still running is not
				// ready yet; the interrupt coordinator dispatches again once prepared.
				if (error instanceof TurnInterruptCleanupPendingError) {
					return { kind: "return", result: { turnId, status: "queued" } };
				}
				if (!(error instanceof TeammateTurnResolutionError)) throw error;
				const failedTurn = readAgentTurn(input.db, turnId);
				if (!failedTurn) throw new Error(`agent_turn_missing: ${turnId}`);
				if (!isAgentTerminal(failedTurn.status)) {
					failAgentRound(input.db, failedTurn, {
							code: error.code,
							message: error.message,
							retryable: false,
							actor_id: error.actorId,
							node_run_id: error.nodeRunId,
							teammate_id: error.teammateId,
						}, now());
				}
				forgetAgentExecution(input, turnId);
				return { kind: "return", result: { turnId, status: "failed" } };
			}
			if (acquisition.kind === "queued") {
				return { kind: "return", result: { turnId, status: "queued" } };
			}

			Object.assign(this.round, { admission, acquisition });
			return yield* this.inRoundCatch(this.enterRoundTail());
		}
		*enterRoundTail(): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> {
			const { admission, acquisition } = this.round;
			const turn = readAgentTurn(input.db, turnId);
			if (turn?.status !== "running") {
				throw new Error(`agent_turn_dispatch_fenced: ${turnId}`);
			}
			const pausedFailure = readPausedRoundFailure(input, turnId);
			if (pausedFailure) {
				// The record goes only once the failure is written (forgetting the
				// execution drops it): a write that fails keeps it, never a new call.
				failAgentRound(input.db, turn, pausedFailure, now());
				forgetAgentExecution(input, turnId);
				return { kind: "return", result: { turnId, status: "failed" } };
			}
			const effectivePolicy = resolveCurrentTeammateExecutionPolicy({
				parentPolicy: admission.parentEffectivePolicy,
				teammate: acquisition.teammate,
				requestedPolicy: admission.requestedAbilityPolicy,
				actorId: turn.actor_id,
				turnId,
				now,
			});
			const durableResponse = readLatestDurableModelResponse(input.db, turnId);
			const replayDurableResponse =
				durableResponse !== undefined &&
				((durableResponse.toolCalls.length === 0 && readPendingTurnSteersSync(input.db, turnId).length === 0 &&
					!hasTurnSteerAfterModelCallSync(input.db, turnId, durableResponse.modelCallId)) ||
					durableResponse.pendingToolCalls.length > 0);
			const maxTurns = acquisition.teammate?.maxTurns;
			if (
				!replayDurableResponse &&
				maxTurns &&
				modelCallCount(input.db, turnId) >= maxTurns
			) {
				const answer = durableResponse?.response.status === "completed" && durableResponse.toolCalls.length === 0
					? modelFinalText(durableResponse.response) : undefined;
				if (answer) {
					completeAgentRound(input.db, turn, answer, now(), true);
					forgetAgentExecution(input, turnId);
					return { kind: "return", result: { turnId, status: "completed" } };
				}
				failAgentRound(input.db, turn, {
						code: "agent_max_turns_exceeded",
						message: `Teammate ${acquisition.teammate?.id ?? turn.actor_id} exceeded maxTurns=${maxTurns}.`,
						retryable: false,
					}, now());
				forgetAgentExecution(input, turnId);
				return { kind: "return", result: { turnId, status: "failed" } };
			}
			Object.assign(this.round, { turn, effectivePolicy, durableResponse, replayDurableResponse, maxTurns });
			return { kind: "proceed" };
		}
		*prepareRound(): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> { return yield* this.inRoundCatch(this.prepareRoundBody()); }
		*prepareRoundBody(): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> {
			const { turn, acquisition, effectivePolicy, replayDurableResponse, maxTurns } = this.round;
			// The tools and Skills a Teammate lists do not depend on who asked for this Turn; the Turn's own policy
			// decides the calls.
			const listPolicy = acquisition.teammate
				? teammateListPolicy({ teammate: acquisition.teammate, actorId: turn.actor_id, turnId, now, policyResolver: input.policyResolver })
				: turn.actor_kind === "nimbling" ? nimblingToolListPolicy({ actorId: turn.actor_id, turnId, now, policyResolver: input.policyResolver }) : undefined;
			const skillContext: AgentSkillContext = {
				actorId: turn.actor_id,
				conversationId: turn.conversation_id,
				turnId: turn.turn_id,
				teammate: acquisition.teammate,
				delegatedInput: readAgentDelegatedInput(input.db, turn),
				effectivePolicy,
				now,
			};
			const [skillCandidates, loadedSkillFragments] = (yield* wait(Promise.all([
				input.skillCandidateProvider?.(listPolicy ? { ...skillContext, effectivePolicy: listPolicy } : skillContext) ?? [],
				input.loadedSkillFragmentProvider?.(listPolicy ? { ...skillContext, effectivePolicy: listPolicy } : skillContext) ?? [],
			])));
			const roleModel = turn.actor_kind === "nimbling" ? input.nimbling ?? input : input;
			const suppliedProjectContext = input.sessionProjectContext === undefined
				? (yield* wait(input.sessionProjectContextProvider?.(input.db.session.project_root)))
				: undefined;
			// A Teammate's (or a node agent's) conversation keeps the project instructions and definition it was
			// given; a change reaches it as a message at the start of the next Turn.
			const sharedConversation = acquisition.teammate !== undefined || turn.actor_kind === "teammate"
				|| (!turn.agent_spawn_id && readDirectChatOwnerNode(input.db, turn.conversation_id) !== undefined);
			const listsPeers = acquisition.teammate && listPolicy && canListTeammatePeers(listPolicy);
			let teammateCatalog: string | undefined;
			// Every Agent conversation keeps the project instructions it was given; a Teammate's also its definition.
			if (!replayDurableResponse && modelCallCount(input.db, turnId) === 0) {
				const project = input.sessionProjectContext ?? suppliedProjectContext?.text;
				if (listsPeers && acquisition.teammate) {
					teammateCatalog = yield* wait(readTurnTeammateCatalog(
						input.db, turn.conversation_id, turnId,
						() => input.teammateLane.listProjectTeammates?.(), acquisition.teammate.id,
					));
				}
				settleTurnContext(input.db, { conversationId: turn.conversation_id, turnId, current: {
					...(project !== undefined ? { project } : {}),
					...(teammateCatalog !== undefined ? { teammates: teammateCatalog } : {}),
					...(acquisition.teammate?.prompt !== undefined ? { definition: acquisition.teammate.prompt } : {}),
				} });
			}
			// A Teammate's background Nimbling (or background Shell command) that ended while this Turn runs reaches
			// the Turn before its next model request, as a system Item (the same for a Captain Turn). Only a Turn outside any node reads them here; a round whose Turn has
			// ended becomes a queued notice input instead.
			// What a Session Stop or Kill left for this Conversation is delivered to a real input's Turn first (the notices below wait for it); a notice Turn only reads a Reminder.
			if (!replayDurableResponse) attachStopSummaryForTurn(input.db, turnId, now());
			if (!replayDurableResponse && turn.actor_kind === "teammate") deliverTurnNotices(input.db, turnId, now);
			const contextBaseline = baselineContextVersions(input.db, turn.conversation_id);
			const buildRequest = () => buildAgentModelRequest({
				db: input.db,
				turn,
				modelLimits: input.modelLimits,
				model:
					acquisition.teammate?.model &&
					acquisition.teammate.model !== "inherit"
						? {
								provider_id: roleModel.model.provider_id,
								model_id: acquisition.teammate.model,
							}
						: roleModel.model,
				teammatePrompt: acquisition.teammate?.prompt,
				teammateName: acquisition.teammate?.name,
				teammateInference: teammateInference(acquisition.teammate) ?? roleModel.inference,
				baseInstructions: input.baseInstructions,
				sessionProjectContext: input.sessionProjectContext ?? suppliedProjectContext?.text,
				sessionProjectContextTitle: suppliedProjectContext?.title,
				...(contextBaseline ? { contextBaseline } : {}),
				teammateCatalog: listsPeers ? (contextBaseline ? contextBaseline.teammates : teammateCatalog) : undefined,
				...(listPolicy ? { listPolicy } : {}),
				effectivePolicy,
				toolSpecs: input.toolInvocationService.listSpecs(),
				skillCandidates,
				loadedSkillFragments,
			});
			const { request, visibleToolIds, listedToolIds } = buildRequest();
			const compact = (force: boolean) => maybeCompactAgentContext({
				db: input.db, turn, request, adapter: roleModel.adapter, modelPersistence: input.modelPersistence,
				persistProviderDebugPayloads: input.persistProviderDebugPayloads,
				modelRetry: input.modelRetry, cancellation, checkpoint: workCheckpoint, now, force, maxTurns, shouldYieldForHostClose,
				...(sharedConversation ? { results: readConversationResultHandoffs(input.db, turnId) } : {}),
				afterCheckpoint: () => rebaseTurnContext(input.db, { conversationId: turn.conversation_id, turnId }),
			}, { modelCallCount, latestModelCallId });
			Object.assign(this.round, { roleModel, buildRequest, request, visibleToolIds, listedToolIds, compact });
			return { kind: "proceed" };
		}
		*beforeModel(): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> { return yield* this.inRoundCatch(this.beforeModelBody()); }
		*beforeModelBody(): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> {
			const { replayDurableResponse, compact } = this.round;
			if (!replayDurableResponse && !this.compactedBeforeThisCall) {
				const compacted = (yield* wait(compact(false)));
				if (compacted.kind === "stale") return { kind: "rebuild" };
				if (compacted.kind !== "not_due") {
					// Start the round again, whether the compaction worked or not: the model-call limit is checked
					// before the next request, after the calls the compaction may have spent.
					this.compactedBeforeThisCall = true;
					return { kind: "rebuild" };
				}
			}
			(yield* wait(workCheckpoint()));
			return { kind: "proceed" };
		}
		*obtainResponse(): TurnPhaseGenerator<RoundExit | { kind: "response"; response: ModelResponse }> { return yield* this.inRoundCatch(this.obtainResponseBody()); }
		*obtainResponseBody(): TurnPhaseGenerator<RoundExit | { kind: "response"; response: ModelResponse }> {
			const { turn, replayDurableResponse, durableResponse, maxTurns, request, roleModel, buildRequest, compact } = this.round;
			let response: ModelResponse;
			try {
				response = replayDurableResponse
				? durableResponse!.response
				: (yield* wait(callAgentTurnModel({
						retry: { ...input.modelRetry, checkpoint: workCheckpoint, ...(maxTurns ? { policy: { ...input.modelRetry?.policy, max_attempts: capModelRetryAttempts(input.modelRetry?.policy, maxTurns - modelCallCount(input.db, turnId)) } } : {}) },
						request,
						prepareRetryRequest: () => { deliverRuntimeNoticesForTurn(input.db, turnId, now()); appendRuntimeNoticeEndCorrectionsForTurn(input.db, turnId, now()); return buildRequest().request; },
						// Same budget step as AINode, after the final model selection: it never drops history.
						prepareRequest: (selected: ModelRequest) => fitModelRequestToBudget(selected,
							{ ...ledgerCalibrationFor(readConversationContextLedger(input.db, turn.conversation_id), selected.model), imageMissing: createSessionImageResolver(input.db).imageMissing }),
						adapter: roleModel.adapter,
						persistence: input.modelPersistence,
						persistProviderDebugPayloads: input.persistProviderDebugPayloads,
						imageResolver: createSessionImageResolver(input.db),
						execution: {
							session_id: input.db.session.session_id,
							owner_actor_id: turn.actor_id,
						},
						cancellation,
						shouldYieldForHostClose,
						noAttemptsMessage: "Model retry controller did not execute any attempts.",
					})));
			} catch (error) {
				if (!(error instanceof ModelContextBudgetError) || error.detail.reason !== "history_exceeds_budget") throw error;
				// The history no longer fits: compact it, unless this request already followed a compaction.
				const compacted = this.compactedBeforeThisCall ? undefined : (yield* wait(compact(true)));
				if (compacted?.kind === "stale") return { kind: "rebuild" };
				if (compacted?.kind === "compacted") {
					this.compactedBeforeThisCall = true;
					return { kind: "rebuild" };
				}
				const insufficient = {
					code: "agent_context_compaction_insufficient",
					message: `${error.message} Compacting the history did not make it fit${compacted?.kind === "failed" ? `: ${withoutClosingPeriod(compacted.reason)}` : ""}; history is never dropped silently.`,
					retryable: false,
				};
				// A pause that came during the forced compaction: fail after Continue, not now.
				const heldInsufficient = letGoIfHeld(insufficient);
				if (heldInsufficient) return { kind: "return", result: heldInsufficient };
				failAgentRound(input.db, turn, insufficient, now());
				forgetAgentExecution(input, turnId);
				return { kind: "return", result: { turnId, status: "failed" } };
			}
			return { kind: "response", response };
		}
		*afterResponse(response: ModelResponse): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> { return yield* this.inRoundCatch(this.afterResponseBody(response)); }
		*afterResponseBody(response: ModelResponse): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult>> {
			const { turn, compact } = this.round;
			const followedCompaction = this.compactedBeforeThisCall;
			this.compactedBeforeThisCall = false;
			// A pause reached this Turn while its model call ran (a child of a
			// paused node Turn): start nothing new and neither end nor fail it. A
			// reply is durable; Continue queues the Turn again and the next drain
			// replays it. A refused context starts no compaction now: after
			// Continue the request goes again and a second refusal compacts as
			// usual. Any other failure is remembered so that the Turn fails after
			// Continue as it would have without the pause, without a new call.
			const callFailure = response.status === "failed" ? agentModelFailure(response) : undefined;
			const compactionWouldFollow = response.error?.code === "provider_context_length" && !followedCompaction;
			const heldAfterCall = letGoIfHeld(compactionWouldFollow ? undefined : callFailure);
			if (heldAfterCall) return { kind: "return", result: heldAfterCall };
			if (response.status !== "completed" && compactionWouldFollow) {
				// The provider refused the context: summarise and rerun this step, once per refusal.
				const compacted = (yield* wait(compact(true)));
				if (compacted.kind === "stale") return { kind: "rebuild" };
				if (compacted.kind === "compacted") {
					this.compactedBeforeThisCall = true;
					return { kind: "rebuild" };
				}
				// A pause that came during the forced compaction: fail after Continue, not now.
				const heldAfterCompaction = letGoIfHeld(callFailure);
				if (heldAfterCompaction) return { kind: "return", result: heldAfterCompaction };
			}
			return { kind: "proceed" };
		}
		*inspect(response: ModelResponse): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult> | { kind: "tools" }> { return yield* this.inRoundCatch(this.inspectBody(response)); }
		*inspectBody(response: ModelResponse): TurnPhaseGenerator<TurnPhaseResult<AgentDrainResult> | { kind: "tools" }> {
			const { turn, replayDurableResponse, durableResponse } = this.round;
			if (response.status !== "completed") {
				if (
					response.status === "cancelled" ||
					response.status === "interrupted"
				) {
					cancelAgentRound(input.db, turn, now(), response.error?.message ?? "Agent ModelCall was cancelled before completion.");
					forgetAgentExecution(input, turnId);
					return { kind: "return", result: { turnId, status: "cancelled" } };
				}
				const error = agentModelFailure(response);
				failAgentRound(input.db, turn, error, now());
				forgetAgentExecution(input, turnId);
				return { kind: "return", result: { turnId, status: "failed" } };
			}

			if (shouldYieldForHostClose()) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
			const toolCalls = replayDurableResponse
				? [...durableResponse!.pendingToolCalls]
				: modelToolCalls(response);
			if (toolCalls.length === 0) {
				const text = modelFinalText(response);
				if (!text) {
					failAgentRound(input.db, turn, {
							code: MODEL_EMPTY_RESPONSE_CODE,
							message: MODEL_EMPTY_RESPONSE_MESSAGE,
							retryable: false,
						}, now());
					forgetAgentExecution(input, turnId);
					return { kind: "return", result: { turnId, status: "failed" } };
				}
				completeAgentRound(input.db, turn, text, now());
				forgetAgentExecution(input, turnId);
				return { kind: "return", result: { turnId, status: "completed" } };
			}
			this.round.toolCalls = toolCalls;
			return { kind: "tools" };
		}
		*runTools(): TurnPhaseGenerator<TurnToolsResult<AgentDrainResult>> {
			const result = yield* this.inRoundCatch(this.runToolsBody());
			return result.kind === "return" ? { kind: "exit", result: result.result } : { kind: "continue" };
		}
		*runToolsBody(): TurnPhaseGenerator<RoundExit> {
			const { turn, effectivePolicy, visibleToolIds, listedToolIds, replayDurableResponse, durableResponse, toolCalls } = this.round;
			(yield* wait(workCheckpoint()));
			const invocationInput = {
				refusalContext: turnRefusalContext(input.db, turn.turn_id, turn.conversation_id),
				db: input.db,
				service: input.toolInvocationService,
				// A Stop of this Turn (or of a Turn above it) ends the call that is running, not only the Model call.
				cancellation: toolCancellation,
				turn,
				sessionId: input.db.session.session_id,
				effectivePolicy,
				visibleToolIds, listedToolIds: [...listedToolIds],
				modelCallId: replayDurableResponse
					? durableResponse!.modelCallId
					: latestModelCallId(input.db, turnId),
			};
			// Validate the original persisted batch, even when only its last call
			// remains pending after a lane release or process recovery.
			const batchToolCalls = replayDurableResponse ? durableResponse!.toolCalls : toolCalls;
			const mixedQuestionnaire = batchToolCalls.length > 1 &&
				batchToolCalls.some(call => call.tool_id === USER_INPUT_REQUEST_TOOL_ID);
			const executions =
				batchToolCalls.length > 1 &&
				batchToolCalls.some((toolCall) => toolCall.tool_id === AGENT_SPAWN_TOOL_ID)
					? (yield* wait(invokeAgentToolBatch({
							...invocationInput,
							toolCalls, batchToolCalls,
						})))
					: [
							// Tool admission moves this Turn to waiting_tool. Settle it
							// and reacquire the lane before admitting the next pending
							// call from the same durable Model response.
							(yield* wait(invokeAgentTool({
								...invocationInput,
								toolCall: toolCalls[0]!,
								mixedQuestionnaire,
							}))),
						];
			const spawnedChildren = childTurnsFromExecutions(input.db, executions);
			const current = readAgentTurn(input.db, turnId);
			if (!current) throw new Error(`agent_turn_missing: ${turnId}`);
			if (current.status !== "running") input.teammateLane.release(turnId);
			if (spawnedChildren.length > 0) {
				(yield* wait(Promise.all(
					spawnedChildren.map((childTurnId) => runtime.drainTurn(childTurnId)),
				)));
				(yield* wait(runtime.drainReadyTurns()));
			}
			const after = readAgentTurn(input.db, turnId);
			if (!after) throw new Error(`agent_turn_missing: ${turnId}`);
			if (after.status === "queued") return { kind: "rebuild" };
			if (after.status === "running") return { kind: "rebuild" };
			return { kind: "return", result: { turnId, status: dependencyStatus(after.status) } };
		}
		*inRoundCatch<T>(body: TurnPhaseGenerator<T>): TurnPhaseGenerator<T | RoundExit> {
			try { return yield* body; } catch (error) {
				input.teammateLane.release(turnId);
				if (error instanceof AgentTurnHeldByPauseError) return { kind: "return", result: { turnId, status: "queued" } };
				if (isExecutionIntentionalYieldError(error)) throw error;
				if (shouldYieldForHostClose() && isDurableModelCallIntentionalYieldError(error))
					throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
				const current = readAgentTurn(input.db, turnId);
				if (
					current?.status === "cancelled" &&
					isCancelledAgentModelCompletion(input.db, turnId, error)
				) {
					forgetAgentExecution(input, turnId);
					return { kind: "return", result: { turnId, status: "cancelled" } };
				}
				if (cancellation.aborted && current && isAgentTerminal(current.status)) {
					forgetAgentExecution(input, turnId);
					return { kind: "return", result: { turnId, status: "cancelled" } };
				}
				if (current && !isAgentTerminal(current.status)) {
					if (error instanceof TurnSteerSelectionStaleError || error instanceof TurnSteerContinuationRequiredError) return { kind: "rebuild" };
					try {
						failAgentRound(input.db, current, runtimeFailure(error), now());
						forgetAgentExecution(input, turnId);
						return { kind: "return", result: { turnId, status: "failed" } };
					} catch (terminalError) {
						throw new AggregateError(
							[error, terminalError],
							`Normalized Agent drain and terminal failure both failed: ${turnId}`,
						);
					}
				}
				throw error;
			}
		}
	}
	return runModelTurn(new AgentTurnOwner()).finally(() => {
		if (!input.scratchManager) return;
		try {
			const row = input.db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id=?")
				.get(turnId) as { status: string } | undefined;
			if (row && TERMINAL_AGENT_TURN_STATUSES.has(row.status)) {
				input.scratchManager.endScope(turnScratchScopeKey(turnId));
			}
		} catch {
			// Best effort: DB may be closing; Session close runs disposeAll().
		}
	});
}

const TERMINAL_AGENT_TURN_STATUSES: ReadonlySet<string> = new Set([
	"completed",
	"failed",
	"cancelled",
	"interrupted",
]);

// Preserve the Agent owner's original generate -> response collector -> event
// collector promise layers; their adoption order also schedules spawned work.
async function callAgentTurnModel(input: Parameters<typeof callTurnModel>[0]): Promise<ModelResponse> {
	return collectAgentTurnModelResponse(input);
}

async function collectAgentTurnModelResponse(input: Parameters<typeof callTurnModel>[0]): Promise<ModelResponse> {
	return (await callTurnModel(input)).response;
}

/** A parent Stop can fence a child before its own provider observes abort. */
function isCancelledAgentModelCompletion(
	db: StorageReader,
	turnId: string,
	error: unknown,
): boolean {
	const prefix = "model_completion_fenced: ";
	if (!(error instanceof Error) || !error.message.startsWith(prefix)) return false;
	const modelCallId = error.message.slice(prefix.length);
	return Boolean(db.sqlite.prepare(`
		SELECT 1 FROM model_calls call
		JOIN operations operation ON operation.operation_id=call.model_call_id
		WHERE call.model_call_id=? AND call.turn_id=?
		  AND operation.operation_status='finished' AND operation.outcome='cancelled'
	`).get(modelCallId, turnId));
}

function readAgentTurn(
	db: StorageReader,
	turnId: string,
): AgentTurnRow | undefined {
	return db.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.input_item_id, turn_row.conversation_id, turn_row.actor_id,
			       actor.actor_kind, turn_row.execution_teammate_id,
			       turn_row.status, spawn.agent_spawn_id, own_spawn.mode,
			       CASE
			         WHEN own_spawn.child_turn_id IS NOT NULL THEN NULL
			         WHEN origin.turn_id IS NOT NULL THEN origin.turn_id
			         WHEN turn_row.node_run_id IS NULL AND turn_row.parent_turn_id IS NULL THEN turn_row.turn_id
			         ELSE NULL
			       END AS direct_origin_turn_id
			FROM turns turn_row
			JOIN actors actor ON actor.actor_id=turn_row.actor_id
			LEFT JOIN agent_spawns own_spawn ON own_spawn.child_turn_id=turn_row.turn_id
			LEFT JOIN turns origin ON origin.turn_id=turn_row.parent_turn_id
			  AND origin.actor_id=turn_row.actor_id AND origin.conversation_id=turn_row.conversation_id
			LEFT JOIN agent_spawns spawn ON spawn.child_turn_id=COALESCE(own_spawn.child_turn_id, origin.turn_id)
			WHERE turn_row.turn_id=?
			  AND (spawn.agent_spawn_id IS NOT NULL OR (${DIRECT_CHAT_TURN_SQL}))
		`)
		.get(turnId) as AgentTurnRow | undefined;
}

/**
 * A direct chat Turn without any spawn: the user talking to a Teammate, a nimbling
 * or an AINode's agent in its own Conversation, outside every Graph node.
 */
const DIRECT_CHAT_TURN_SQL = `
	turn_row.node_run_id IS NULL AND turn_row.parent_turn_id IS NULL
	AND (
	  actor.actor_kind IN ('teammate', 'nimbling')
	  OR EXISTS (SELECT 1 FROM ai_node_owners owner WHERE owner.conversation_id=turn_row.conversation_id)
	)`;

/** For an AINode agent's Conversation (an AINode without a Teammate): the node it ran last. */
function readDirectChatOwnerNode(
	db: StorageReader,
	conversationId: string,
): { graph_node_id: string; label: string | null } | undefined {
	return db.sqlite
		.prepare(`
			SELECT json_extract(graph_node.value, '$.graph_node_id') AS graph_node_id,
			       json_extract(graph_node.value, '$.label') AS label
			FROM ai_node_owners owner
			-- A node Conversation continued by later Runs answers as the node it ran last.
			LEFT JOIN node_runs latest ON latest.node_run_id=(
			  SELECT node_turn.node_run_id FROM turns node_turn
			  WHERE node_turn.conversation_id=owner.conversation_id AND node_turn.node_run_id IS NOT NULL
			  ORDER BY node_turn.turn_ordinal DESC LIMIT 1)
			JOIN flow_runs flow ON flow.flow_run_id=COALESCE(latest.flow_run_id, owner.flow_run_id)
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN json_each(snapshot.graph_json, '$.graph.nodes') graph_node
			  ON json_extract(graph_node.value, '$.graph_node_id')=COALESCE(latest.graph_node_id, owner.graph_node_id)
			WHERE owner.conversation_id=?
			LIMIT 1
		`)
		.get(conversationId) as { graph_node_id: string; label: string | null } | undefined;
}

function requireSpawnId(turn: AgentTurnRow): string {
	if (!turn.agent_spawn_id) throw new Error(`agent_spawn_missing: ${turn.turn_id}`);
	return turn.agent_spawn_id;
}

function buildAgentModelRequest(input: {
	db: SessionDbHandle;
	turn: AgentTurnRow;
	model: ModelProviderRef;
	modelLimits?: ModelLimitsOverrides;
	teammatePrompt?: string;
	teammateName?: string;
	teammateInference?: ModelRequest["inference"];
	baseInstructions?: string;
	sessionProjectContext?: string;
	sessionProjectContextTitle?: string;
	/** The versions a Teammate's or node agent's conversation opens with (see conversation-context). */
	contextBaseline?: ContextVersions;
	teammateCatalog?: string;
	/** The Teammate's tool list, when it differs from what this Turn may call. */
	listPolicy?: EffectiveAbilityPolicy;
	toolSpecs: readonly ToolSpec[];
	effectivePolicy: EffectiveAbilityPolicy;
	skillCandidates: readonly SkillCandidateSummary[];
	loadedSkillFragments: readonly LoadedSkillFragmentSnapshot[];
}): { request: ModelRequest; visibleToolIds: ReadonlySet<string>; listedToolIds: ReadonlySet<string> } {
	const ownerNode = input.turn.agent_spawn_id ? undefined : readDirectChatOwnerNode(input.db, input.turn.conversation_id);
	const teammate = input.teammatePrompt !== undefined || input.turn.actor_kind === "teammate";
	// A Teammate's or node agent's Turn outside a node is built like its AINode visits.
	if (teammate || ownerNode) {
		const role = teammate
			? TEAMMATE_IDENTITY_PROMPT({
					name: input.teammateName ?? input.turn.execution_teammate_id ?? input.turn.actor_id,
					definition: input.contextBaseline ? input.contextBaseline.definition : input.teammatePrompt,
				})
			: AI_NODE_AGENT_IDENTITY_PROMPT({ graphNodeId: ownerNode!.graph_node_id, ...(ownerNode!.label ? { nodeLabel: ownerNode!.label } : {}) });
		const { request, visibleToolIds, listedToolIds } = buildConversationTurnRequest({
			db: input.db,
			turn: input.turn,
			model: input.model,
			modelLimits: input.modelLimits,
			inference: input.teammateInference,
			baseInstructions: input.baseInstructions,
			role,
			actorKind: teammate ? "teammate" : "ordinary_agent",
			teammateCatalog: input.teammateCatalog,
			sessionProjectContext: input.contextBaseline ? input.contextBaseline.project : input.sessionProjectContext,
			sessionProjectContextTitle: input.sessionProjectContextTitle,
			listPolicy: input.listPolicy ?? input.effectivePolicy,
			callablePolicy: input.effectivePolicy,
			// The catalog an AINode request starts from, so the listed tools match the conversation's node visits.
			toolSpecs: toolCatalogSpecsFromInvocationService(input.toolSpecs),
			skillCandidates: input.skillCandidates,
			loadedSkillFragments: input.loadedSkillFragments,
			delegated: input.turn.agent_spawn_id !== null && !input.turn.direct_origin_turn_id,
		});
		const next = { ...request, output_contract: { ...request.output_contract!, result_contract_text: SPAWNED_AGENT_PROMPT({ audience: input.turn.direct_origin_turn_id || !input.turn.agent_spawn_id ? "user" : "parent" }).resultContract } };
		// A copy keeps what is attached to the request object: Replay's recording authority and the steer selection.
		const authority = getModelRequestRecordingNormalizationAuthority(request);
		if (authority) markModelRequestForRecordingNormalization(next, authority);
		copyTurnSteerSelection(request, next);
		return { request: next, visibleToolIds, listedToolIds };
	}
	const nimbling = input.turn.actor_kind === "nimbling";
	const { abilityLayer, visibleToolIds, listedToolIds } = buildAgentAbilityLayers({
		model: input.model,
		effectivePolicy: input.effectivePolicy,
		nodeKind: "AINode",
		actorKind: agentModelActorKind(input.turn, input.teammatePrompt),
		actorId: input.turn.actor_id,
		conversationId: input.turn.conversation_id,
		turnId: input.turn.turn_id,
		toolCatalog: { specs: input.toolSpecs.map(modelToolSpec) },
		skillCandidates: input.skillCandidates,
	}, input.listPolicy);
	const loadedSkills = selectLoadedSkillFragments({
		loadedFragments: input.loadedSkillFragments,
		effectivePolicy: input.effectivePolicy,
	});
	const limits = resolveModelLimits(input.model, input.modelLimits);
	// A nimbling knows only its one task; an ordinary spawned Agent answers its parent (or the user it now talks to).
	const spawned = SPAWNED_AGENT_PROMPT({ audience: input.turn.direct_origin_turn_id ? "user" : "parent" });
	const role = nimbling ? { ...NIMBLING_ROLE_PROMPT(), resultContract: spawned.resultContract } : spawned;
	const baseInstructions = nimbling && (input.baseInstructions === undefined || input.baseInstructions === NIMBLINGS_BASE_PROMPT)
		? NIMBLING_BASE_PROMPT
		: input.baseInstructions ?? NIMBLINGS_BASE_PROMPT;
	const project = SESSION_PROJECT_PROMPT({
		projectRoot: input.db.session.project_root,
		contextText: input.contextBaseline ? input.contextBaseline.project : input.sessionProjectContext,
		contextTitle: input.sessionProjectContextTitle,
		mode: "agent",
	});
	const projectRootSpans = (project.references ?? [])
		.filter((reference) => reference.kind === "workspace")
		.map((reference) => ({ rule_id: "captain_project_path" as const, start: reference.start, end: reference.end }));
	// Reasoning items of every model stay here; the final model selection and the provider adapter drop foreign ones.
	const ownHistory = nimbling ? [] : readAgentConversationHistory(input.db, input.turn, toolOutputByteLimit(limits));
	const readProgressSources = ownHistory.flatMap(item => {
		const source = contextToolResultSource(item);
		return source ? [source] : [];
	});
	const readProgress = renderToolReadProgressWarning(readProgressSources);
	const items: ModelInputItem[] = [
		{
			kind: "instruction",
			role_hint: "system",
			layer: "base_instructions",
			...BASE_INSTRUCTIONS_PROMPT(baseInstructions, "runtime"),
			priority: 1,
			provenance: { component: "llm-context", ref: "nimblings-base" },
		},
		{
			kind: "instruction",
			role_hint: "developer",
			layer: "actor_definition",
			title: role.title,
			text: role.text,
			priority: 2,
			provenance: { component: "llm-context", ref: input.turn.actor_id },
		},
		markModelInputItemForRecordingNormalization({
			kind: "context",
			role_hint: "user",
			layer: "session_project_context",
			title: project.title,
			text: project.text,
			priority: 3,
			provenance: { component: "storage", ref: input.db.session.session_id },
		}, { source: "runtime_project_context", text_spans: projectRootSpans }),
		...ownHistory,
		// Last message on purpose: it changes between calls and must not break the cached prefix.
		...readProgress,
		abilityLayer.item,
		...renderLoadedSkillFragments(loadedSkills),
	];
	const request: ModelRequest = {
		model: input.model,
		limits,
		input: items,
		...(input.teammateInference
			? { inference: input.teammateInference }
			: {}),
		tools: abilityLayer.tools.filter((spec) => listedToolIds.has(spec.id)),
		output_contract: { ...AGENT_OUTPUT_CONTRACT, result_contract_text: role.resultContract },
		provenance: {
			session_id: input.db.session.session_id,
			conversation_id: input.turn.conversation_id,
			turn_id: input.turn.turn_id,
			actor_id: input.turn.actor_id,
		},
	};
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});
	registerReadProgressScope(request,readProgressSources);
	return { visibleToolIds, listedToolIds, request: nimbling ? prepareAINodeModelRequest(input.db, input.turn.turn_id, request, undefined, "executed") : request };
}

function forgetAgentExecution(
	input: Pick<
		Parameters<typeof drainAgentTurn>[0],
		"teammateLane" | "admissionRegistry"
	>,
	turnId: string,
): void {
	input.teammateLane.forget(turnId);
	input.admissionRegistry?.forget(turnId);
	dropPausedRoundFailures(input, [turnId]);
}

function agentModelActorKind(
	turn: AgentTurnRow,
	teammate: TeammateDefinition | string | undefined,
): "ordinary_agent" | "teammate" | "nimbling_agent" {
	if (teammate || turn.actor_kind === "teammate") return "teammate";
	return turn.actor_kind === "nimbling" ? "nimbling_agent" : "ordinary_agent";
}



function readAgentDelegatedInput(
	db: StorageReader,
	turn: AgentTurnRow,
): string {
	const row = db.sqlite
		.prepare(`
			SELECT text_body, json_body FROM conversation_items
			WHERE conversation_id=? AND item_kind='user_input'
			  AND (? IS NULL OR item_id=?)
			ORDER BY item_ordinal LIMIT 1
		`)
		.get(turn.conversation_id, turn.direct_origin_turn_id ? turn.input_item_id : null,
			turn.direct_origin_turn_id ? turn.input_item_id : null) as
		| { text_body: string | null; json_body: string | null }
		| undefined;
	return row ? (storedItemText(row.text_body, row.json_body) ?? "") : "";
}

function modelToolSpec(spec: ToolSpec): ModelToolSpec {
	return {
		id: spec.tool_id,
		display_name: spec.display_name,
		description: spec.description,
		manual: spec.manual,
		spec_version: spec.spec_version,
		namespace: spec.namespace,
		phase: spec.phase,
		input_schema: spec.input_schema,
		kind: spec.kind,
		mutating: spec.mutating,
		provider_execution: spec.provider_execution,
		source: spec.source,
		annotations: spec.annotations,
	};
}

function modelToolCalls(response: ModelResponse): ModelToolCall[] {
	if (response.output_parts?.length) {
		return response.output_parts.flatMap((part) =>
			part.kind === "tool_call" ? [part.tool_call] : [],
		);
	}
	return [...(response.tool_calls ?? [])];
}

function latestModelCallId(db: StorageReader, turnId: string): string {
	const row = db.sqlite
		.prepare(`
			SELECT model_call_id FROM model_calls WHERE turn_id=?
			ORDER BY call_ordinal DESC LIMIT 1
		`)
		.get(turnId) as { model_call_id: string } | undefined;
	if (!row) throw new Error(`agent_model_call_missing: ${turnId}`);
	return row.model_call_id;
}

/** The child Turns this call must run and wait for: a background child runs on its own and nobody waits for it. */
function childTurnsFromExecutions(
	db: StorageReader,
	executions: readonly ToolInvocationExecution[],
): string[] {
	const ids = executions.map((execution) => execution.tool_invocation_id);
	if (ids.length === 0) return [];
	const placeholders = ids.map(() => "?").join(",");
	return (
		db.sqlite
			.prepare(`
				SELECT child_turn_id FROM agent_spawns
				WHERE agent_spawn_id IN (${placeholders}) AND ${agentSpawnForegroundSql("agent_spawns")}
				ORDER BY child_turn_id
			`)
			.all(...ids) as Array<{ child_turn_id: string }>
	).map((row) => row.child_turn_id);
}

/**
 * Whether a drained Agent Turn has moved on from the queue: it ended or now waits for something. A Turn that is still
 * `queued` or `running` made no progress (a busy Teammate lane, a refused recovery), so asking again would only loop.
 */
export function agentTurnLeftQueue(status: string): boolean {
	return status !== "queued" && status !== "running";
}

function readReadyAgentTurnIds(
	db: StorageReader,
	admissionRegistry: AgentAdmissionRegistry | undefined,
	recoverAdmission: AgentAdmissionRecovery | undefined,
): string[] {
	if (!admissionRegistry && !recoverAdmission) return [];
	return (
		db.sqlite
			.prepare(`
				SELECT turn_row.turn_id FROM turns turn_row
				JOIN actors actor ON actor.actor_id=turn_row.actor_id
				LEFT JOIN agent_spawns own_spawn ON own_spawn.child_turn_id=turn_row.turn_id
				LEFT JOIN turns origin ON origin.turn_id=turn_row.parent_turn_id
				  AND origin.actor_id=turn_row.actor_id AND origin.conversation_id=turn_row.conversation_id
				LEFT JOIN agent_spawns spawn ON spawn.child_turn_id=COALESCE(own_spawn.child_turn_id, origin.turn_id)
				WHERE turn_row.status IN ('queued','running')
				  AND (spawn.agent_spawn_id IS NOT NULL OR (${DIRECT_CHAT_TURN_SQL}))
				  AND NOT EXISTS (
				    SELECT 1 FROM model_calls active_call
				    JOIN operations active_operation
				      ON active_operation.operation_id=active_call.model_call_id
				    WHERE active_call.turn_id=turn_row.turn_id AND (
				      active_operation.operation_status IN ('starting','running')
				      OR active_operation.outcome='unknown'
				    )
				  )
				  -- One Conversation runs one Turn at a time, in the order the work was
				  -- accepted. A Turn that is working blocks every other one (a paused node
				  -- Turn has let go of the Teammate and does not block). A queued Turn
				  -- waits behind a queued Turn whose input was accepted before its own (a
				  -- task handed to the Teammate is a queued Turn from the moment it is
				  -- accepted; a message from the Teammate's queue becomes one when it is
				  -- applied). The head of that message queue, if it was accepted first, also
				  -- goes first (queueHeadAcceptedBefore, below).
				  AND NOT EXISTS (
				    SELECT 1 FROM turns earlier
				    WHERE earlier.conversation_id=turn_row.conversation_id
				      AND earlier.turn_id<>turn_row.turn_id
				      AND earlier.status IN ('queued','running','pausing','waiting_input','waiting_agent','waiting_tool')
				      AND (earlier.status<>'queued'
				        OR COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=earlier.input_item_id), 0)
				           < COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=turn_row.input_item_id), 0)
				        OR (COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=earlier.input_item_id), 0)
				           = COALESCE((SELECT item_ordinal FROM conversation_items WHERE item_id=turn_row.input_item_id), 0)
				           AND earlier.turn_ordinal<turn_row.turn_ordinal))
				  )
				ORDER BY turn_row.ready_event_seq, turn_row.turn_id
			`)
			.all() as Array<{ turn_id: string }>
	)
		.map((row) => row.turn_id)
		.filter((turnId) => !queueHeadAcceptedBefore(db, turnId))
		.filter(
			(turnId) =>
				admissionRegistry?.read(turnId) !== undefined ||
				recoverAdmission !== undefined,
		);
}

/**
 * A queued Turn (a task handed to a Teammate) waits for the head of the Teammate's message queue when that message was
 * accepted before the Turn's own input: a notice or a user message and a task are one line in acceptance order. Only the
 * eligible head counts, as the queue order itself can differ from acceptance order (Move). An Interrupt-held notice cannot
 * block an already queued task. An ordinary Queue Hold still holds the original line.
 */
function queueHeadAcceptedBefore(db: StorageReader, turnId: string): boolean {
	const turn = db.sqlite.prepare(`SELECT turn_row.conversation_id, turn_row.input_item_id, turn_row.status,
		EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=turn_row.turn_id) AS is_task
		FROM turns turn_row WHERE turn_row.turn_id=?`).get(turnId) as
		{ conversation_id: string; input_item_id: string; status: string; is_task: number } | undefined;
	// Only a task handed to the Teammate waits for the queue: a Turn made from a queued message already took its place in it.
	if (turn?.status !== "queued" || !turn.is_task) return false;
	const queue = readCommandQueueStateSync(db, `conversation:${turn.conversation_id}`);
	const head = queue.held ? queue.head_command_id : readAutomaticConversationInputCommandIdSync(db, queue.queue_scope);
	if (!head) return false;
	return Boolean(db.sqlite.prepare(`SELECT 1 FROM commands command
		JOIN conversation_items head_item ON head_item.item_id=command.input_item_id
		JOIN conversation_items own_item ON own_item.item_id=?
		WHERE command.command_id=? AND command.command_type IN ('ainode.send_message','steer.retarget_as_queue')
		  AND head_item.item_ordinal < own_item.item_ordinal`).get(turn.input_item_id, head));
}

function readUnsettledChildTurnIds(
	db: StorageReader,
	parentTurnId: string,
	admissionRegistry: AgentAdmissionRegistry | undefined,
	recoverAdmission: AgentAdmissionRecovery | undefined,
): string[] {
	if (!admissionRegistry && !recoverAdmission) return [];
	return (
		db.sqlite
			.prepare(`
				SELECT child.turn_id FROM model_calls call
				JOIN tool_invocations tool ON tool.source_model_call_id=call.model_call_id
				JOIN agent_spawns spawn ON spawn.agent_spawn_id=tool.tool_invocation_id
				JOIN turns child ON child.turn_id=spawn.child_turn_id
				WHERE call.turn_id=? AND ${agentSpawnForegroundSql("spawn")}
				  AND child.status NOT IN ('completed','failed','cancelled','interrupted')
				  AND NOT EXISTS (
				    SELECT 1 FROM model_calls active_call
				    JOIN operations active_operation
				      ON active_operation.operation_id=active_call.model_call_id
				    WHERE active_call.turn_id=child.turn_id AND (
				      active_operation.operation_status IN ('starting','running')
				      OR active_operation.outcome='unknown'
				    )
				  )
				ORDER BY child.ready_event_seq, child.turn_id
			`)
			.all(parentTurnId) as Array<{ turn_id: string }>
	)
		.map((row) => row.turn_id)
		.filter(
			(turnId) =>
				admissionRegistry?.read(turnId) !== undefined ||
				recoverAdmission !== undefined,
		);
}

function isAgentTerminal(
	status: string,
): status is "completed" | "failed" | "cancelled" | "interrupted" {
	return ["completed", "failed", "cancelled", "interrupted"].includes(status);
}

function fenceActiveAgentTurnForShutdown(
	db: SessionDbHandle,
	turnId: string,
	now: () => string,
): void {
	const turn = readAgentTurn(db, turnId);
	if (!turn || isAgentTerminal(turn.status)) return;
	if (!endsLikeDirectTurn(turn)) {
		cancelAgentChildRound(db, {
			agent_spawn_id: requireSpawnId(turn), child_turn_id: turn.turn_id,
			terminal_at: now(), host_closing: true,
			reason: "Normalized Agent runtime shutdown fenced the active ModelCall.",
		});
		return;
	}
	cancelAgentRound(db, turn, now(), "Normalized Agent runtime shutdown fenced the active ModelCall.");
}

/** A background spawn's call already ended: its child round ends like a direct Turn, and a notice carries the outcome. */
function endsLikeDirectTurn(turn: AgentTurnRow): boolean {
	return Boolean(turn.direct_origin_turn_id) || turn.mode === "background";
}

function isTeammateTurn(db: StorageReader, turnId: string): boolean {
	return Boolean(db.sqlite.prepare("SELECT 1 FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE turn_row.turn_id=? AND actor.actor_kind='teammate'").get(turnId));
}

function isBackgroundSpawnChild(db: StorageReader, turnId: string): boolean {
	return Boolean(db.sqlite.prepare(`SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=? AND ${agentSpawnBackgroundSql("spawn")}`).get(turnId));
}

function completeAgentRound(db: SessionDbHandle, turn: AgentTurnRow, text: string, at: string, steerBudgetExhausted?: true): void {
	const budgetCompletion = steerBudgetExhausted ? { steer_budget_exhausted: true as const } : {};
	if (endsLikeDirectTurn(turn)) {
		const modelCallId = readLatestDurableModelResponse(db, turn.turn_id)?.modelCallId;
		if (!modelCallId) throw new Error(`agent_direct_response_not_recorded: ${turn.turn_id}`);
		completeTurnWithAssistantOutput(db, { ...budgetCompletion, turn_id: turn.turn_id, status: "completed", assistant: { conversation_id: turn.conversation_id, text, model_call_id: modelCallId }, terminal_at: at });
		return;
	}
	completeAgentChildRound(db, { ...budgetCompletion, agent_spawn_id: requireSpawnId(turn), child_turn_id: turn.turn_id,
		result: { kind: "agent.result", text, child_actor_id: turn.actor_id, child_turn_id: turn.turn_id }, terminal_at: at });
}

function failAgentRound(db: SessionDbHandle, turn: AgentTurnRow, error: JsonValue, at: string): void {
	if (endsLikeDirectTurn(turn)) {
		const details = error && typeof error === "object" && !Array.isArray(error) ? error : {};
		terminalizeTurn(db, { turn_id: turn.turn_id, status: "failed", terminal_at: at,
			diagnostics: { code: typeof details.code === "string" ? details.code : "agent_failed",
				message: typeof details.message === "string" ? details.message : "Agent turn failed." } });
		return;
	}
	failAgentChildRound(db, { agent_spawn_id: requireSpawnId(turn), child_turn_id: turn.turn_id, error, terminal_at: at });
}

function cancelAgentRound(db: SessionDbHandle, turn: AgentTurnRow, at: string, reason: string): void {
	if (turn.direct_origin_turn_id) {
		terminalizeTurn(db, { turn_id: turn.turn_id, status: "cancelled", terminal_at: at });
		return;
	}
	if (turn.mode === "background") {
		cancelAgentSpawnNotifyChild(db, { agent_spawn_id: requireSpawnId(turn), terminal_at: at, stopped_by: { kind: "system" } });
		return;
	}
	cancelAgentChildRound(db, { agent_spawn_id: requireSpawnId(turn), child_turn_id: turn.turn_id, terminal_at: at, reason });
}

function runtimeFailure(error: unknown): {
	code: string;
	message: string;
	retryable: false;
} {
	return {
		code: "agent_runtime_exception",
		message: error instanceof Error ? error.message : String(error),
		retryable: false,
	};
}

function dependencyStatus(
	status: string,
): "queued" | "waiting_input" | "waiting_agent" | "waiting_tool" {
	if (
		status === "waiting_input" ||
		status === "waiting_agent" ||
		status === "waiting_tool"
	) {
		return status;
	}
	return "queued";
}
