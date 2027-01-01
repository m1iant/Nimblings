import {
	executeCaptainGraphTool, graphPreviewCoordinateFromToolExecution, graphPreviewCoordinateFromResult,
	captainGraphToolFailureIsRepairable, captainGraphToolFailureMessage, captainGraphToolFailureStructured,
} from "./captainGraphToolExecution";
import { runModelTurn, wait, type TurnPhaseResult, type TurnPhaseGenerator, type TurnToolsResult, type ModelTurnLoopOwner } from "../../turnLoop";
import {
	readTurnHostResumeReportSync, type StorageReader,
	countTurnModelCalls as captainModelCallCount,
	countTurnToolInvocations as captainToolInvocationCount,
	nextUnusedModelCallId as nextCaptainModelCallId,
	readToolResultInputVisibility,
} from "../../storage";
import { withoutClosingPeriod } from "../../core";
import { isToolWorkProtectionError, remainingWorkCountBudget, resolveWorkCountLimit, workCountLimitReached } from "../../core";
import { CAPTAIN_GRAPH_REPAIR_INCOMPLETE_NOTICE } from "../../prompts";
import { TurnSteerContinuationRequiredError, TurnSteerSelectionStaleError } from "../../core";
import { attachStopSummaryForTurn, ledgerCalibrationFor, readPendingTurnSteersSync } from "../../storage";
import { appendRuntimeNoticeEndCorrectionsForTurn, readRuntimeNoticeCorrectionItemIdsSync } from "../../storage";
import {
DEFAULT_PROJECT_RUNTIME_LIMITS
} from "../../config";
import {
commitContextCheckpoint,
compactionWorthwhile,
contextItemIds,
interpretCaptainResponse,
type CaptainContextCompactionResult,
type CaptainGraphAction,
type CaptainHistoryItem,
CaptainModelCallError,
type CaptainTurnService
} from "../../turnLoop";
import { type JsonObject, type JsonValue, materializeUserVisibleRuntimeText } from "../../core";
import type { ModelInputContentPart } from "../../core";
import { readTurnTeammateCatalog, baselineContextVersions, deliverTurnNotices, deliverRuntimeNoticesForTurn, readToolResultFollowups, rebaseTurnContext, receivedContextChanges, settleTurnContext } from "../../execution";
import { turnScratchScopeKey } from "../../tools";
import { ExecutionIntentionalYieldError, isExecutionIntentionalYieldError, SESSION_RUNTIME_CLOSING_MESSAGE } from "../../execution";
import { isDurableModelCallIntentionalYieldError, modelFinalText, ModelEmptyResponseError } from "../../model";
import { createSessionImageResolver } from "../../storage";
import { attachmentLabelTokens, ModelContextBudgetError, type ModelContextBudgetDetail, contextToolResultSource, estimateContextItemTokens, estimateModelRequestFixedParts, estimateModelRequestInputTokens, estimateModelRequestProjectContextTokens, markToolResultBatch, markRequiredContextItem, type ModelInputItem, type ToolResultFollowupSnapshot } from "../../modelContext";
import { modelCompactionThreshold, modelInputTokenBudget, resolveModelLimits } from "../../core";
import { readConversationModelOverride } from "../../config";
import { projectedContextTokens, readConversationContextLedger, readLatestContextCheckpoint, readLatestResponseIds, readTurnContextLedger } from "../../storage";
import { buildCaptainModelRequest } from "../../turnLoop";
import { readTurnInterruptOpening } from "../../execution";
import {
readLatestDurableModelResponse,
type SessionDbHandle,
startTurn
} from "../../storage";
import { readAcceptedInputContentSync } from "../../storage";
import type { ToolInvocationExecution } from "../../tools";
import { SCHEDULE_REMINDER_TOOL_ID } from "../../tools";
import type {
AppServerContext,
GraphPreviewRequestedBy,
CaptainUserMessageServiceInput,
CaptainUserMessageServiceResult
} from "../bootstrap/contextTypes";
import {
publishConversationTargetUpdated
} from "../live";
import { CaptainQueueSelectionDeferredError } from "./captainCommandWaiters";
import {
type CaptainExecutionControlHandle,
type CaptainExecutionControlRegistry,
CaptainExecutionStoppedError
} from "./captainExecutionControl";
import { graphPreviewCaptainConversationId } from "./captainGraphReadModel";
import { captainGraphInputFailure } from "./captainGraphReads";
import { deliverCaptainFlowRunTerminalNoticesForTurn } from "./captainFlowTerminalNotices";
import { graphSourceMutationTarget as captainGraphMutationTarget } from "./captainGraphSource";
import { isGraphSourceArgs } from "../../graph";

import {
cutCaptainContinuationHistory,
readCaptainCausalHistory,
	captainContextChangeItem,
	type CaptainCausalHistoryItem,
settleCaptainPromptCommand,
} from "./captainQueueAuthority";
import { waitForCaptainToolBatchSettlement } from "./captainToolBatchSettlement";
import { readCaptainCompactionModelCallIds,readCaptainTurnProducedHistory } from "./captainToolHistory";
import { untoldGraphWebEdits } from "./captainGraphWebEdits";
import { buildCaptainToolRequestSet } from "./captainToolSet";
import { invokeCaptainModelToolCall, invokeCaptainModelToolCalls } from "./captainToolBatch";
import {
type ActiveCaptainTurn,
settleCaptainTurnPaused
} from "./captainTurnControlService";

import type { CaptainInteractionServiceInput,CaptainRuntimeLimits } from "./captainInteractions";

/** After a Graph is saved, Captain may still update it this many times in the same Turn before it runs it or replies. */
const CAPTAIN_GRAPH_UPDATES_AFTER_SAVE = 3;

const DEFAULT_CAPTAIN_RUNTIME_LIMITS: CaptainRuntimeLimits = {
	maxModelCallsPerTurn: DEFAULT_PROJECT_RUNTIME_LIMITS.maxCaptainModelCallsPerTurn,
	maxToolInvocationsPerTurn:
		DEFAULT_PROJECT_RUNTIME_LIMITS.maxCaptainToolInvocationsPerTurn,
};

/** The history does not fit even right after a compaction (or none could be made): the Turn stops here. */
class CaptainContextCompactionInsufficientError extends Error {
	readonly code = "CAPTAIN_CONTEXT_COMPACTION_INSUFFICIENT";

	constructor(readonly detail: ModelContextBudgetDetail, reason?: string) {
		super(`The conversation does not fit the model's input budget (about ${detail.estimated_input_tokens} of ${detail.budget_tokens} tokens) and compacting its history did not make it fit${reason ? `: ${withoutClosingPeriod(reason)}` : ""}. History is never dropped silently; shorten the message or the results it asks for, or use a model with a larger context.`);
		this.name = "CaptainContextCompactionInsufficientError";
	}
}

class CaptainRuntimeLimitError extends Error {
	readonly code = "CAPTAIN_AGENT_RUNTIME_LIMIT_EXCEEDED";

	constructor(message: string, readonly details: JsonObject) {
		super(message);
		this.name = "CaptainAgentRuntimeLimitError";
	}
}

function resolveCaptainRuntimeLimits(
	limits: Partial<CaptainRuntimeLimits> | undefined,
): CaptainRuntimeLimits {
	return {
		maxModelCallsPerTurn: resolveWorkCountLimit(
			limits?.maxModelCallsPerTurn,
			DEFAULT_CAPTAIN_RUNTIME_LIMITS.maxModelCallsPerTurn,
		),
		maxToolInvocationsPerTurn: resolveWorkCountLimit(
			limits?.maxToolInvocationsPerTurn,
			DEFAULT_CAPTAIN_RUNTIME_LIMITS.maxToolInvocationsPerTurn,
		),
	};
}

function positiveIntegerOrDefault(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: fallback;
}

export function estimateCaptainHistoryTokens(
	history: readonly { text: string; content?: readonly ModelInputContentPart[] }[],
	imageMissing?: import("../../core").InputImageResolver["imageMissing"],
): number {
	return history.reduce((total, item) => {
		let asciiScalars = 0;
		let nonAsciiScalars = 0;
		for (const scalar of item.text) {
			if ((scalar.codePointAt(0) ?? 0) <= 0x7f) asciiScalars += 1;
			else nonAsciiScalars += 1;
		}
		// Conservative context budget, not a provider billing estimate.
		const imageBudget = item.content?.reduce((sum, part) => sum +
			(part.type === "text" ? 0 : attachmentLabelTokens(part)) +
			(part.type === "image" && !imageMissing?.(part) ? Math.max(1024, Math.ceil(part.width * part.height / 512)) : 0), 0) ?? 0;
		return total + Math.ceil(asciiScalars / 4) + nonAsciiScalars + imageBudget + 8;
	}, 0);
}

function estimateToolFollowupTokens(followups: readonly ToolResultFollowupSnapshot[]): number {
	return followups.reduce((total, followup) => {
		const body = followup.modelText ?? (followup.structured !== undefined ? JSON.stringify(followup.structured) : followup.summary ?? "");
		return total + 24 + Math.ceil(Buffer.byteLength(body, "utf8") / 4) + Math.ceil(Buffer.byteLength(JSON.stringify(followup.toolArguments ?? {}), "utf8") / 4);
	}, 0);
}

function captainRuntimeLimitError(input: {
	limitName:
		| "max_captain_model_calls_per_turn"
		| "max_captain_tool_invocations_per_turn";
	limit: number;
	modelCallCount: number;
	toolInvocationCount: number;
	requestedToolCount?: number;
	lastStopReason?: string;
	lastToolIds: readonly string[];
	lastGraphAction?: CaptainGraphAction;
}): CaptainRuntimeLimitError {
	const displayedToolIds = input.lastToolIds.slice(0, 4);
	const remainingToolIds = input.lastToolIds.length - displayedToolIds.length;
	const lastTools =
		displayedToolIds.length === 0
			? "none"
			: `${displayedToolIds.join(",")}${remainingToolIds > 0 ? `,+${remainingToolIds} more` : ""}`;
	const requested =
		input.requestedToolCount === undefined
			? ""
			: `; current_requested_tools=${input.requestedToolCount}`;
	return new CaptainRuntimeLimitError(
		`Captain Agent reached runtime_limits.${input.limitName}=${input.limit} after ` +
			`${input.modelCallCount} ModelCalls and ${input.toolInvocationCount} ToolInvocations${requested}; ` +
			`last_stop_reason=${input.lastStopReason ?? "unknown"}; last_tools=${lastTools}; ` +
			`last_graph_action=${input.lastGraphAction ?? "none"}.`,
		{
			limit_name: input.limitName,
			limit: input.limit,
			model_call_count: input.modelCallCount,
			tool_invocation_count: input.toolInvocationCount,
			...(input.requestedToolCount === undefined ? {} : { requested_tool_count: input.requestedToolCount }),
			last_stop_reason: input.lastStopReason ?? "unknown",
			last_tool_ids: [...input.lastToolIds],
			last_graph_action: input.lastGraphAction ?? "none",
		},
	);
}

export function captainInteractionAuthorityConfig(
	input: CaptainInteractionServiceInput,
) {
	return {
		db: input.context.db,
		sessionId: input.context.sessionId,
		projectRoot:
			input.context.projectRoot ?? input.context.db.session.project_root,
		ids: input.ids,
		now: input.now,
	};
}

export function requiredIdentity(value: string | undefined, label: string): string {
	if (value) return value;
	throw new Error(`${label} identity is missing.`);
}

export async function processCaptainMessage(input: {
	input: CaptainInteractionServiceInput;
	messageInput: CaptainUserMessageServiceInput;
	persisted: CaptainUserMessageServiceResult;
	executionControl: CaptainExecutionControlRegistry;
	activeCaptainTurns: Map<string, ActiveCaptainTurn>;
	start?: () => Promise<boolean>;
}): Promise<CaptainUserMessageServiceResult> {
	const turnId = requiredIdentity(input.persisted.turnId, "Captain Turn");
	if (input.start && !await input.start()) throw new CaptainQueueSelectionDeferredError();
	input.activeCaptainTurns.set(turnId, {
		messageInput: input.messageInput,
		persisted: input.persisted,
	});
	const control = input.executionControl.register({
		turnId,
		onPaused: async () => {
			const turn = input.input.context.db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id=?")
				.get(turnId) as { status: string } | undefined;
			// A Pause command can already settle a Tool-free boundary durably.
			if (turn?.status !== "paused") {
				settleCaptainTurnPaused(input.input.context, turnId);
			}
			publishCaptainInteractionUpdated(
				input.input.context,
				input.persisted,
				"completed",
			);
		},
	});
	publishCaptainInteractionUpdated(
		input.input.context,
		input.persisted,
		"runtime_ready",
	);
	try {
		while (true) {
			try { return await runCaptainMessage({ ...input, control }); }
			catch (error) {
				if (error instanceof TurnSteerContinuationRequiredError || error instanceof TurnSteerSelectionStaleError) {
					control.throwIfStopped();
					continue;
				}
				throw error;
			}
		}
	} catch (error) {
		if (isExecutionIntentionalYieldError(error)) throw error;
		if (control.closing && isDurableModelCallIntentionalYieldError(error)) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
		if (error instanceof CaptainExecutionStoppedError) {
			publishCaptainInteractionUpdated(
				input.input.context,
				input.persisted,
				"completed",
			);
			return input.persisted;
		}
		const turn = input.input.context.db.sqlite
			.prepare("SELECT status FROM turns WHERE turn_id=?")
			.get(input.persisted.turnId) as { status: string } | undefined;
		if (!turn) throw error;
		if (
			["completed", "failed", "cancelled", "interrupted"].includes(turn.status)
		) {
			throw error;
		}
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "CAPTAIN_TOOL_TERMINAL_PERSISTENCE_FAILED"
		) {
			throw error;
		}
		try {
			settleCaptainPromptCommand({
				config: captainInteractionAuthorityConfig(input.input),
				messageInput: input.messageInput,
				persisted: input.persisted,
				status: "failed",
				diagnostics: {
					code:
						error instanceof ModelEmptyResponseError || error instanceof CaptainRuntimeLimitError || error instanceof ModelContextBudgetError || error instanceof CaptainContextCompactionInsufficientError || isToolWorkProtectionError(error)
							? error.code
							: error instanceof CaptainModelCallError && error.modelError?.code === "provider_context_length"
								? "CAPTAIN_CONTEXT_LIMIT_EXCEEDED"
							: "captain_user_message_failed",
					// The model's own error (a provider failure, or a request refused before any call such as
					// an image the model cannot read) is the reason the Turn records and the person sees.
					message: materializeUserVisibleRuntimeText(error instanceof Error ? error.message : String(error)).text,
					...(error instanceof CaptainRuntimeLimitError ? { details: error.details }
						: error instanceof ModelContextBudgetError || error instanceof CaptainContextCompactionInsufficientError || isToolWorkProtectionError(error) ? { details: { ...error.detail } }
						: error instanceof CaptainModelCallError && error.modelError?.code === "provider_context_length" && error.contextInputTokens !== undefined
							? { details: { context_input_tokens: error.contextInputTokens } }
						: error instanceof CaptainModelCallError && error.modelError?.code
							? { details: { model_error_code: error.modelError.code } } : {}),
				},
			});
		} catch (settlementError) {
			if (settlementError instanceof Error && settlementError.message.startsWith("turn_closure_unsettled:")) throw error;
			throw settlementError;
		}
		publishCaptainInteractionUpdated(
			input.input.context,
			input.persisted,
			"completed",
		);
		throw error;
	} finally {
		input.executionControl.release(turnId);
		input.activeCaptainTurns.delete(turnId);
	}
}

type CaptainTurnInput = {
	input: CaptainInteractionServiceInput;
	messageInput: CaptainUserMessageServiceInput;
	persisted: CaptainUserMessageServiceResult;
	executionControl: CaptainExecutionControlRegistry;
	activeCaptainTurns: Map<string, ActiveCaptainTurn>;
	control: CaptainExecutionControlHandle;
	start?: () => Promise<boolean>;
};
type CaptainTurnResponse = Awaited<ReturnType<CaptainTurnService["runTurn"]>>;
type CaptainToolSet = ReturnType<typeof buildCaptainToolRequestSet>;
type CaptainWorkInput = Parameters<CaptainTurnService["runTurn"]>[0] & { continuationHistory: CaptainHistoryItem[] };
/** Fresh per iteration; callbacks below capture the values from their own round. */
class CaptainTurnRound {
	replayedDurable = false;
	toolSet!: CaptainToolSet;
	currentToolCalls!: NonNullable<CaptainTurnResponse["toolCalls"]>;
	toolCallRejection: CaptainTurnResponse["toolCallRejection"];
	countedUpdateAfterSave!: boolean;
}

const TERMINAL_CAPTAIN_TURN_STATUSES: ReadonlySet<string> = new Set([
	"completed",
	"failed",
	"cancelled",
	"interrupted",
]);

function runCaptainMessage(input: CaptainTurnInput): Promise<CaptainUserMessageServiceResult> {
	const owner = new CaptainTurnOwner(input);
	return runModelTurn(owner).finally(() => {
		const scratchManager = input.input.context.scratchManager;
		const turnId = input.persisted.turnId;
		if (!scratchManager || !turnId) return;
		try {
			const row = input.input.context.db.sqlite
				.prepare("SELECT status FROM turns WHERE turn_id=?")
				.get(turnId) as { status: string } | undefined;
			if (row && TERMINAL_CAPTAIN_TURN_STATUSES.has(row.status)) {
				scratchManager.endScope(turnScratchScopeKey(turnId));
			}
		} catch {
			// Best effort: DB may be closing; Session close runs disposeAll().
		}
	});
}

class CaptainTurnOwner implements ModelTurnLoopOwner<CaptainUserMessageServiceResult, CaptainTurnResponse> {
	private captainAgentService!: CaptainTurnService;
	private conversationId!: string;
	private captainTurnId!: string;
	private requestInput!: Pick<CaptainWorkInput, "sessionId" | "projectRoot" | "messageText" | "messageItemId" | "messageContent" | "requestedBy" | "interruptOpening"> & { history: CaptainCausalHistoryItem[]; contextChanges: CaptainCausalHistoryItem[] };
	private toolService!: NonNullable<AppServerContext["toolInvocationService"]>;
	private effectivePolicy!: NonNullable<AppServerContext["captainEffectivePolicy"]>;
	private skillCandidates!: Parameters<typeof buildCaptainToolRequestSet>[0]["skillCandidates"];
	private baseModelCallId!: string;
	private toolResultFollowups!: ToolResultFollowupSnapshot[];
	private durableResponse!: ReturnType<typeof readLatestDurableModelResponse>;
	private result!: CaptainTurnResponse | undefined;
	private graphPreviewCoordinate!: { graphId: string; graphPreviewId: string } | undefined;
	private completedGraphAction!: CaptainGraphAction | undefined;
	private flowRunAllowsContinuation!: boolean;
	private pendingGraphRepair!: "create" | "update" | undefined;
	private pendingGraphRepairTarget!: string | undefined;
	private updatesAfterSave!: number;
	private savedGraphAwaitsRunOrReply!: () => boolean;
	private graphRepairAttempts!: number;
	private toolFollowupCount!: number;
	private modelCallCount!: number;
	private toolInvocationCount!: number;
	private nextModelCallId!: string;
	private lastStopReason!: string | undefined;
	private lastToolIds!: readonly string[];
	private lastGraphAction!: CaptainGraphAction | undefined;
	private runtimeLimits!: ReturnType<typeof resolveCaptainRuntimeLimits>;
	private refreshCaptainBudget!: () => void;
	private fileSystem!: { defaultCwd: string };
	private currentTeammateCatalog?: string;
	private currentProjectContext!: Awaited<ReturnType<NonNullable<CaptainTurnService["resolveProjectContext"]>>>;
	private projectContextTokens!: () => number;
	private projectContextTokensByCall!: Map<string, number>;
	private currentContinuationHistory!: (pending: ReturnType<typeof readPendingTurnSteersSync>) => CaptainHistoryItem[];
	private workInput!: (toolSet: CaptainToolSet, pending: ReturnType<typeof readPendingTurnSteersSync>, modelCallId: string) => CaptainWorkInput;
	private compactedBeforeThisCall!: boolean;
	private compactContext!: (toolSet: CaptainToolSet, afterContextFailure: boolean) => Promise<Exclude<CaptainContextCompactionResult, { kind: "compacted" }> | { kind: "compacted" }>;
	private compactionDue!: () => boolean;
	private round!: CaptainTurnRound;

	constructor(private readonly input: CaptainTurnInput) {}

	*initialize(): TurnPhaseGenerator<TurnPhaseResult<CaptainUserMessageServiceResult>> {
		const input = this.input;
		const captainService = input.input.captainAgentService;
		if (!captainService)
			throw new Error("Captain Agent service is not configured.");
		this.captainAgentService = captainService;
		(yield* wait(new Promise<void>((resolve) => setTimeout(resolve, 0))));
		this.conversationId = graphPreviewCaptainConversationId(
			input.messageInput,
			input.persisted,
		);
		const captainTurnId = input.persisted.turnId;
		if (!captainTurnId) throw new Error("Captain Turn identity is missing.");
		this.captainTurnId = captainTurnId;
		const sourceInput = readCaptainAcceptedInputItem(
			input.input.context.db,
			this.captainTurnId,
			requiredIdentity(input.persisted.userMessageId, "Captain source Item"),
			this.conversationId,
		);
		const lineageTurnIds = captainRetryLineageTurnIds(input.input.context.db, this.captainTurnId);
		const hostOpening = hostResumeItems(input.input.context.db, this.captainTurnId);
		const readProducedLineage = (turnIds: readonly string[]) => turnIds.flatMap((turnId) => {
			const turn = input.input.context.db.sqlite.prepare("SELECT ready_event_seq FROM turns WHERE turn_id=?")
				.get(turnId) as { ready_event_seq: number } | undefined;
			return turn ? readCaptainTurnProducedHistory(input.input.context.db, turnId, turn.ready_event_seq) : [];
		});
		// A host Resume keeps the recorded outcomes before the report and repeats its original input once after it.
		// Other retries retain their existing continuation ordering. Both paths honor any published checkpoint.
		const readRequestHistory = () => [
			...readCaptainCausalHistory(input.input.context.db, this.conversationId, this.captainTurnId, new Set(lineageTurnIds)),
			...(hostOpening.length ? cutCaptainContinuationHistory(input.input.context.db, this.conversationId, this.captainTurnId,
				readProducedLineage(lineageTurnIds.filter((turnId) => turnId !== this.captainTurnId))) : []),
		];
		this.requestInput = {
			sessionId: input.messageInput.sessionId,
			projectRoot: input.messageInput.projectRoot,
			messageText: sourceInput.text,
			messageItemId: sourceInput.itemId,
			...(sourceInput.content ? { messageContent: sourceInput.content } : {}),
			history: readRequestHistory(),
			requestedBy: captainPreviewRequestedBy(input.messageInput, input.persisted),
			contextChanges: [] as CaptainCausalHistoryItem[],
			interruptOpening: [...readTurnInterruptOpening(input.input.context.db, this.captainTurnId), ...hostOpening],
		};
		const toolService = input.input.context.toolInvocationService;
		const effectivePolicy = input.input.context.captainEffectivePolicy;
		if (!toolService || !effectivePolicy) {
			throw new Error("Captain registered tool runtime is not configured.");
		}
		this.toolService = toolService;
		this.effectivePolicy = effectivePolicy;
		this.skillCandidates = input.input.context.readCurrentSkillCatalogSnapshot?.().active_skills
			.map((skill) => ({ name: skill.name, summary: skill.description }));
		this.baseModelCallId = captainModelCallBaseId(input.messageInput);
		const durableToolResults = lineageTurnIds.flatMap(turnId =>
			readToolResultFollowups(input.input.context.db, turnId));
		this.toolResultFollowups = durableToolResults.map(row => row.snapshot);
		this.durableResponse = readLatestDurableModelResponse(
			input.input.context.db,
			this.captainTurnId,
			{ includeContextCompaction: true },
		);
		// A compaction call is never replayed as work: a stored checkpoint is already in the history, and one that
		// ended before its checkpoint was stored is simply made again when still needed.
		if (this.durableResponse && readCaptainCompactionModelCallIds(input.input.context.db, this.captainTurnId).has(this.durableResponse.modelCallId)) this.durableResponse = undefined;
		if (
			this.durableResponse &&
			this.durableResponse.toolCalls.length > 0 &&
			this.durableResponse.pendingToolCalls.length === 0
		) {
			this.durableResponse = undefined;
		}
		if (this.durableResponse?.toolCalls.length === 0 && readPendingTurnSteersSync(input.input.context.db, this.captainTurnId).length &&
			!this.canSettleReplyAtModelLimit(this.durableResponse.response)) this.durableResponse = undefined;
		this.result = undefined;
		this.graphPreviewCoordinate = undefined;
		this.completedGraphAction = undefined;
		this.flowRunAllowsContinuation = false;
		this.pendingGraphRepair = undefined;
		this.pendingGraphRepairTarget = undefined;
		/** graph.update calls made after this Turn saved a Graph and before it ran one. */
		this.updatesAfterSave = 0;
		for (const { snapshot: followup, errorCode } of durableToolResults) {
			// These calls never entered a Graph handler. Their durable errors are
			// feedback for the model, not Graph mutations or completed Run attempts.
			if (errorCode === "captain_graph_mixed_batch_invalid" ||
				errorCode === "agent_spawn_mixed_batch_invalid" ||
				errorCode === "captain_graph_run_or_reply_required" ||
				errorCode === "captain_graph_not_found" ||
				errorCode === "captain_graph_candidate_invalid") continue;
			// A graph.update that repairs a rejected create counts as that create.
			const mutation = captainGraphMutationTarget(input.input.context.db, followup.toolId, followup.toolArguments);
			const action = mutation?.action ?? followup.toolId.replace("tool:graph.", "");
			if (action === "update" && this.completedGraphAction && !this.flowRunAllowsContinuation && !this.pendingGraphRepair) this.updatesAfterSave += 1;
			if (action === "create" || action === "update") {
				if (!followup.ok && !this.pendingGraphRepair) {
					this.pendingGraphRepair = action;
					this.pendingGraphRepairTarget = mutation?.graphId;
				} else if (followup.ok && action === this.pendingGraphRepair &&
					(!this.pendingGraphRepairTarget || this.pendingGraphRepairTarget === mutation?.graphId)) {
					this.pendingGraphRepair = undefined;
					this.pendingGraphRepairTarget = undefined;
				}
			}
			if (action === "run") this.flowRunAllowsContinuation = true;
			if (followup.ok && (action === "create" || action === "update" || action === "restore")) {
				this.completedGraphAction = action;
				this.flowRunAllowsContinuation = false;
				this.graphPreviewCoordinate = graphPreviewCoordinateFromResult(followup.structured, followup.toolId);
			}
		}
		/** A Graph saved in this Turn waits for graph.run or a reply; until then only lone graph.update calls (within the limit) proceed. */
		const savedGraphAwaitsRunOrReply = () => this.completedGraphAction !== undefined && !this.flowRunAllowsContinuation && !this.pendingGraphRepair;
		this.savedGraphAwaitsRunOrReply = savedGraphAwaitsRunOrReply;
		this.graphRepairAttempts = 0;
		this.toolFollowupCount = this.toolResultFollowups.length;
		this.modelCallCount = captainModelCallCount(
			input.input.context.db,
			this.captainTurnId,
		);
		this.toolInvocationCount = captainToolInvocationCount(
			input.input.context.db,
			this.captainTurnId,
		);
		this.nextModelCallId = nextCaptainModelCallId(
			input.input.context.db,
			this.toolFollowupCount > 0
				? `${this.baseModelCallId}_tool_followup_${this.toolFollowupCount}`
				: this.baseModelCallId,
			this.modelCallCount,
		);
		this.lastStopReason = undefined;
		this.lastToolIds = [];
		this.lastGraphAction = undefined;
		this.runtimeLimits = resolveCaptainRuntimeLimits(
			input.input.runtimeLimits,
		);
		// Budget against the model the conversation will actually call: a conversation-level override wins over
		// the service default and may change between calls of one Turn, so it is re-read before every call.
		const readEffectiveCaptainModel = () => {
			const override = readConversationModelOverride(input.input.context.db.session.db_path, this.conversationId);
			const nextProviderId = override.provider_id ?? this.captainAgentService.model.provider_id;
			const nextModelId = override.model_id ?? this.captainAgentService.model.model_id;
			return nextProviderId !== this.captainAgentService.model.provider_id ||
				nextModelId !== this.captainAgentService.model.model_id
				? { ...this.captainAgentService.model, provider_id: nextProviderId, model_id: nextModelId }
				: this.captainAgentService.model;
		};
		let effectiveCaptainModel = readEffectiveCaptainModel();
		const limitsFor = (model: typeof effectiveCaptainModel) => model === this.captainAgentService.model
			? this.captainAgentService.limits ?? resolveModelLimits(this.captainAgentService.model)
			: resolveModelLimits(model);
		let modelLimits = limitsFor(effectiveCaptainModel);
		// Compaction runs at a fraction of the model window; an explicit threshold only narrows tests.
		const thresholdFor = (limits: typeof modelLimits) => positiveIntegerOrDefault(
			input.input.contextCompactionThresholdTokens,
			modelCompactionThreshold(limits, this.captainAgentService.inference?.max_tokens),
		);
		let compactionThresholdTokens = thresholdFor(modelLimits);
		/** Re-read the conversation's model before a call and refresh its limits when it changes. */
		const refreshCaptainBudget = (): void => {
			const next = readEffectiveCaptainModel();
			if (
				next.provider_id === effectiveCaptainModel.provider_id &&
				next.model_id === effectiveCaptainModel.model_id
			) return;
			effectiveCaptainModel = next;
			modelLimits = limitsFor(next);
			compactionThresholdTokens = thresholdFor(modelLimits);
		};
		this.refreshCaptainBudget = refreshCaptainBudget;
		this.fileSystem = {
			defaultCwd:
				input.input.context.projectRoot ??
				input.input.context.db.session.project_root,
		};
		const probeToolSet = this.buildTurnToolSet();
		// The conversation keeps opening with the project instructions it was given; a change made since reaches it as a
		// message at the start of the Turn that first sees it (flow/conversation-context), so the cached prefix survives.
		const resolvedProjectContext = (yield* wait((this.captainAgentService.resolveProjectContext?.({ ...this.requestInput, modelCallId: this.baseModelCallId } as never) ?? Promise.resolve(undefined))));
		if (this.modelCallCount === 0 && !this.durableResponse) {
			const registry = input.input.context.teammateRegistry;
			const currentCatalog = yield* wait(readTurnTeammateCatalog(
				input.input.context.db, this.conversationId, this.captainTurnId,
				() => registry?.list?.(this.requestInput.projectRoot),
			));
			// Graph revisions the user saved on the Graph page since Captain last heard join the same context update.
			const graphNotices = (yield* wait(untoldGraphWebEdits(input.input.context, { conversationId: this.conversationId, turnId: this.captainTurnId })));
			settleTurnContext(input.input.context.db, {
				conversationId: this.conversationId, turnId: this.captainTurnId, current: {
					...(resolvedProjectContext?.text !== undefined ? { project: resolvedProjectContext.text } : {}),
					...(currentCatalog !== undefined ? { teammates: currentCatalog } : {}),
				},
				...(graphNotices ? { graphNotices } : {}),
			});
		}
		const baselineTeammateCatalog = () => baselineContextVersions(input.input.context.db, this.conversationId)?.teammates;
		const baselineProjectContext = () => {
			const baseline = baselineContextVersions(input.input.context.db, this.conversationId);
			if (!baseline) return resolvedProjectContext;
			return baseline.project !== undefined ? { ...resolvedProjectContext, text: baseline.project } : undefined;
		};
		// The changes this Turn and the attempts it retries received, oldest first (the retries share one message).
		const turnContextChanges = () => {
			const lineage = new Set([...lineageTurnIds, this.captainTurnId]);
			return receivedContextChanges(input.input.context.db, this.conversationId, this.captainTurnId)
				.filter((change) => lineage.has(change.turn_id)).map(captainContextChangeItem);
		};
		this.currentProjectContext = baselineProjectContext();
		this.currentTeammateCatalog = baselineTeammateCatalog();
		this.requestInput.contextChanges = turnContextChanges();
		const probeRequest = () => buildCaptainModelRequest(
			{ model: this.captainAgentService.model, limits: modelLimits },
			{ ...this.requestInput, history: [], tools: probeToolSet.modelTools, skillCandidates: probeToolSet.skillCandidates, teammateCatalog: this.currentTeammateCatalog, projectContext: this.currentProjectContext },
		);
		// The project instructions as the request carries them; the same estimator records them beside every call's usage.
		const { imageMissing } = createSessionImageResolver(input.input.context.db);
		const projectContextTokens = () => estimateModelRequestProjectContextTokens(probeRequest(), imageMissing);
		this.projectContextTokens = projectContextTokens;
		/** Project-instruction size each call of this execution actually carried, by model call id. */
		this.projectContextTokensByCall = new Map<string, number>();
		/**
		 * This Turn's own produced items (commentary, tool calls and results) followed by the pending Guide messages,
		 * without what a checkpoint of this Turn already summarised.
		 */
		const currentContinuationHistory = (pending: ReturnType<typeof readPendingTurnSteersSync>) => cutCaptainContinuationHistory(
			input.input.context.db, this.conversationId, this.captainTurnId, [
				...readProducedLineage(hostOpening.length ? [this.captainTurnId] : lineageTurnIds),
				...pending.map((item) => ({ role: "user" as const, text: item.text, content: item.parts, itemId: item.input_item_id })),
			]);
		this.currentContinuationHistory = currentContinuationHistory;
		/**
		 * The next work request as runTurn builds it (same limits, tool-result projection and continuation history), before
		 * any history trimming, measured with the request estimator. Only computed when no real usage applies.
		 */
		const fullRequest = () => {
			const pending = readPendingTurnSteersSync(input.input.context.db, this.captainTurnId);
			const built = buildCaptainModelRequest(
				{ model: this.captainAgentService.model, limits: modelLimits },
				{
					...this.requestInput, tools: probeToolSet.modelTools, skillCandidates: probeToolSet.skillCandidates, teammateCatalog: this.currentTeammateCatalog, projectContext: this.currentProjectContext,
					toolResultFollowups: this.toolResultFollowups, continuationHistory: this.currentContinuationHistory(pending),
					steerSelection: { turn_id: this.captainTurnId, command_ids: pending.map((item) => item.command.command_id), input_item_ids: pending.map(item => item.input_item_id) },
					contextRequiredItemIds: [...pending.map((item) => item.input_item_id), ...readRuntimeNoticeCorrectionItemIdsSync(input.input.context.db, this.captainTurnId)],
					graphMutationCompleted: this.savedGraphAwaitsRunOrReply() && this.updatesAfterSave >= CAPTAIN_GRAPH_UPDATES_AFTER_SAVE,
					graphRepair: this.pendingGraphRepair ? { action: this.pendingGraphRepair, graphId: this.pendingGraphRepairTarget } : undefined,
				},
			);
			// Encrypted reasoning only reaches the provider model that produced it (the final selection drops the rest),
			// so the estimate applies the same filter against the model that will actually be called.
			return { ...built, input: built.input.filter((item) => item.kind !== "reasoning"
				|| (item.reasoning?.model_id === effectiveCaptainModel.model_id && item.reasoning.provider_id === effectiveCaptainModel.provider_id)) };
		};
		const fullRequestEstimate = () => estimateModelRequestInputTokens(fullRequest(), imageMissing);
		const unseenToolResults = () => readToolResultInputVisibility(input.input.context.db, this.conversationId, fullRequest().input).unseen;
		/** Context the model will hold on the next call: last real usage plus what was added since, else the full estimate. */
		const projectedNextCallTokens = (addedItems: readonly { text: string; content?: readonly ModelInputContentPart[] }[], addedResults: readonly ModelInputItem[]) => {
			const ledger = readTurnContextLedger(input.input.context.db, this.captainTurnId) ?? readConversationContextLedger(input.input.context.db, this.conversationId);
			// A project document that grew since the ledger's call is part of the next request too. Its size at that call is
			// recorded beside the usage, or known from this execution's own call; a ledger with neither (older rows from a
			// call this execution never saw) cannot be extended, so the full estimate decides.
			const projectContextBaseline = ledger
				? ledger.estimated_project_context_tokens ?? this.projectContextTokensByCall.get(ledger.model_call_id)
				: undefined;
			const projectContextGrowth = projectContextBaseline === undefined ? undefined : Math.max(0, this.projectContextTokens() - projectContextBaseline);
			return projectedContextTokens({
				ledger: projectContextGrowth === undefined ? undefined : ledger,
				modelId: effectiveCaptainModel.model_id,
				addedTokens: estimateCaptainHistoryTokens(addedItems, imageMissing) + addedResults.reduce((sum, item) => {
					// Keep the original-result estimate; provider projection may cap this result's text.
					const source = contextToolResultSource(item);
					return sum + (source ? estimateToolFollowupTokens([source]) : estimateContextItemTokens(item, imageMissing));
				}, 0) + (projectContextGrowth ?? 0),
				fullEstimateTokens: fullRequestEstimate,
			});
		};
		const contextCalibration = (model: CaptainTurnService["model"]) =>
			ledgerCalibrationFor(readConversationContextLedger(input.input.context.db, this.conversationId), model);

		/** What the next work request (and a compaction built from it) is made of. */
		const workInput = (toolSet: CaptainToolSet, pending: ReturnType<typeof readPendingTurnSteersSync>, modelCallId: string) => ({
			...this.requestInput,
			teammateCatalog: this.currentTeammateCatalog, projectContext: this.currentProjectContext,
			contextCalibration,
			contextRequiredItemIds: [...pending.map((item) => item.input_item_id), ...readRuntimeNoticeCorrectionItemIdsSync(input.input.context.db, this.captainTurnId)],
			steerSelection: { turn_id: this.captainTurnId, command_ids: pending.map((item) => item.command.command_id), input_item_ids: pending.map(item => item.input_item_id) },
			continuationHistory: this.currentContinuationHistory(pending),
			graphMutationCompleted: this.savedGraphAwaitsRunOrReply() && this.updatesAfterSave >= CAPTAIN_GRAPH_UPDATES_AFTER_SAVE,
			graphRepair: this.pendingGraphRepair ? { action: this.pendingGraphRepair, graphId: this.pendingGraphRepairTarget } : undefined,
			tools: toolSet.modelTools,
			skillCandidates: toolSet.skillCandidates,
			toolResultFollowups: this.toolResultFollowups,
			modelCallId,
			maxModelAttempts: remainingWorkCountBudget(this.runtimeLimits.maxModelCallsPerTurn, this.modelCallCount),
			modelCancellation: input.control.modelCancellation,
			shouldYieldForHostClose: () => input.control.closing,
			executionCheckpoint: () => input.control.checkpoint(),
		});
		this.workInput = workInput;
		/**
		 * Over budget means compact, never drop history. A compaction may run again once a work call has followed the
		 * previous one; when the call right after one still does not fit, the Turn fails. A restarted execution whose
		 * last call stored a checkpoint continues right after that compaction.
		 */
		this.compactedBeforeThisCall = (() => {
			const latest = readLatestContextCheckpoint(input.input.context.db, this.conversationId, this.captainTurnId);
			return latest?.producer_turn_id === this.captainTurnId && !input.input.context.db.sqlite.prepare(`
				SELECT 1 FROM model_calls call JOIN conversation_items last ON last.item_id=call.response_last_item_id
				WHERE call.turn_id=? AND call.model_call_id NOT GLOB '*_context_compaction*' AND last.item_ordinal>? LIMIT 1
			`).get(this.captainTurnId, latest.item_ordinal);
		})();
		/**
		 * Summarise the conversation so far (earlier Turns and this Turn's own work) into a checkpoint; later requests
		 * start from it. The summariser sees everything the normal request carries, images included; the newest
		 * unseen tool results and the Guides stay verbatim beside the checkpoint.
		 */
		const compactContext = async (toolSet: CaptainToolSet, afterContextFailure: boolean): Promise<Exclude<CaptainContextCompactionResult, { kind: "compacted" }> | { kind: "compacted" }> => {
			this.compactedBeforeThisCall = true;
			if (!this.captainAgentService.compactContext) return { kind: "failed", reason: "this Captain service cannot compact its context" };
			if (this.runtimeLimits.maxModelCallsPerTurn !== null && this.modelCallCount >= this.runtimeLimits.maxModelCallsPerTurn) {
				throw captainRuntimeLimitError(this.modelCallLimitInput());
			}
			await input.control.checkpoint();
			const db = input.input.context.db;
			const compactionModelCallId = `${this.baseModelCallId}_context_compaction_${readCaptainCompactionModelCallIds(db, this.captainTurnId).size + 1}`;
			const pending = readPendingTurnSteersSync(db, this.captainTurnId);
			const work = this.workInput(toolSet, pending, compactionModelCallId);
			const latestGuide = work.continuationHistory.findLast((item) => item.role === "user");
			const retainItemIds = [
				...readRuntimeNoticeCorrectionItemIdsSync(db, this.captainTurnId),
				...unseenToolResults().flatMap(contextItemIds),
				...pending.map((item) => item.input_item_id),
				latestGuide?.itemId,
			].filter((id): id is string => Boolean(id));
			let outcome: CaptainContextCompactionResult;
			try {
				outcome = await waitForCaptainExecution(input.control, this.captainAgentService.compactContext({
					...work,
					afterContextFailure,
					latestResponseIds: readLatestResponseIds(db, this.conversationId),
					retainItemIds,
				}));
			} catch (error) {
				input.control.throwIfStopped();
				throw error;
			}
			this.modelCallCount = Math.max(this.modelCallCount, captainModelCallCount(db, this.captainTurnId));
			if (outcome.kind === "failed") return outcome;
			await input.control.checkpoint();
			const authority = captainInteractionAuthorityConfig(input.input);
			// Later requests open with the project instructions the model has by now; earlier change messages drop out.
			// The new baseline commits with the checkpoint that covers them.
			commitContextCheckpoint(db, () => ({
				item_id: authority.ids?.next("conversation_item"),
				conversation_id: this.conversationId,
				turn_id: this.captainTurnId,
				model_call_id: outcome.modelCallId ?? compactionModelCallId,
				checkpoint_text: outcome.checkpointText,
				source_item_ids: outcome.sourceItemIds.length ? outcome.sourceItemIds : [compactionModelCallId],
				source_tokens: outcome.sourceTokens,
				retained_item_ids: outcome.retainedItemIds,
				created_at: authority.now?.(),
			}), () => { rebaseTurnContext(db, { conversationId: this.conversationId, turnId: this.captainTurnId }); });
			this.currentProjectContext = baselineProjectContext();
			this.currentTeammateCatalog = baselineTeammateCatalog();
			this.requestInput.contextChanges = turnContextChanges();
			this.requestInput.history = readRequestHistory();
			return { kind: "compacted" };
		};
		this.compactContext = compactContext;
		// When the fixed parts plus the current message cannot fit the window, the budget check refuses the call
		// before any model or tool work; compacting first would not help.
		const fixedPartsFit = () => estimateModelRequestFixedParts(probeRequest(), { imageMissing }).total_tokens
			<= modelInputTokenBudget(modelLimits, this.captainAgentService.inference?.max_tokens);
		const compactionDue = (): boolean => {
			if (!fixedPartsFit()) return false;
			const projected = projectedNextCallTokens(
				// A Turn's first call adds its message and, when the project instructions changed, the change message before it.
				this.modelCallCount === 0 ? [
					...this.requestInput.contextChanges.map((change) => ({ text: change.text })),
					{ text: this.requestInput.messageText, content: this.requestInput.messageContent },
				] : [],
				unseenToolResults(),
			);
			// At every call boundary, use real usage when available and the full-request estimate otherwise.
			return projected.tokens >= compactionThresholdTokens && compactionWorthwhile(fullRequest(), compactionThresholdTokens, imageMissing);
		};
		this.compactionDue = compactionDue;
		return { kind: "proceed" };
	}

	private buildTurnToolSet(): CaptainToolSet {
		return buildCaptainToolRequestSet({
			service: this.toolService,
			effectivePolicy: this.effectivePolicy,
			fileSystem: this.fileSystem,
			actorId: this.input.messageInput.requestedBy.actorId,
			conversationId: this.conversationId,
			turnId: this.captainTurnId,
			model: this.captainAgentService.model,
			skillCandidates: this.skillCandidates,
		});
	}

	private modelCallLimitInput(): Parameters<typeof captainRuntimeLimitError>[0] {
		return {
			limitName: "max_captain_model_calls_per_turn",
			limit: this.runtimeLimits.maxModelCallsPerTurn!,
			modelCallCount: this.modelCallCount,
			toolInvocationCount: this.toolInvocationCount,
			lastStopReason: this.lastStopReason,
			lastToolIds: this.lastToolIds,
			lastGraphAction: this.lastGraphAction,
		};
	}

	*enterRound(): TurnPhaseGenerator<TurnPhaseResult<CaptainUserMessageServiceResult>> {
		const input = this.input;
		this.round = new CaptainTurnRound();
		if (
			!this.durableResponse &&
			this.runtimeLimits.maxModelCallsPerTurn !== null &&
			this.modelCallCount >= this.runtimeLimits.maxModelCallsPerTurn
		) {
			throw captainRuntimeLimitError(this.modelCallLimitInput());
		}
		(yield* wait(input.control.checkpoint()));
		return { kind: "proceed" };
	}

	*prepareRound(): TurnPhaseGenerator<TurnPhaseResult<CaptainUserMessageServiceResult>> {
		const input = this.input;
		// What a Session Stop or Kill left for this Conversation: a real input's Turn is DELIVERED the summary before anything else (the
		// notices below stay held back until it has); a notice Turn only reads it as a Reminder, with no delivery.
		if (!this.durableResponse) attachStopSummaryForTurn(input.input.context.db, this.captainTurnId, input.input.now?.());
		// Spawn results precede runtime notices; each delivery keeps its own clock sample.
		if (!this.durableResponse) deliverTurnNotices(input.input.context.db, this.captainTurnId, () => input.input.now?.());
		// And the end of a Flow that nothing of this Turn waits on (one the user started, or one that ended after Captain stopped waiting).
		if (!this.durableResponse) deliverCaptainFlowRunTerminalNoticesForTurn(input.input.context, this.captainTurnId, input.input.now?.());
		this.refreshCaptainBudget();
		const toolSet = this.buildTurnToolSet();
		this.round.toolSet = toolSet;
		return { kind: "proceed" };
	}

	*beforeModel(): TurnPhaseGenerator<TurnPhaseResult<CaptainUserMessageServiceResult>> {
		const toolSet = this.round.toolSet;
		if (!this.durableResponse && !this.compactedBeforeThisCall && this.compactionDue()) {
			// Start again from the top whether it worked or not (a failed compaction is not yet fatal: the request may
			// still fit): the model-call limit is checked after the calls the compaction may have spent.
			(yield* wait(this.compactContext(toolSet, false)));
			return { kind: "rebuild" };
		}
		return { kind: "proceed" };
	}

	*obtainResponse(): TurnPhaseGenerator<Exclude<TurnPhaseResult<CaptainUserMessageServiceResult>, { kind: "proceed" }> | { kind: "response"; response: CaptainTurnResponse }> {
		const input = this.input;
		const toolSet = this.round.toolSet;
		let current: Awaited<ReturnType<CaptainTurnService["runTurn"]>>;
		if (this.durableResponse) {
			this.round.replayedDurable = true;
			current = interpretCaptainResponse(
				{
					...this.durableResponse.response,
					tool_calls: [...this.durableResponse.pendingToolCalls],
				},
				this.durableResponse.modelCallId,
				this.durableResponse.toolCalls,
			);
			this.durableResponse = undefined;
		} else {
			const pendingSteers = readPendingTurnSteersSync(input.input.context.db, this.captainTurnId);
			try {
				current = (yield* wait(waitForCaptainExecution(
					input.control,
					Promise.resolve(
						this.captainAgentService.runTurn({
							...this.workInput(toolSet, pendingSteers, this.nextModelCallId),
							refreshRetryContext: () => {
								deliverRuntimeNoticesForTurn(input.input.context.db, this.captainTurnId, input.input.now?.());
								appendRuntimeNoticeEndCorrectionsForTurn(input.input.context.db, this.captainTurnId, input.input.now?.());
								const pending = readPendingTurnSteersSync(input.input.context.db,this.captainTurnId);
								return {
									history: this.requestInput.history,
									teammateCatalog: this.currentTeammateCatalog, projectContext: this.currentProjectContext,
									continuationHistory: this.currentContinuationHistory(pending),
								steerSelection: {turn_id:this.captainTurnId,command_ids:pending.map(item => item.command.command_id),input_item_ids:pending.map(item => item.input_item_id)},
									contextRequiredItemIds: [...pending.map(item => item.input_item_id), ...readRuntimeNoticeCorrectionItemIdsSync(input.input.context.db, this.captainTurnId)],
								};
							},
						}),
					),
				)));
			} catch (error) {
				input.control.throwIfStopped();
				if (error instanceof ModelContextBudgetError && error.detail.reason === "history_exceeds_budget") {
					// The history no longer fits: compact it, unless this request already followed a compaction.
					const outcome = this.compactedBeforeThisCall ? undefined : (yield* wait(this.compactContext(toolSet, false)));
					if (outcome?.kind === "compacted") return { kind: "rebuild" };
					throw new CaptainContextCompactionInsufficientError(error.detail, outcome?.kind === "failed" ? outcome.reason : undefined);
				}
				if (error instanceof CaptainModelCallError && error.modelError?.code === "provider_context_length" && !this.compactedBeforeThisCall) {
					this.modelCallCount = Math.max(this.modelCallCount + 1, captainModelCallCount(input.input.context.db, this.captainTurnId));
					// The provider refused the context: compact (without trying the refused size again) and retry this step.
					if (((yield* wait(this.compactContext(toolSet, true)))).kind === "compacted") {
						this.nextModelCallId = nextCaptainModelCallId(
							input.input.context.db,
							`${this.baseModelCallId}_after_compaction_${readCaptainCompactionModelCallIds(input.input.context.db, this.captainTurnId).size}`,
							this.modelCallCount,
						);
						return { kind: "rebuild" };
					}
				}
				throw error;
			}
		}
		return { kind: "response", response: current };
	}

	*afterResponse(current: CaptainTurnResponse): TurnPhaseGenerator<TurnPhaseResult<CaptainUserMessageServiceResult>> {
		const input = this.input;
		if (!this.round.replayedDurable) {
			this.modelCallCount = Math.max(this.modelCallCount + 1, captainModelCallCount(input.input.context.db, this.captainTurnId));
			this.compactedBeforeThisCall = false;
			this.projectContextTokensByCall.set(current.modelCallId ?? this.nextModelCallId, this.projectContextTokens());
		}
		(yield* wait(input.control.checkpoint()));
		return { kind: "proceed" };
	}

	*inspect(current: CaptainTurnResponse): TurnPhaseGenerator<TurnPhaseResult<CaptainUserMessageServiceResult> | { kind: "tools" }> {
		const currentToolCalls =
			current.toolCalls ?? (current.toolCall ? [current.toolCall] : []);
		this.lastStopReason = current.modelResponse.stop_reason;
		this.lastToolIds = currentToolCalls.map((toolCall) => toolCall.tool_id);
		this.lastGraphAction = current.graphAction;
		const loneGraphCall = currentToolCalls.length === 1 ? currentToolCalls[0]?.tool_id : undefined;
		const updatesLeft = CAPTAIN_GRAPH_UPDATES_AFTER_SAVE - this.updatesAfterSave;
		const savedGate = currentToolCalls.length > 0 && this.savedGraphAwaitsRunOrReply();
		const allowedAfterSave = loneGraphCall === "tool:graph.run" || loneGraphCall === SCHEDULE_REMINDER_TOOL_ID || (loneGraphCall === "tool:graph.update" && updatesLeft > 0);
		const toolCallRejection = current.toolCallRejection ?? (
			savedGate && !allowedAfterSave
				? {
					code: "captain_graph_run_or_reply_required",
					message: updatesLeft > 0
						? `The Graph revision is already saved. No tool handlers ran. To change it, call graph.update alone (${updatesLeft} more allowed in this Turn); to execute it, call graph.run with the exact Graph and version returned by the save (you may first call captain.reminder_set alone to set a check-in for the run); otherwise reply to the user with the saved result.`
						: `The Graph revision is already saved, and this Turn's ${CAPTAIN_GRAPH_UPDATES_AFTER_SAVE} updates after saving are used. No tool handlers ran. To execute it, call graph.run with the exact Graph and version returned by the save (you may first call captain.reminder_set alone to set a check-in for the run); otherwise reply to the user with the saved result and say what you still meant to change.`,
					retryable: false,
				} : undefined
		);
		const countedUpdateAfterSave = savedGate && !toolCallRejection && loneGraphCall === "tool:graph.update";
		if (countedUpdateAfterSave) this.updatesAfterSave += 1;
		if (currentToolCalls.length === 0) {
			this.result = current;
			return { kind: "return", result: this.finishCaptainMessage() };
		}
		if (
			this.runtimeLimits.maxToolInvocationsPerTurn !== null &&
			this.toolInvocationCount + currentToolCalls.length >
			this.runtimeLimits.maxToolInvocationsPerTurn
		) {
			throw captainRuntimeLimitError({
				limitName: "max_captain_tool_invocations_per_turn",
				limit: this.runtimeLimits.maxToolInvocationsPerTurn,
				modelCallCount: this.modelCallCount,
				toolInvocationCount: this.toolInvocationCount,
				requestedToolCount: currentToolCalls.length,
				lastStopReason: this.lastStopReason,
				lastToolIds: this.lastToolIds,
				lastGraphAction: this.lastGraphAction,
			});
		}
		this.round.currentToolCalls = currentToolCalls;
		this.round.toolCallRejection = toolCallRejection;
		this.round.countedUpdateAfterSave = countedUpdateAfterSave;
		return { kind: "tools" };
	}

	*runTools(current: CaptainTurnResponse): TurnPhaseGenerator<TurnToolsResult<CaptainUserMessageServiceResult>> {
		const input = this.input;
		const toolSet = this.round.toolSet;
		const currentToolCalls = this.round.currentToolCalls;
		const toolCallRejection = this.round.toolCallRejection;
		const countedUpdateAfterSave = this.round.countedUpdateAfterSave;
		if (toolCallRejection || !current.graphToolCall || !current.graphAction) {
			const executions = (yield* wait(waitForCaptainExecution(
				input.control,
				invokeCaptainModelToolCalls({
					service: this.toolService,
					toolSet,
					effectivePolicy: this.effectivePolicy,
					toolCalls: currentToolCalls,
					rejection: toolCallRejection,
					sessionId: input.messageInput.sessionId,
					actorId: input.messageInput.requestedBy.actorId,
					conversationId: this.conversationId,
					turnId: this.captainTurnId,
					modelCallId: current.modelCallId,
					fileSystem: this.fileSystem,
					cancellation: input.control.toolCancellation,
					beforeNextOrdinaryToolCall: async () => {
						await input.control.checkpoint();
						dispatchWokenCaptainTurn(
							input.input.context.db,
							this.captainTurnId,
							input.input.now,
						);
					},
				}),
			)));
			this.toolInvocationCount += executions.length;
			(yield* wait(input.control.checkpoint()));
			const durableFollowups = (yield* wait(waitForCaptainExecution(
				input.control,
				waitForCaptainToolBatchSettlement({
					context: input.input.context,
					turnId: this.captainTurnId,
					toolCalls: currentToolCalls,
					executions,
					control: input.control,
				}),
			)));
			dispatchWokenCaptainTurn(
				input.input.context.db,
				this.captainTurnId,
				input.input.now,
			);
			for (const [index, toolCall] of currentToolCalls.entries()) {
				const execution = executions[index];
				const durable = durableFollowups[index];
				if (!execution || !durable) {
					throw new Error(
						`Captain Tool batch settlement lost ${toolCall.tool_call_id}.`,
					);
				}
				// Ordinary Tool execution already returned the exact model-facing
				// result. Deferred Agent work instead must use its later durable
				// handoff result after the child dependency is settled.
				this.toolResultFollowups.push(
					execution.result.completion === "deferred"
						? durable
						: captainToolResultFollowup(current, toolCall, execution),
				);
			}
			this.toolFollowupCount += 1;
			this.nextModelCallId = `${this.baseModelCallId}_tool_followup_${this.toolFollowupCount}`;
			return { kind: "continue" };
		}

		const execution = (yield* wait(waitForCaptainExecution(
			input.control,
			invokeCaptainModelToolCall({
				service: this.toolService,
				toolSet,
				effectivePolicy: this.effectivePolicy,
				toolCall: current.graphToolCall,
				sessionId: input.messageInput.sessionId,
				actorId: input.messageInput.requestedBy.actorId,
				conversationId: this.conversationId,
				turnId: this.captainTurnId,
				modelCallId: current.modelCallId,
				fileSystem: this.fileSystem,
				cancellation: input.control.toolCancellation,
				graphRuntime: input.input.context.captainGraphToolRuntime,
				graphExecute: (rawInput, action, modelToolCallId) => {
					const mutation = captainGraphMutationTarget(input.input.context.db, `tool:graph.${action}`, rawInput);
					// An unreadable candidate reference reaches the handler, which says why it cannot be repaired.
					const unresolvedRepair = (action === "update" && isGraphSourceArgs("tool:graph.update", rawInput)) && !mutation;
					if (this.pendingGraphRepair && !action.startsWith("template.") && action !== "list" && action !== "inspect" && !unresolvedRepair &&
						((mutation?.action ?? action) !== this.pendingGraphRepair || (this.pendingGraphRepairTarget && mutation?.graphId !== this.pendingGraphRepairTarget))) {
						return Promise.resolve(captainGraphInputFailure("captain_graph_repair_pending",
							`Graph ${this.pendingGraphRepair}${this.pendingGraphRepairTarget ? ` for ${this.pendingGraphRepairTarget}` : ""} is still unfinished. Use permitted auxiliary tools or read-only Graph queries, then submit that correction. Do not run an older revision or replace this repair with another Graph mutation.`));
					}
					return executeCaptainGraphTool({
						context: input.input.context,
						messageInput: input.messageInput,
						persisted: input.persisted,
						modelCallId: current.modelCallId,
						modelToolCallId,
						rawInput,
						action,
						cancellation: input.control.toolCancellation,
					});
				},
			}),
		)));
		if (current.graphAction === "run" && execution.result.completion === "deferred") {
			throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
		}
		this.toolInvocationCount += 1;
		(yield* wait(input.control.checkpoint()));
		dispatchWokenCaptainTurn(input.input.context.db, this.captainTurnId, input.input.now);
		const mutation = captainGraphMutationTarget(input.input.context.db, current.graphToolCall.tool_id, current.graphToolCall.arguments_json);
		const mutationAction = mutation?.action ?? current.graphAction;
		if (execution.result.ok) {
			if (current.graphAction === "run") this.flowRunAllowsContinuation = true;
			if (mutationAction === this.pendingGraphRepair) {
				this.pendingGraphRepair = undefined;
				this.pendingGraphRepairTarget = undefined;
			}
			if (
				current.graphAction === "create" ||
				current.graphAction === "update" ||
				current.graphAction === "restore"
			) {
				this.completedGraphAction = mutationAction;
				this.flowRunAllowsContinuation = false;
				this.graphPreviewCoordinate = graphPreviewCoordinateFromToolExecution(
					execution,
					current.graphToolCall.tool_id,
				);
			}
			this.toolResultFollowups.push(
				captainToolResultFollowup(current, current.graphToolCall, execution),
			);
			this.toolFollowupCount += 1;
			this.nextModelCallId = `${this.baseModelCallId}_tool_followup_${this.toolFollowupCount}`;
			return { kind: "continue" };
		}
		// A mistyped graph_id names no Graph to repair: the result says how to find the right one.
		if (
			execution.result.error?.code === "captain_graph_repair_pending" ||
			execution.result.error?.code === "captain_graph_not_found" ||
			execution.result.error?.code === "captain_graph_candidate_invalid" ||
			current.graphAction === "list" ||
			current.graphAction === "inspect" || current.graphAction.startsWith("template.") ||
			current.graphAction === "restore" || current.graphAction === "run"
		) {
			if (current.graphAction === "run") this.flowRunAllowsContinuation = true;
			// An update that named no Graph or no repairable candidate changed nothing; as when the Turn is rebuilt, it uses no update after save.
			if (countedUpdateAfterSave && (execution.result.error?.code === "captain_graph_not_found" || execution.result.error?.code === "captain_graph_candidate_invalid"))
				this.updatesAfterSave -= 1;
			this.toolResultFollowups.push(
				captainToolResultFollowup(current, current.graphToolCall, execution),
			);
			this.toolFollowupCount += 1;
			this.nextModelCallId = `${this.baseModelCallId}_tool_followup_${this.toolFollowupCount}`;
			return { kind: "continue" };
		}

		if (!captainGraphToolFailureIsRepairable(execution.result)) {
			throw new Error(captainGraphToolFailureMessage(execution.result));
		}
		this.graphRepairAttempts += 1;
		this.pendingGraphRepair = mutation?.action ?? (current.graphAction === "create" ? "create" : "update");
		this.pendingGraphRepairTarget = mutation?.graphId;
		this.toolResultFollowups.push(
			captainToolResultFollowup(current, current.graphToolCall, execution),
		);
		this.nextModelCallId = nextCaptainModelCallId(input.input.context.db, `${this.baseModelCallId}_graph_repair_${this.graphRepairAttempts}`, this.modelCallCount);
		return { kind: "continue" };
	}

	/** Use the same boundary for a live reply and a durable reply recovered before settlement. */
	private canSettleReplyAtModelLimit(response: CaptainTurnResponse["modelResponse"]): boolean {
		const limit = resolveCaptainRuntimeLimits(this.input.input.runtimeLimits).maxModelCallsPerTurn;
		return limit !== null && workCountLimitReached(
			captainModelCallCount(this.input.input.context.db, this.captainTurnId),
			limit,
		) && response.status === "completed" && !(response.tool_calls?.length) && Boolean(modelFinalText(response));
	}

	private finishCaptainMessage(): CaptainUserMessageServiceResult {
		const input = this.input;
		if (input.control.closing) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
		input.control.throwIfStopped();
		if (!this.result) {
			throw new Error("Captain Agent did not produce a final result.");
		}
		const summary = this.pendingGraphRepair ? CAPTAIN_GRAPH_REPAIR_INCOMPLETE_NOTICE(this.pendingGraphRepair) : this.graphPreviewCoordinate
			? `Captain Agent replied and ${this.completedGraphAction}d a Graph preview.`
			: "Captain Agent replied without changing the Graph.";
		const budgetExhausted = this.canSettleReplyAtModelLimit(this.result.modelResponse);
		const settlement = settleCaptainPromptCommand({
			config: captainInteractionAuthorityConfig(input.input),
			messageInput: input.messageInput,
			persisted: input.persisted,
			status: "completed",
			...(budgetExhausted ? { steer_budget_exhausted: true as const } : {}),
			// A pending Guide re-enters the Turn instead, unless the exhausted budget settles this reply as it is.
			assistant: this.pendingGraphRepair && (budgetExhausted || !readPendingTurnSteersSync(input.input.context.db, this.captainTurnId).length)
				? { text: CAPTAIN_GRAPH_REPAIR_INCOMPLETE_NOTICE(this.pendingGraphRepair) } : {
				text: this.result.assistantMessage,
				modelCallId: this.result.modelCallId,
			},
		});
		const assistantMessageId = settlement.assistantMessageId;
		publishCaptainInteractionUpdated(
			input.input.context,
			input.persisted,
			this.graphPreviewCoordinate ? "preview" : "completed",
			this.graphPreviewCoordinate,
		);
		return {
			...input.persisted,
			assistantMessageId,
			graphId: this.graphPreviewCoordinate?.graphId,
			graphPreviewId: this.graphPreviewCoordinate?.graphPreviewId,
			summary,
		};
	}
}

function dispatchWokenCaptainTurn(
	db: SessionDbHandle,
	turnId: string,
	now: (() => string) | undefined,
): void {
	const row = db.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(turnId) as { status: string } | undefined;
	if (row?.status === "running") return;
	if (row?.status !== "queued") {
		throw new Error(
			`Captain Turn ${turnId} is not dispatchable after its Tool dependency settled.`,
		);
	}
	startTurn(db, turnId, now?.());
}

async function waitForCaptainExecution<T>(
	control: CaptainExecutionControlHandle,
	execution: Promise<T>,
): Promise<T> {
	const observedExecution = execution
		.then((value) => ({ kind: "completed" as const, value }))
		.catch((error: unknown) => ({ kind: "failed" as const, error }));
	const outcome = await Promise.race([
		observedExecution,
		control.waitForStop().then(() => ({ kind: "stopped" }) as const),
	]);
	if (outcome.kind === "stopped") {
		// The invocation remains observed even if an uncooperative handler settles
		// later. Its result must never become a follow-up on this stopped Turn.
		void observedExecution;
		throw new CaptainExecutionStoppedError();
	}
	if (outcome.kind === "failed") throw outcome.error;
	return outcome.value;
}

function captainModelCallBaseId(input: CaptainUserMessageServiceInput): string {
	return `model_call_for_captain_${input.clientCommandId}`;
}

function captainRetryLineageTurnIds(
	db: StorageReader,
	turnId: string,
): string[] {
	return (
		db.sqlite
			.prepare(`
				WITH RECURSIVE lineage(turn_id, retry_of_turn_id, depth) AS (
				  SELECT turn_id, retry_of_turn_id, 0 FROM turns WHERE turn_id=?
				  UNION ALL
				  SELECT source.turn_id, source.retry_of_turn_id, lineage.depth + 1
				  FROM lineage JOIN turns source
				    ON source.turn_id=lineage.retry_of_turn_id
				)
				SELECT turn_id FROM lineage ORDER BY depth DESC
			`)
			.all(turnId) as Array<{ turn_id: string }>
	).map((row) => row.turn_id);
}

function captainToolResultFollowup(
	current: Awaited<ReturnType<CaptainTurnService["runTurn"]>>,
	toolCall: NonNullable<
		Awaited<ReturnType<CaptainTurnService["runTurn"]>>["toolCall"]
	>,
	execution: ToolInvocationExecution,
): ToolResultFollowupSnapshot {
	const structured =
		execution.result.structured ??
		captainGraphToolFailureStructured(execution.result);
	return markToolResultBatch({
		toolCallId: toolCall.tool_call_id,
		toolId: toolCall.tool_id,
		ok: execution.result.ok,
		summary: execution.result.summary,
		modelText:
			execution.result.modelText ?? JSON.stringify(structured, null, 2),
		structured,
		contentRefs: execution.result.contentRefs,
		...(execution.result.images?.length ? { images: execution.result.images, toolInvocationId: execution.tool_invocation_id } : {}),
		toolArguments: toolCall.arguments_json,
		providerMetadata: mergedCaptainToolProviderMetadata(
			current.modelResponse.provider_metadata,
			toolCall.provider_metadata,
		),
	}, current.modelCallId, Date.now());
}

function mergedCaptainToolProviderMetadata(
	responseMetadata: Record<string, JsonValue> | undefined,
	toolMetadata: Record<string, JsonValue> | undefined,
): Record<string, JsonValue> | undefined {
	const metadata = { ...(responseMetadata ?? {}), ...(toolMetadata ?? {}) };
	return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export function publishCaptainInteractionUpdated(
	context: AppServerContext,
	persisted: CaptainUserMessageServiceResult,
	phase: "user" | "runtime_ready" | "completed" | "preview",
	graphPreview?: { graphId: string; graphPreviewId: string },
): void {
	if (!persisted.conversationId) return;
	publishConversationTargetUpdated(context, {
		conversationId: persisted.conversationId,
		serverMessageId: `server_push_captain_${phase}_${graphPreview?.graphPreviewId ?? persisted.userMessageId ?? persisted.turnId ?? persisted.conversationId}`,
		...(graphPreview
			? {
					extraAffectedTargets: [
						{
							kind: "graph_preview" as const,
							session_id: context.sessionId,
							graph_id: graphPreview.graphId,
							graph_preview_id: graphPreview.graphPreviewId,
						},
					],
					extraReadModelHints: [
						{
							kind: "graph_preview_page" as const,
							session_id: context.sessionId,
							graph_preview_id: graphPreview.graphPreviewId,
						},
					],
				}
			: {}),
	});
}

function captainPreviewRequestedBy(
	messageInput: CaptainUserMessageServiceInput,
	persisted: CaptainUserMessageServiceResult,
): GraphPreviewRequestedBy {
	return {
		actorId: messageInput.requestedBy.actorId,
		conversationId:
			persisted.conversationId ??
			messageInput.conversationId ??
			messageInput.requestedBy.conversationId,
		turnId: persisted.turnId ?? messageInput.turnId,
	};
}

function readCaptainAcceptedInputItem(
	db: StorageReader,
	turnId: string,
	itemId: string,
	conversationId: string,
): { itemId: string; text: string; content?: readonly ModelInputContentPart[] } {
	const item = db.sqlite
		.prepare(`
			SELECT item.item_id, item.text_body, item.json_body
			FROM turns turn_row
			JOIN conversation_items item
			  ON item.item_id=turn_row.input_item_id
			 AND item.conversation_id=turn_row.conversation_id
			WHERE turn_row.turn_id=? AND turn_row.conversation_id=?
			  AND (item.item_id=? OR EXISTS(SELECT 1 FROM commands report WHERE report.applied_turn_id=turn_row.turn_id AND report.status='applied' AND report.command_type='captain.send_message' AND report.captain_pending_choice='resume_with_report' AND report.target_turn_id=turn_row.retry_of_turn_id)) AND item.item_kind='user_input'
			  AND item.producer_turn_id IS NULL
		`)
		.get(turnId, conversationId, itemId) as
		| { item_id: string; text_body: string | null; json_body: string | null }
		| undefined;
	if (!item) {
		throw new Error("Captain source ConversationItem authority is invalid.");
	}
	const content = readAcceptedInputContentSync(db, item.item_id);
	if (!content) throw new Error("Captain source input content is missing.");
	return { itemId: item.item_id, text: content.text,
		...(item.json_body !== null ? { content: content.parts } : {}) };
}

function hostResumeItems(db: StorageReader, turnId: string): import("../../modelContext").ModelInputItem[] {
	const text = readTurnHostResumeReportSync(db, turnId);
	const items = text ? [markRequiredContextItem({ kind: "context" as const, role_hint: "user" as const, layer: "owning_actor_history" as const, priority: 7, text, provenance: { component: "storage", ref: `host-resume:${turnId}` } })] : [];
	// Retry-chain Turns are excluded from settled history. Keep each accepted report
	// at this continuation's opening even when another reopen interrupted its carrier.
	for (const sourceTurnId of captainRetryLineageTurnIds(db, turnId)) {
		const command = db.sqlite.prepare("SELECT input_item_id FROM commands WHERE applied_turn_id=? AND command_type='captain.send_message' AND captain_pending_choice='resume_with_report' AND status='applied'").get(sourceTurnId) as { input_item_id: string } | null;
		const report = command && readAcceptedInputContentSync(db, command.input_item_id);
		if (report) items.push(markRequiredContextItem({ kind: "context", role_hint: "user", layer: "owning_actor_history", priority: 7, text: report.text, provenance: { component: "storage", ref: report.item_id } }));
	}
	return items;
}
