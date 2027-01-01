import { roleToolDenial, toolNotVisibleError } from "../tools";
import { type TurnPhaseGenerator, type TurnPhaseResult, type TurnToolsResult, type ModelTurnLoopOwner, runModelTurn, wait } from "./modelTurnLoop";
import { withoutClosingPeriod } from "../core";
import { aiNodeDataSchemaViolation, aiNodeResultFromToolStructured, modelCompactionThreshold, modelInputTokenBudget, modelVisitCompactionThreshold, resolveModelLimits } from "../core";
import { ledgerCalibrationFor, projectedContextTokens } from "../storage";
import { compactionWorthwhile, contextItemIds, requestFitsBudget, selectContextCompactionRequest } from "./contextCompaction";
import { callTurnModel } from "./turnModelCall";
import { type TurnToolCallScope, turnToolCallRequest, refuseTurnToolCall, invokeTurnToolCall, invokeTurnSpawnBatch } from "./turnToolCalls";
import { mapTurnCompactionError, readTurnCompactionResponse } from "./turnCompaction";
import { AGENT_SPAWN_MIXED_BATCH_CODE, AGENT_SPAWN_MIXED_BATCH_MESSAGE } from "./toolBatchRules";
import { contextItemIsCurrentVisit, contextItemIsKeptHistory, contextItemIsRequired, contextItemIsResultHandoff, contextToolResultSource, estimateContextItemTokens, estimateModelRequestFixedParts } from "../modelContext";
import { isToolWorkProtectionError, remainingWorkCountBudget, resolveWorkCountLimit, workCountLimitReached } from "../core";
import { TurnSteerSelectionStaleError } from "../core";
import {
	LOADED_SKILL_PROMPT,
	AI_NODE_AGENT_IDENTITY_PROMPT,
	TEAMMATE_IDENTITY_PROMPT,
} from "../prompts";
import {
	type ModelToolSpec,
	toolCallArgumentDenial,
} from "../abilityPolicy";
import {
	buildPolicyFilteredAbilityLayer,
	buildStaticAINodeModelRequest,
	estimateModelRequestInputTokens,
	fitModelRequestToBudget,
	ModelContextBudgetError,
	markToolResultBatch,
	type LoadedSkillFragmentSnapshot,
	type ModelInputItem,
	type OwningActorHistoryItem,
	type ToolResultFollowupSnapshot,
} from "../modelContext";
import {
	type ModelRequest,
	type ModelResponse,
	type ModelRetryExecutionOptions,
	type ModelToolCall,
	capModelRetryAttempts,
	modelFinalText,
} from "../model";
import {
	AGENT_SPAWN_TOOL_ID,
	AI_NODE_COMPLETE_TOOL_ID,
	AI_NODE_FAIL_TOOL_ID,
	SKILL_LOAD_TOOL_ID,
	USER_INPUT_REQUEST_TOOL_ID,
	isFlowRunVariableToolId,
	rejectModelToolCalls,
	type ToolError,
	type ToolInvocationExecution,
	type ToolResult,
	type ToolSpec,
} from "../tools";
import { NIMBLINGS_BASE_PROMPT } from "../prompts";
import type {
	AINodeAgentResultHandoffWait,
	AINodeInputResponseContext,
	AINodeTurnDiagnostic,
	AINodeTurnInput,
	AINodeTurnResult,
	AINodeTurnRunner,
	AINodeTurnRunnerConfig,
	AINodeTurnRuntimeLimits,
	AINodeTurnSourceRef,
} from "./types";

const DEFAULT_AI_NODE_TURN_RUNTIME_LIMITS: AINodeTurnRuntimeLimits = {
	maxModelCallsPerTurn: null,
	maxToolInvocationsPerTurn: null,
};

type AINodeTurnLoopResult =
	| AINodeTurnResult
	| { kind: "retry_tool_result"; followup: ToolResultFollowupSnapshot };

type AINodeTurnLimitState = {
	limits: AINodeTurnRuntimeLimits;
	modelCalls: number;
	toolInvocations: number;
};

type AINodeModelTerminal = Pick<Awaited<ReturnType<typeof callTurnModel>>, "response" | "attemptsStarted" | "modelCallId" | "operationId">;
// These locals belong to one iteration, including closures retained by a model attempt.
class AINodeTurnRound {
	callInput!: AINodeTurnInput;
	owningActorHistory!: OwningActorHistoryItem[];
	request!: ModelRequest;
	visibleToolIds!: Set<string>;
	callableToolIds!: ReadonlySet<string>;
	requestLimits!: ReturnType<typeof resolveModelLimits>;
	retryRequestBase!: ModelRequest;
	followedCompaction!: boolean;
	batchToolCalls!: readonly ModelToolCall[];
	responseInput!: AINodeTurnInput;
	nonFrameworkCalls!: ReturnType<typeof findNonFrameworkToolCalls>;
}

export function createAINodeTurnRunner(
	config: AINodeTurnRunnerConfig,
): AINodeTurnRunner {
	return new DefaultAINodeTurnRunner(config);
}

function estimateContextItemTokensForFollowup(followup: ToolResultFollowupSnapshot): number {
	const body = followup.modelText ?? (followup.structured !== undefined ? JSON.stringify(followup.structured) : followup.summary ?? "");
	return 24 + Math.ceil(Buffer.byteLength(body, "utf8") / 4) + Math.ceil(Buffer.byteLength(JSON.stringify(followup.toolArguments ?? {}), "utf8") / 4);
}

class DefaultAINodeTurnRunner implements AINodeTurnRunner {
	readonly supportsTurnSteer = true;

	constructor(private readonly config: AINodeTurnRunnerConfig) {}

	async runAINodeTurn(input: AINodeTurnInput): Promise<AINodeTurnResult> {
		try {
			return await runModelTurn(this.createTurnOwner(input));
		} catch (error) {
			if (error instanceof ModelContextBudgetError) return {
				kind: "failed", diagnostics: [{ code: "AI_NODE_CONTEXT_FIXED_INPUT_TOO_LARGE", message: error.message, detail: error.detail }],
				sourceRef: { kind: "ai_node_turn" },
			};
			if (!isToolWorkProtectionError(error)) throw error;
			// Keep the existing human correction/Resume path. No invocation was
			// admitted, so this must not be recorded as another failed ToolResult.
			return {
				kind: "failed",
				diagnostics: [{ code: error.code, message: error.message, detail: { ...error.detail } }],
				sourceRef: { kind: "ai_node_turn" },
			};
		}
	}

	private createTurnOwner(input: AINodeTurnInput): ModelTurnLoopOwner<AINodeTurnResult, AINodeModelTerminal> {
		const runner = this;
		class NodeTurnOwner implements ModelTurnLoopOwner<AINodeTurnResult, AINodeModelTerminal> {
			toolResultFollowups!: ToolResultFollowupSnapshot[];
			loadedSkillFragments!: LoadedSkillFragmentSnapshot[];
			modelBoundaryOrdinal!: number;
			// Direct callers may omit prepareModelRequest; keep the compacted history
			// for them instead of reloading the input history from before the checkpoint.
			historyOverride: OwningActorHistoryItem[] | undefined;
			compactedBeforeThisCall!: boolean;
			applyCompaction!: (compacted: {
				history: OwningActorHistoryItem[];
				followups: ToolResultFollowupSnapshot[];
			}) => void;
			recoveredModelResponse: AINodeTurnInput["context"]["recoveredModelResponse"];
			visitStart!: boolean;
			nodeTasksSettled!: boolean;
			contextSettled!: boolean;
			consecutiveArgumentRetries!: number;
			consecutiveLengthTruncations!: number;
			limitState!: AINodeTurnLimitState;
			round!: AINodeTurnRound;
			*initialize(): TurnPhaseGenerator<TurnPhaseResult<AINodeTurnResult>> {
				this.toolResultFollowups = [
					...(input.context.priorToolResultFollowups ?? []),
					...(input.context.resumedInputResponse
						? [
							toolResultFollowupFromInputResponse(input.context.resumedInputResponse),
						]
						: []),
				];
				this.loadedSkillFragments = [
					...(input.context.loadedSkillFragments ?? []),
				];
				this.modelBoundaryOrdinal = 0;
				// Over budget means compact, never drop history. A compaction may run again once a normal call
				// has followed the previous one; when the call right after one still does not fit, the Turn fails.
				this.compactedBeforeThisCall = false;
				this.applyCompaction = (compacted: {
					history: OwningActorHistoryItem[];
					followups: ToolResultFollowupSnapshot[];
				}) => {
					this.compactedBeforeThisCall = true;
					this.historyOverride = compacted.history;
					this.toolResultFollowups.splice(0, this.toolResultFollowups.length, ...compacted.followups);
				};
				this.recoveredModelResponse = input.context.recoveredModelResponse;
				// A new visit (not a resumed one, not the Turn after the user answered the node) settles its node tasks and
				// may compact before its first model call.
				this.visitStart = !this.recoveredModelResponse && !input.context.continuesVisit && (input.context.initialModelCallCount ?? 0) === 0;
				this.nodeTasksSettled = false;
				// Project instructions and the definition settle once, at the Turn's first model call.
				this.contextSettled = Boolean(this.recoveredModelResponse) || (input.context.initialModelCallCount ?? 0) > 0;
				// Correctable framework-argument errors (for example ai_node.complete
				// without text) go back to the model; a model that keeps repeating the
				// same mistake must end the Turn instead of looping forever.
				this.consecutiveArgumentRetries = 0;
				this.consecutiveLengthTruncations = 0;
				this.limitState = {
					limits: resolveAINodeTurnRuntimeLimits(input.context.runtimeLimits),
					modelCalls: input.context.initialModelCallCount ?? 0,
					toolInvocations: input.context.initialToolInvocationCount ?? 0,
				};
				return { kind: "proceed" };
			}
			*enterRound(): TurnPhaseGenerator<TurnPhaseResult<AINodeTurnResult>> {
				this.round = new AINodeTurnRound();
				const round = this.round;
				(yield* wait(input.context.executionCheckpoint?.()));
				round.callInput = aiNodeInputForModelCall(input, this.modelBoundaryOrdinal);
				if (!this.recoveredModelResponse &&
					workCountLimitReached(this.limitState.modelCalls, this.limitState.limits.maxModelCallsPerTurn)) {
					return { kind: "return", result: modelCallLimitExceeded(round.callInput, this.limitState) };
				}
				return { kind: "proceed" };
			}
			*prepareRound(): TurnPhaseGenerator<TurnPhaseResult<AINodeTurnResult>> {
				const round = this.round;
				round.owningActorHistory = this.historyOverride ?? (yield* wait(runner.loadOwningActorHistory(round.callInput)));
				const suppliedProjectContext = runner.config.projectRoot && runner.config.sessionProjectContext === undefined
					? (yield* wait(runner.config.sessionProjectContextProvider?.(runner.config.projectRoot)))
					: undefined;
				if (!this.contextSettled) {
					this.contextSettled = true;
					const project = runner.config.sessionProjectContext ?? suppliedProjectContext?.text;
					const definition = actorDefinitionText(input.context.actorDefinition);
					input.context.settleTurnContext?.({
						...(project !== undefined ? { project } : {}),
						...(definition !== undefined ? { definition } : {}),
						...(input.context.teammateCatalog !== undefined ? { teammates: input.context.teammateCatalog } : {}),
					});
				}
				const built = buildAINodeModelRequest(runner.config, round.callInput, round.owningActorHistory, this.toolResultFollowups, this.loadedSkillFragments, suppliedProjectContext);
				round.request = built.request;
				round.visibleToolIds = new Set(round.request.tools?.map((tool) => tool.id) ?? []);
				round.callableToolIds = built.callableToolIds ?? round.visibleToolIds;
				round.requestLimits = round.request.limits ?? resolveModelLimits(round.request.model, runner.config.modelLimits);
				round.retryRequestBase = round.request;
				round.request = round.callInput.context.prepareModelRequest?.(round.request) ?? round.request;
				return { kind: "proceed" };
			}
			*beforeModel(): TurnPhaseGenerator<TurnPhaseResult<AINodeTurnResult>> {
				const round = this.round; // A Turn that is not the start of a visit (a resumed one, or the Turn after the user answered) still takes
				// node tasks that changed, without compacting, so its requests never run on an outdated block.
				if (!this.visitStart && !this.nodeTasksSettled) {
					this.nodeTasksSettled = true;
					const nodeTasks = input.context.pendingNodeTasks?.();
					if (nodeTasks) {
						nodeTasks.commit();
						return { kind: "rebuild" };
					}
				}
				if (this.visitStart) {
					this.nodeTasksSettled = true;
					const visitCompaction = (yield* wait(runner.startVisit(round.callInput, round.request, round.owningActorHistory, this.toolResultFollowups, this.limitState)));
					// A Guide that arrived meanwhile rebuilds the request and starts the visit again.
					if (visitCompaction?.kind === "stale")
						return { kind: "rebuild" };
					this.visitStart = false;
					if (visitCompaction?.kind === "compacted")
						this.applyCompaction(visitCompaction);
					if (visitCompaction)
						return { kind: "rebuild" };
				}
				if (!this.recoveredModelResponse && !this.compactedBeforeThisCall && runner.contextCompactionDue(round.callInput, round.request)) {
					const compacted = (yield* wait(runner.compactConversationContext({ callInput: round.callInput, request: round.request, owningActorHistory: round.owningActorHistory, toolResultFollowups: this.toolResultFollowups, limitState: this.limitState })));
					if (compacted.kind === "stale")
						return { kind: "rebuild" };
					if (compacted.kind === "compacted") {
						this.applyCompaction(compacted);
						return { kind: "rebuild" };
					}
					// A failed compaction here is not yet fatal: the request may still fit its budget. Start the round
					// again anyway, so the model-call limit is checked after the calls the compaction may have spent.
					this.compactedBeforeThisCall = true;
					return { kind: "rebuild" };
				}
				return { kind: "proceed" };
			}
			*obtainResponse(): TurnPhaseGenerator<Exclude<TurnPhaseResult<AINodeTurnResult>, { kind: "proceed" }> | {
				kind: "response";
				response: AINodeModelTerminal;
			}> {
				const round = this.round;
				const durableModelInput = {
					request: round.request,
					prepareRequest(selected: ModelRequest) {
						// The 4-bytes-per-token estimate overshoots real usage (encrypted reasoning, CJK text);
						// the measured calibration keeps the budget check from asking for compaction too early.
						round.request = fitModelRequestToBudget(selected, { ...ledgerCalibrationFor(round.callInput.context.readContextLedger?.(), selected.model), imageMissing: runner.config.imageResolver?.imageMissing });
						return round.request;
					},
					adapter: input.node.teammate_ref ? runner.config.teammateAdapter ?? runner.config.adapter : runner.config.adapter,
					persistence: runner.config.persistence,
					imageResolver: runner.config.imageResolver,
					execution: {
						model_call_id: round.callInput.context.modelCallId,
						operation_id: round.callInput.context.operationId,
						session_id: round.callInput.context.sessionId,
						owner_actor_id: round.callInput.context.actorId,
					},
					sink: runner.config.modelStreamSink,
					cancellation: round.callInput.context.modelCancellation,
					persistProviderDebugPayloads: runner.config.persistProviderDebugPayloads,
				};
				(yield* wait(round.callInput.context.executionCheckpoint?.()));
				let terminal: Pick<Awaited<ReturnType<typeof callTurnModel>>, "response" | "attemptsStarted" | "modelCallId" | "operationId">;
				try {
					terminal = this.recoveredModelResponse
						? {
							response: {
								...this.recoveredModelResponse.response,
								tool_calls: [...this.recoveredModelResponse.pendingToolCalls],
							},
							attemptsStarted: 0,
							modelCallId: this.recoveredModelResponse.modelCallId,
							operationId: this.recoveredModelResponse.modelCallId,
						}
						: (yield* wait(callTurnModel({
							...durableModelInput,
							retry: {
								...modelRetryForRemainingAttempts(runner.config.modelRetry, remainingWorkCountBudget(this.limitState.limits.maxModelCallsPerTurn, this.limitState.modelCalls)),
								checkpoint: round.callInput.context.executionCheckpoint,
							},
							prepareRetryRequest: round.callInput.context.prepareModelRequest ? () => {
								return round.callInput.context.prepareModelRequest?.(round.retryRequestBase) ?? round.retryRequestBase;
							} : undefined,
							noAttemptsMessage: "AINode durable model retry controller did not execute any attempts.",
						})));
				}
				catch (error) {
					if (error instanceof TurnSteerSelectionStaleError)
						return { kind: "rebuild" };
					if (!(error instanceof ModelContextBudgetError) || error.detail.reason !== "history_exceeds_budget")
						throw error;
					// The history no longer fits: compact it, unless this request already followed a compaction.
					const compacted = this.compactedBeforeThisCall ? undefined
						: (yield* wait(runner.compactConversationContext({ callInput: round.callInput, request: round.request, owningActorHistory: round.owningActorHistory, toolResultFollowups: this.toolResultFollowups, limitState: this.limitState })));
					if (compacted?.kind === "stale")
						return { kind: "rebuild" };
					if (compacted?.kind === "compacted") {
						this.applyCompaction(compacted);
						return { kind: "rebuild" };
					}
					return { kind: "return", result: compactionInsufficient(round.callInput, error, compacted?.kind === "failed" ? compacted.reason : undefined) };
				}
				return { kind: "response", response: terminal };
			}
			*afterResponse(terminal: AINodeModelTerminal): TurnPhaseGenerator<TurnPhaseResult<AINodeTurnResult>> {
				const round = this.round;
				this.modelBoundaryOrdinal += 1;
				// A response that lands after this Turn's cancellation token was aborted
				// (pause, interrupt, stop) is a late provider reply: the durable rows
				// already own the truth, so nothing more runs on its behalf.
				if (round.callInput.context.modelCancellation?.aborted) {
					return { kind: "return", result: {
							kind: "failed",
							diagnostics: [
								{
									code: "AI_NODE_TURN_INTERRUPTED",
									message: `The Turn was ${round.callInput.context.modelCancellation.reason ?? "interrupted"} while its model call was in flight; the late response was discarded.`,
								},
							],
							sourceRef: sourceRef(round.callInput),
							modelResponse: terminal.response,
						} };
				}
				round.followedCompaction = this.compactedBeforeThisCall;
				this.compactedBeforeThisCall = false;
				round.batchToolCalls = this.recoveredModelResponse?.response.tool_calls ?? terminal.response.tool_calls ?? [];
				this.recoveredModelResponse = undefined;
				(yield* wait(round.callInput.context.executionCheckpoint?.()));
				const { response, attemptsStarted } = terminal;
				round.responseInput = aiNodeInputForTerminalModelCall(round.callInput, terminal);
				this.limitState.modelCalls += attemptsStarted;
				return { kind: "proceed" };
			}
			*inspect(terminal: AINodeModelTerminal): TurnPhaseGenerator<TurnPhaseResult<AINodeTurnResult> | {
				kind: "tools";
			}> {
				const round = this.round;
				const { response } = terminal;
				if (response.status === "completed") {
					const responseToolCalls = response.tool_calls ?? [];
					const hasAgentSpawn = round.batchToolCalls.some((toolCall) => toolCall.tool_id === AGENT_SPAWN_TOOL_ID);
					const mixedSpawn = hasAgentSpawn && round.batchToolCalls.some(call => call.tool_id !== AGENT_SPAWN_TOOL_ID);
					const mixedCompletion = round.batchToolCalls.length > 1 && round.batchToolCalls.some(call => isFrameworkToolId(call.tool_id));
					// Framework calls and atomic multi-spawn batches are admitted before their separate dispatch paths.
					const batchDenial = !mixedSpawn && !mixedCompletion &&
						((hasAgentSpawn && round.batchToolCalls.length > 1) || round.batchToolCalls.some(call => isFrameworkToolId(call.tool_id)))
						? runner.toolCallDenial(round.batchToolCalls[0]!.tool_id, round.visibleToolIds, round.callableToolIds)
						: undefined;
					if (mixedSpawn || mixedCompletion || batchDenial) {
						if (this.limitState.limits.maxToolInvocationsPerTurn !== null &&
							this.limitState.toolInvocations + responseToolCalls.length > this.limitState.limits.maxToolInvocationsPerTurn) {
							return { kind: "return", result: toolInvocationLimitExceeded(round.responseInput, response, responseToolCalls[0]!, this.limitState) };
						}
						const error: ToolError = batchDenial ?? {
							code: mixedSpawn ? AGENT_SPAWN_MIXED_BATCH_CODE : "ai_node_completion_mixed_batch_invalid",
							message: mixedSpawn
								? AGENT_SPAWN_MIXED_BATCH_MESSAGE
								: "No tool handlers ran. Send one completion or input-request call in its own response, after any ordinary tools have returned.",
							retryable: false,
						};
						const executions = (yield* wait(rejectModelToolCalls({
							service: runner.config.toolInvocationService,
							calls: responseToolCalls.map(toolCall => turnToolCallRequest(runner.toolCallScope(input, round.responseInput), toolCall)),
							rejection: batchDenial ? { deny: error } : { invalid: error },
							beforeNext: input.context.executionCheckpoint,
						})));
						this.limitState.toolInvocations += executions.length;
						for (const [i, execution] of executions.entries())
							this.toolResultFollowups.push(toolResultFollowupFromExecution(responseToolCalls[i]!, execution, {
								modelCallId: round.responseInput.context.modelCallId, responseProviderMetadata: response.provider_metadata,
							}));
						return { kind: "rebuild" };
					}
					round.nonFrameworkCalls = findNonFrameworkToolCalls(response);
					if (round.nonFrameworkCalls.length > 0) {
						this.consecutiveLengthTruncations = 0;
						return { kind: "tools" };
					}
					if (response.stop_reason === "length" && !findFrameworkToolCall(response)) {
						this.consecutiveLengthTruncations += 1;
						if (this.consecutiveLengthTruncations <= 3) {
							this.toolResultFollowups.push(
								markToolResultBatch(
									{
										toolId: AI_NODE_COMPLETE_TOOL_ID,
										ok: false,
										summary: "Previous response was truncated (stop_reason: length).",
										modelText:
											"Error: Your previous response was truncated because it reached the provider's maximum output token limit (stop_reason: length) before completing a tool call. Do not emit the entire long output in one response; split the work into smaller incremental steps (or write a small generator script) and continue.",
									},
									round.responseInput.context.modelCallId,
								),
							);
							return { kind: "rebuild" };
						}
					}
				}
				const interpreted = (yield* wait(runner.interpretAINodeModelResponse(round.responseInput, response, this.limitState, round.request.tools?.map(tool => tool.id) ?? [])));
				if (interpreted.kind === "retry_tool_result") {
					this.toolResultFollowups.push(interpreted.followup);
					this.consecutiveArgumentRetries += 1;
					if (this.consecutiveArgumentRetries >= FRAMEWORK_ARGUMENT_RETRY_LIMIT) {
						return { kind: "return", result: repeatedInvalidArgumentsFailure(round.callInput, response, interpreted.followup, this.consecutiveArgumentRetries) };
					}
					return { kind: "rebuild" };
				}
				this.consecutiveArgumentRetries = 0;
				this.consecutiveLengthTruncations = 0;
				if (interpreted.kind === "failed" && response.error?.code === "provider_context_length") {
					// The provider refused the context: summarise earlier history and retry, unless this call already followed a compaction.
					if (!round.followedCompaction) {
						const compacted = (yield* wait(runner.compactConversationContext({ callInput: round.callInput, request: round.request, owningActorHistory: round.owningActorHistory, toolResultFollowups: this.toolResultFollowups, limitState: this.limitState, afterContextFailure: true })));
						if (compacted.kind === "stale")
							return { kind: "rebuild" };
						if (compacted.kind === "compacted") {
							this.applyCompaction(compacted);
							return { kind: "rebuild" };
						}
					}
					for (const diagnostic of interpreted.diagnostics)
						diagnostic.context_input_tokens = estimateModelRequestInputTokens(round.request);
				}
				return { kind: "return", result: interpreted };
			}
			*runTools(terminal: AINodeModelTerminal): TurnPhaseGenerator<TurnToolsResult<AINodeTurnResult>> {
				const round = this.round;
				const { response } = terminal;
				const siblingAgentSpawns = round.nonFrameworkCalls.filter((toolCall) => toolCall.tool_id === AGENT_SPAWN_TOOL_ID);
				const agentWaits: AINodeAgentResultHandoffWait[] = [];
				if (siblingAgentSpawns.length > 1 &&
					this.limitState.limits.maxToolInvocationsPerTurn !== null &&
					this.limitState.toolInvocations + siblingAgentSpawns.length >
						this.limitState.limits.maxToolInvocationsPerTurn) {
					return { kind: "exit", result: toolInvocationLimitExceeded(round.responseInput, response, siblingAgentSpawns[0]!, this.limitState) };
				}
				let executions: readonly ToolInvocationExecution[] | undefined;
				if (siblingAgentSpawns.length > 1) {
					try {
						executions = (yield* wait(runner.invokeModelToolBatch(round.responseInput, siblingAgentSpawns, round.request.tools?.map(tool => tool.id) ?? [])));
					}
					catch (error) {
						return { kind: "exit", result: {
								kind: "failed",
								diagnostics: [
									{
										code: errorCode(error, "AI_NODE_AGENT_SPAWN_BATCH_INVALID"),
										message: errorMessage(error, "The atomic Agent-spawn batch was rejected before mutation."),
									},
								],
								sourceRef: sourceRef(round.responseInput),
								modelResponse: response,
							} };
					}
				}
				for (const [index, nonFrameworkCall] of round.nonFrameworkCalls.entries()) {
					if (workCountLimitReached(this.limitState.toolInvocations, this.limitState.limits.maxToolInvocationsPerTurn)) {
						return { kind: "exit", result: toolInvocationLimitExceeded(round.responseInput, response, nonFrameworkCall, this.limitState) };
					}
					const denial = runner.toolCallDenial(nonFrameworkCall.tool_id, round.visibleToolIds, round.callableToolIds);
					const execution = denial
						? (yield* wait(runner.denyTool(round.responseInput, nonFrameworkCall, denial)))
						: executions?.[index] ?? (yield* wait(runner.invokeModelTool(round.responseInput, nonFrameworkCall, round.request.tools?.map(tool => tool.id) ?? [])));
					this.limitState.toolInvocations += 1;
					const waitingAgent = waitingAgentFromAgentSpawnExecution(round.responseInput, response, nonFrameworkCall, execution);
					if (waitingAgent?.kind === "failed")
						return { kind: "exit", result: waitingAgent };
					if (waitingAgent?.kind === "waiting_agent") {
						agentWaits.push(agentWaitFromWaitingAgent(waitingAgent));
						continue;
					}
					const loadedSkillFragment = loadedSkillFragmentFromExecution(round.responseInput, nonFrameworkCall, execution);
					if (loadedSkillFragment) {
						this.loadedSkillFragments.push(loadedSkillFragment);
					}
					this.toolResultFollowups.push(toolResultFollowupFromExecution(nonFrameworkCall, execution, {
						modelCallId: round.responseInput.context.modelCallId,
						omitModelText: loadedSkillFragment !== undefined,
						responseProviderMetadata: response.provider_metadata,
					}));
				}
				if (agentWaits.length > 0) {
					return { kind: "exit", result: waitingAgentResultFromAgentWaits(round.responseInput, response, agentWaits) };
				}
				return { kind: "continue" };
			}
		}
		return new NodeTurnOwner();
	}

	private async loadOwningActorHistory(
		input: AINodeTurnInput,
	): Promise<OwningActorHistoryItem[]> {
		return input.context.owningActorHistory
			? [...input.context.owningActorHistory]
			: [];
	}

	/**
	 * The start of a visit, before its first model call. When this visit's node tasks differ from the stored ones
	 * (a new or changed Graph), what came before is compacted under the old block and the new block takes its
	 * place at the start of the conversation; with little history it simply moves behind the new block. Otherwise
	 * a conversation that already holds `visit_compact_percent` of the window is compacted, so a long-lived
	 * Teammate does not carry its whole history into every visit. Returns undefined when the request stands.
	 */
	private async startVisit(
		input: AINodeTurnInput,
		request: ModelRequest,
		owningActorHistory: readonly OwningActorHistoryItem[],
		toolResultFollowups: readonly ToolResultFollowupSnapshot[],
		limitState: AINodeTurnLimitState,
	): Promise<CompactionOutcome | { kind: "node_tasks_stored" } | undefined> {
		const nodeTasks = input.context.pendingNodeTasks?.();
		const due = (threshold: "visit" | "none") => {
			if (!input.context.persistContextCheckpoint) return false;
			const selected = this.config.persistence.resolveModelSelection?.(request) ?? request;
			const limits = selected.limits ?? resolveModelLimits(selected.model, this.config.modelLimits);
			const compactAt = modelCompactionThreshold(limits, selected.inference?.max_tokens);
			if (!compactionWorthwhile(selected, compactAt, this.config.imageResolver?.imageMissing)) return false;
			if (threshold === "none") return true;
			const projected = projectedContextTokens({
				ledger: input.context.readContextLedger?.(),
				modelId: selected.model.model_id,
				addedTokens: 0,
				fullEstimateTokens: estimateModelRequestInputTokens(selected, this.config.imageResolver?.imageMissing),
			});
			return projected.tokens >= modelVisitCompactionThreshold(limits, selected.inference?.max_tokens);
		};
		if (nodeTasks) {
			const compacted = due("none")
				? await this.compactConversationContext({ callInput: input, request, owningActorHistory, toolResultFollowups, limitState })
				: undefined;
			if (compacted?.kind === "stale") return compacted;
			nodeTasks.commit();
			return compacted?.kind === "compacted" ? compacted : { kind: "node_tasks_stored" };
		}
		if (!due("visit")) return undefined;
		const compacted = await this.compactConversationContext({ callInput: input, request, owningActorHistory, toolResultFollowups, limitState });
		// A visit-start compaction that cannot run leaves the request as it is; the ordinary checks still apply.
		return compacted.kind === "failed" ? undefined : compacted;
	}

	/** Missing durable evidence stays unread, including callers without a storage visibility reader. */
	private unseenToolResults(input: AINodeTurnInput, request: ModelRequest): ModelInputItem[] {
		const history = request.input.filter(item => item.layer === "owning_actor_history");
		return input.context.readUnseenToolResultItems?.(history)
			?? history.filter(item => item.kind === "tool_result" || item.tool_result);
	}

	/** Compaction is due when the context the model will hold reaches the model's compact ratio. */
	private contextCompactionDue(
		input: AINodeTurnInput,
		built: ModelRequest,
	): boolean {
		if (!input.context.persistContextCheckpoint) return false;
		// Decide against the model that will actually be called (conversation overrides apply at dispatch).
		const request = this.config.persistence.resolveModelSelection?.(built) ?? built;
		const limits = request.limits ?? resolveModelLimits(request.model, this.config.modelLimits);
		// Compaction only removes history; when the fixed parts alone cannot fit the window the
		// budget check must refuse the call instead of spending a compaction call first.
		const fixed = estimateModelRequestFixedParts(request, { imageMissing: this.config.imageResolver?.imageMissing });
		if (fixed.total_tokens > modelInputTokenBudget(limits, request.inference?.max_tokens)) return false;
		const projected = projectedContextTokens({
			ledger: input.context.readContextLedger?.(),
			modelId: request.model.model_id,
			addedTokens: this.unseenToolResults(input, request).reduce((sum, item) => {
				const source = contextToolResultSource(item);
				return sum + (source ? estimateContextItemTokensForFollowup(source) : estimateContextItemTokens(item, this.config.imageResolver?.imageMissing));
			}, 0),
			fullEstimateTokens: estimateModelRequestInputTokens(request, this.config.imageResolver?.imageMissing),
		});
		const threshold = modelCompactionThreshold(limits, request.inference?.max_tokens);
		return projected.tokens >= threshold && compactionWorthwhile(request, threshold, this.config.imageResolver?.imageMissing);
	}

	/**
	 * Summarise this node conversation's history into one persisted checkpoint. The request is the normal next
	 * request plus a final checkpoint instruction, so the provider serves most of it from its cache. When that
	 * does not fit (or the provider just refused the normal request), the newest step — the latest ModelCall's
	 * response and tool results — is left out of it and stays verbatim instead. Also kept verbatim after the
	 * checkpoint: this visit's opening line and message, the latest user message, every tool result without a
	 * successful ordinary input receipt, and the latest earlier result when it fits a tenth of the input budget. The node
	 * tasks are not history and are never summarised.
	 */
	private async compactConversationContext(input: {
		callInput: AINodeTurnInput;
		request: ModelRequest;
		owningActorHistory: readonly OwningActorHistoryItem[];
		toolResultFollowups: readonly ToolResultFollowupSnapshot[];
		limitState: AINodeTurnLimitState;
		afterContextFailure?: boolean;
	}): Promise<CompactionOutcome> {
		const persist = input.callInput.context.persistContextCheckpoint;
		if (!persist) return { kind: "failed", reason: "this conversation cannot store a checkpoint" };
		if (workCountLimitReached(input.limitState.modelCalls, input.limitState.limits.maxModelCallsPerTurn)) {
			return { kind: "failed", reason: "the Turn has used all of its model calls" };
		}
		const unseen = new Set(this.unseenToolResults(input.callInput, input.request));
		const keepIds = new Set([...unseen].flatMap(contextItemIds));
		const latestBatch = input.toolResultFollowups.filter(followup => [followup.resultItemId, followup.toolCallId, followup.toolInvocationId].some(id => id && keepIds.has(id)));
		const historyItems = input.request.input.filter((item) => item.layer === "owning_actor_history");
		// The latest user message (guidance or correction) stays verbatim, like the latest tool batch.
		const lastUser = historyItems.findLast((item) => item.role_hint === "user" && !item.tool_result && !contextItemIsKeptHistory(item));
		if (lastUser?.provenance?.ref) keepIds.add(lastUser.provenance.ref);
		// So does every Guide this call applies (all of them, not only the newest) and this visit's frame and message.
		for (const item of historyItems) if ((contextItemIsCurrentVisit(item) || contextItemIsRequired(item)) && item.provenance?.ref) keepIds.add(item.provenance.ref);
		const limits = input.request.limits ?? resolveModelLimits(input.request.model, this.config.modelLimits);
		// Task results have no Conversation position. Only the latest earlier result stays, and only when it fits a
		// tenth of the input budget; the checkpoint covers every other one.
		const results = input.callInput.context.readResultHandoffs?.()
			?? historyItems.filter(contextItemIsResultHandoff).flatMap((item) => item.provenance?.ref ? [{ id: item.provenance.ref, tokens: estimateContextItemTokens(item, this.config.imageResolver?.imageMissing) }] : []);
		const latestResult = results.at(-1);
		const keptResultIds = new Set(latestResult && latestResult.tokens <= Math.floor(modelInputTokenBudget(limits) / 10) ? [latestResult.id] : []);
		const keptResults = new Set(historyItems.filter((item) => contextItemIsResultHandoff(item) && keptResultIds.has(item.provenance?.ref ?? "")));
		const calibration = (model: ModelRequest["model"]) => ledgerCalibrationFor(input.callInput.context.readContextLedger?.(), model);
		const selected = selectContextCompactionRequest({
			request: input.request,
			latestResponseIds: input.callInput.context.readLatestResponseIds?.() ?? new Set(),
			afterContextFailure: input.afterContextFailure === true,
			fits: (candidate) => requestFitsBudget(this.config.persistence.resolveModelSelection?.(candidate) ?? candidate, calibration, this.config.imageResolver?.imageMissing),
		});
		if (selected.kind === "failed") return selected;
		const { compactionRequest, leftOut } = selected;
		for (const item of leftOut) for (const id of contextItemIds(item)) keepIds.add(id);
		const coveredResultIds = results.flatMap((result) => keptResultIds.has(result.id) ? [] : [result.id]);
		const summarised = historyItems.filter((item) =>
			item !== lastUser && !keptResults.has(item) && !leftOut.has(item) && !contextItemIsCurrentVisit(item) && !contextItemIsRequired(item) &&
			!unseen.has(item) && !contextItemIds(item).some(id => keepIds.has(id)));
		if (summarised.length === 0) return { kind: "failed", reason: "there is no earlier history to summarise" };
		const keptHistory = input.owningActorHistory.filter((entry) => entry.itemId !== undefined && keepIds.has(entry.itemId));
		const compactionModelCallId = `${input.callInput.context.modelCallId ?? "ai_node"}_context_compaction`;
		const execution = {
			model_call_id: compactionModelCallId,
			operation_id: compactionModelCallId,
			session_id: input.callInput.context.sessionId,
			owner_actor_id: input.callInput.context.actorId,
		};
		let terminal: Awaited<ReturnType<typeof callTurnModel>>;
		try { terminal = await callTurnModel({
			request: compactionRequest,
			prepareRequest: (request: ModelRequest) => fitModelRequestToBudget(request, { ...calibration(request.model), imageMissing: this.config.imageResolver?.imageMissing }),
			adapter: input.callInput.node.teammate_ref ? this.config.teammateAdapter ?? this.config.adapter : this.config.adapter,
			persistence: this.config.persistence,
			imageResolver: this.config.imageResolver,
			execution,
			sink: this.config.modelStreamSink,
			cancellation: input.callInput.context.modelCancellation,
			persistProviderDebugPayloads: this.config.persistProviderDebugPayloads,
			retry: { ...modelRetryForRemainingAttempts(this.config.modelRetry,
				remainingWorkCountBudget(input.limitState.limits.maxModelCallsPerTurn, input.limitState.modelCalls)),
				checkpoint: input.callInput.context.executionCheckpoint },
			noAttemptsMessage: "AINode durable model retry controller did not execute any attempts.",
		}); } catch (error) {
			// A Guide that arrived meanwhile makes the next request rebuild; compaction is checked again then.
			return mapTurnCompactionError(error, true);
		}
		input.limitState.modelCalls += terminal.attemptsStarted;
		const checkpointResponse = readTurnCompactionResponse(terminal.response,
			(response) => `the compaction call ended ${response.status}${response.error?.message ? `: ${response.error.message}` : ""}`);
		if (checkpointResponse.kind === "failed") return checkpointResponse;
		const { checkpointText } = checkpointResponse;
		const modelCallId = terminal.modelCallId ?? compactionModelCallId;
		const sourceItemIds = summarised.flatMap((item) => item.provenance?.ref
			? [item.provenance.ref]
			: [item.tool_result?.toolInvocationId ?? item.tool_result?.toolCallId].filter((id): id is string => Boolean(id)));
		const checkpoint = persist({
			checkpointText, modelCallId,
			sourceItemIds: sourceItemIds.length ? sourceItemIds : [compactionModelCallId],
			sourceTokens: summarised.reduce((sum, item) => sum + estimateContextItemTokens(item, this.config.imageResolver?.imageMissing), 0),
			retainedItemIds: [...keepIds],
			coveredResultIds,
		});
		return { kind: "compacted", history: [checkpoint, ...keptHistory], followups: [...latestBatch] };
	}

	private async interpretAINodeModelResponse(
		input: AINodeTurnInput,
		response: ModelResponse,
		limitState: AINodeTurnLimitState,
		listedToolIds: readonly string[],
	): Promise<AINodeTurnLoopResult> {
		const baseSource = sourceRef(input);
		if (response.status !== "completed") {
			return {
				kind: "failed",
				diagnostics: [
					{
						code: response.error?.code === "provider_context_length" ? "AI_NODE_CONTEXT_LIMIT_EXCEEDED" : "MODEL_CALL_FAILED",
						message:
							response.error?.message ??
							`Model call ended with status ${response.status}.`,
					},
				],
				sourceRef: baseSource,
				modelResponse: response,
			};
		}

		const frameworkCall = findFrameworkToolCall(response);

		if (frameworkCall?.tool_id === AI_NODE_COMPLETE_TOOL_ID) {
			const completeCall = frameworkCall;
			if (workCountLimitReached(limitState.toolInvocations, limitState.limits.maxToolInvocationsPerTurn)) {
				return toolInvocationLimitExceeded(
					input,
					response,
					completeCall,
					limitState,
				);
			}
			// `data` is checked against the node's data_schema before the completion is
			// accepted; a mismatch goes back to the model as a correctable tool error.
			const schemaViolation = aiNodeDataSchemaViolation(
				input.node.config.data_schema,
				completeCall.arguments_json,
			);
			const execution = schemaViolation
				? await this.denyTool(input, completeCall, {
						code: "tool_input_invalid",
						message: schemaViolation,
						retryable: false,
					})
				: await this.invokeModelTool(input, completeCall, listedToolIds);
			limitState.toolInvocations += 1;
			if (execution.result.ok) {
				const completed = aiNodeResultFromToolStructured(execution.result.structured);
				if (completed) {
					return {
						kind: "completed",
						resultText: completed.text,
						result: completed,
						sourceRef: sourceRef(input, completeCall, execution),
						modelResponse: response,
					};
				}
			}
			return frameworkToolFailure(input, response, completeCall, execution, {
				code:
					execution.result.error?.code ?? "AI_NODE_COMPLETE_INVALID_ARGUMENTS",
				message:
					execution.result.error?.message ??
					"tool:ai_node.complete requires non-empty text.",
				path: "text",
			});
		}

		if (frameworkCall?.tool_id === AI_NODE_FAIL_TOOL_ID) {
			const failCall = frameworkCall;
			if (workCountLimitReached(limitState.toolInvocations, limitState.limits.maxToolInvocationsPerTurn)) {
				return toolInvocationLimitExceeded(
					input,
					response,
					failCall,
					limitState,
				);
			}
			const execution = await this.invokeModelTool(input, failCall, listedToolIds);
			limitState.toolInvocations += 1;
			const reason =
				frameworkStringResult(execution.result, "ai_node.fail", "reason") ??
				execution.result.error?.message ??
				"AINode failed by model request.";
			return frameworkToolFailure(input, response, failCall, execution, {
				code: execution.result.ok
					? "AI_NODE_FAIL_CALLED"
					: (execution.result.error?.code ?? "AI_NODE_FAIL_INVALID_ARGUMENTS"),
				message: reason,
				path: "reason",
			});
		}

		if (frameworkCall?.tool_id === USER_INPUT_REQUEST_TOOL_ID) {
			return this.handleUserInputRequestToolCall(
				input,
				response,
				frameworkCall,
				limitState,
				listedToolIds,
			);
		}
		if (response.stop_reason === "length") {
			return {
				kind: "failed",
				diagnostics: [
					{
						code: "AI_NODE_OUTPUT_TRUNCATED",
						message:
							"Model output hit the provider maximum output token limit (stop_reason: length) repeatedly without completing a tool call.",
					},
				],
				sourceRef: baseSource,
				modelResponse: response,
			};
		}
		const assistantText = modelFinalText(response);
		if (assistantText) {
			return {
				kind: "waiting_interaction",
				assistantText,
				sourceRef: baseSource,
				modelResponse: response,
			};
		}

		return {
			kind: "failed",
			diagnostics: [
				{
					code: "AI_NODE_PROTOCOL_INVALID",
					message:
						"AINode completed without tool:ai_node.complete, tool:ai_node.fail, or tool:user.input_request.",
				},
			],
			sourceRef: baseSource,
			modelResponse: response,
		};
	}

	private toolCallScope(input: AINodeTurnInput, provenanceInput = input, listedToolIds?: readonly string[]): TurnToolCallScope {
		return {
			service: this.config.toolInvocationService,
			surface: "ai_node_tool_call",
			visible_tool_ids: listedToolIds,
			get provenance() { return toolProvenance(provenanceInput); },
			get effectivePolicy() { return input.context.effectivePolicy; },
			get cancellation() { return input.context.toolCancellation; },
		};
	}

	private async invokeModelTool(
		input: AINodeTurnInput,
		toolCall: ModelToolCall,
		listedToolIds: readonly string[],
	): Promise<ToolInvocationExecution> {
		await input.context.executionCheckpoint?.();
		const denied = toolCallArgumentDenial(
			toolCall,
			this.config.toolInvocationService.getSpec(toolCall.tool_id),
			{
				effectivePolicy: input.context.effectivePolicy,
				surface: "model_tool_call",
				flowRunId: input.context.flowRunId,
				nodeRunId: input.context.nodeRunId,
				graphNodeId: input.context.graphNodeId,
				actorId: input.context.actorId,
				conversationId: input.context.conversationId,
				turnId: input.context.turnId,
				modelCallId: input.context.modelCallId,
				operationId: input.context.operationId,
			},
		);
		if (denied) return this.denyTool(input, toolCall, denied);
		try {
			return await invokeTurnToolCall(this.toolCallScope(input, input, listedToolIds), toolCall);
		} finally {
			await input.context.executionCheckpoint?.();
		}
	}

	private async invokeModelToolBatch(
		input: AINodeTurnInput,
		toolCalls: readonly ModelToolCall[],
		listedToolIds: readonly string[],
	): Promise<readonly ToolInvocationExecution[]> {
		await input.context.executionCheckpoint?.();
		try {
			return await invokeTurnSpawnBatch({ service: this.config.toolInvocationService }, () =>
				toolCalls.map(toolCall => turnToolCallRequest(this.toolCallScope(input, input, listedToolIds), toolCall)),
			);
		} finally {
			await input.context.executionCheckpoint?.();
		}
	}

	private async handleUserInputRequestToolCall(
		input: AINodeTurnInput,
		response: ModelResponse,
		toolCall: ModelToolCall,
		limitState: AINodeTurnLimitState,
		listedToolIds: readonly string[],
	): Promise<AINodeTurnLoopResult> {
		if (workCountLimitReached(limitState.toolInvocations, limitState.limits.maxToolInvocationsPerTurn)) {
			return toolInvocationLimitExceeded(input, response, toolCall, limitState);
		}
		const execution = await this.invokeModelTool(input, toolCall, listedToolIds);
		limitState.toolInvocations += 1;
		if (!execution.result.ok) {
			return frameworkToolFailure(input, response, toolCall, execution, {
				code: execution.result.error?.code ?? "AI_NODE_INPUT_REQUEST_INVALID",
				message:
					execution.result.error?.message ??
					"tool:user.input_request requires a non-empty prompt.",
				path: "prompt",
			});
		}

		const prompt = frameworkStringResult(
			execution.result,
			"user.input_request",
			"prompt",
		);
		if (!prompt) {
			return toolCallFailed(input, response, toolCall, execution, {
				code: "AI_NODE_INPUT_REQUEST_INVALID",
				message: "tool:user.input_request requires a non-empty prompt.",
				path: "prompt",
			});
		}
		const answerLabel = frameworkStringResult(
			execution.result,
			"user.input_request",
			"answer_label",
		);
		const inputRequestId = execution.tool_invocation_id;
		return {
			kind: "waiting_input",
			inputRequestId,
			prompt,
			answerLabel,
			sourceRef: {
				...sourceRef(input, toolCall, execution),
				input_request_id: inputRequestId,
			},
			modelResponse: response,
		};
	}

	private toolCallDenial(toolId: string, visibleToolIds: ReadonlySet<string>, callableToolIds: ReadonlySet<string>): ToolError | undefined {
		const roleDenial = roleToolDenial(toolId, "ordinary");
		if (roleDenial) return roleDenial;
		if (!visibleToolIds.has(toolId)) return toolNotVisibleError(toolId, [...visibleToolIds]);
		// A Teammate node lists all of its Teammate's tools, even ones this node cannot call.
		if (!callableToolIds.has(toolId)) return {
			code: "tool_not_allowed_in_node",
			message: `This node does not allow ${toolId}; it may call only ${[...callableToolIds].sort().join(", ")}. Resubmit the calls with those tools.`,
			retryable: false,
		};
	}

	private async denyTool(
		input: AINodeTurnInput,
		toolCall: ModelToolCall,
		deny: ToolError,
	): Promise<ToolInvocationExecution> {
		await input.context.executionCheckpoint?.();
		try {
			return await refuseTurnToolCall(this.toolCallScope(input), toolCall, () => ({ deny }), { withCancellation: false });
		} finally {
			await input.context.executionCheckpoint?.();
		}
	}
}

function actorDefinitionText(actor: AINodeTurnInput["context"]["actorDefinition"]): string | undefined {
	return typeof actor?.text === "string" ? actor.text : actor?.text?.join("\n");
}

function buildAINodeModelRequest(
	config: AINodeTurnRunnerConfig,
	input: AINodeTurnInput,
	owningActorHistory: readonly OwningActorHistoryItem[],
	toolResultFollowups: readonly ToolResultFollowupSnapshot[],
	loadedSkillFragments: readonly LoadedSkillFragmentSnapshot[],
	suppliedProjectContext?: { text: string; title?: string },
) {
	// The conversation keeps opening with the versions it was given; later changes come as messages in its history.
	const baseline = input.context.readContextBaseline?.();
	const defaultActorKind = input.node.teammate_ref
		? "teammate"
		: "ordinary_agent";
	const configuredActor = input.context.actorDefinition;
	const configuredText = baseline ? baseline.definition : actorDefinitionText(configuredActor);
	// A Teammate is the same in every Turn of its conversation; a node without one is the agent of that node.
	const role = input.node.teammate_ref
		? TEAMMATE_IDENTITY_PROMPT({ name: configuredActor?.displayName ?? input.node.teammate_ref.teammateId, definition: configuredText })
		: AI_NODE_AGENT_IDENTITY_PROMPT({ graphNodeId: input.context.graphNodeId, nodeLabel: input.node.label });
	const actorDefinition = {
		...configuredActor,
		actorKind: configuredActor?.actorKind ?? defaultActorKind,
		title: role.title,
		text: role.text,
	};
	const actorKind = actorDefinition.actorKind ?? defaultActorKind;

	const requestModel = input.context.model ?? (input.node.teammate_ref ? config.teammateModel ?? config.model : config.model);
	const abilityScope = {
		nodeKind: "AINode" as const,
		actorKind,
		flowRunId: input.context.flowRunId,
		nodeRunId: input.context.nodeRunId,
		graphNodeId: input.context.graphNodeId,
		actorId: input.context.actorId,
		conversationId: input.context.conversationId,
		turnId: input.context.turnId,
		modelCallId: input.context.modelCallId,
		toolCatalog: {
			specs: toolCatalogSpecsFromInvocationService(
				config.toolInvocationService.listSpecs(),
			),
		},
		skillCandidates: config.toolInvocationService.getSpec(SKILL_LOAD_TOOL_ID)
			? input.context.skillCandidates
			: undefined,
	};
	// The tools this node may call, when its ability_request narrows the default ones the request lists. Nothing in
	// the request says so; a call outside them is refused.
	const callableToolIds = input.context.toolListPolicy
		? buildPolicyFilteredAbilityLayer({ ...abilityScope, model: requestModel, effectivePolicy: input.context.effectivePolicy }).visible.toolIds
		: undefined;
	const { request } = buildStaticAINodeModelRequest({
		model: requestModel,
		limits: resolveModelLimits(requestModel, config.modelLimits),
		inference: input.context.inference ?? (input.node.teammate_ref ? config.teammateInference : config.inference),
		requestProvenance: {
			session_id: input.context.sessionId,
			conversation_id: input.context.conversationId,
			turn_id: input.context.turnId,
			flow_run_id: input.context.flowRunId,
			node_run_id: input.context.nodeRunId,
			graph_version_id: input.context.graphVersionId,
			graph_node_id: input.context.graphNodeId,
			actor_id: input.context.actorId,
		},
		baseInstructions: config.baseInstructions ?? NIMBLINGS_BASE_PROMPT,
		recording: requestMatchKeyRecording(config.recordingRequestMatchKey?.(input)),
		actorDefinition,
		teammateCatalog: input.node.teammate_ref && input.context.listsTeammatePeers !== false
			? (baseline ? baseline.teammates : input.context.teammateCatalog) : undefined,
		sessionProjectContext: baseline ? baseline.project : config.sessionProjectContext ?? suppliedProjectContext?.text,
		sessionProjectContextTitle: suppliedProjectContext?.title,
		sessionProjectRoot: config.projectRoot,
		...(input.context.continuesVisit ? {} : { visit: {
			graphNodeId: input.context.graphNodeId,
			nodeLabel: input.node.label,
			...(input.context.continuedFrom ? { continuedFrom: input.context.continuedFrom } : {}),
			...(input.context.subgraphVisit ? { subgraphVisit: input.context.subgraphVisit } : {}),
			...(input.context.onDemandTask ? { onDemandTask: input.context.onDemandTask } : {}),
		} }),
		...(input.context.nodeTasks ? { nodeTasks: input.context.nodeTasks } : {}),
		// This visit message is the Turn input; child results follow their native tool calls.
		owningActorHistory,
		toolResultFollowups:
			toolResultFollowups.length > 0 ? toolResultFollowups : undefined,
		loadedSkillFragments:
			loadedSkillFragments.length > 0 ? loadedSkillFragments : undefined,
		abilities: {
			...abilityScope,
			effectivePolicy: input.context.toolListPolicy ?? input.context.effectivePolicy,
		},
		output: {},
	});
	return callableToolIds ? { request, callableToolIds: new Set(callableToolIds) } : { request };
}

type CompactionOutcome =
	| { kind: "compacted"; history: OwningActorHistoryItem[]; followups: ToolResultFollowupSnapshot[] }
	| { kind: "stale" }
	| { kind: "failed"; reason: string };

/** The history does not fit even right after a compaction (or none could be made): the Turn stops here. */
function compactionInsufficient(input: AINodeTurnInput, error: ModelContextBudgetError, reason?: string): AINodeTurnResult {
	return {
		kind: "failed",
		diagnostics: [{
			code: "AI_NODE_CONTEXT_COMPACTION_INSUFFICIENT",
			message: `The conversation does not fit the model's input budget (about ${error.detail.estimated_input_tokens} of ${error.detail.budget_tokens} tokens) and compacting its history did not make it fit${reason ? `: ${withoutClosingPeriod(reason)}` : ""}. History is never dropped silently; shorten this visit's message or results, or use a model with a larger context.`,
			detail: error.detail,
		}],
		sourceRef: sourceRef(input),
	};
}

function requestMatchKeyRecording(
	requestMatchKey: string | undefined,
): { request_match_key: string } | undefined {
	if (!requestMatchKey) return undefined;
	return { request_match_key: requestMatchKey };
}

function aiNodeInputForModelCall(
	input: AINodeTurnInput,
	nonFrameworkDispatches: number,
): AINodeTurnInput {
	if (nonFrameworkDispatches === 0) return input;
	return {
		...input,
		context: {
			...input.context,
			modelCallId: suffixId(
				input.context.modelCallId,
				`tool_${nonFrameworkDispatches}`,
			),
			operationId: suffixId(
				input.context.operationId,
				`tool_${nonFrameworkDispatches}`,
			),
		},
	};
}

function aiNodeInputForTerminalModelCall(
	input: AINodeTurnInput,
	terminal: { modelCallId?: string; operationId?: string },
): AINodeTurnInput {
	const modelCallId = terminal.modelCallId ?? input.context.modelCallId;
	const operationId = terminal.operationId ?? input.context.operationId;
	if (
		modelCallId === input.context.modelCallId &&
		operationId === input.context.operationId
	) {
		return input;
	}
	return {
		...input,
		context: {
			...input.context,
			modelCallId,
			operationId,
		},
	};
}

function suffixId(
	value: string | undefined,
	suffix: string,
): string | undefined {
	return value ? `${value}_${suffix}` : undefined;
}

function modelRetryForRemainingAttempts(
	retry: ModelRetryExecutionOptions | undefined,
	remainingAttempts: number | undefined,
): ModelRetryExecutionOptions {
	if (remainingAttempts === undefined) return retry ?? {};
	const maxAttempts = Math.max(1, Math.floor(remainingAttempts));
	return {
		...retry,
		policy: {
			...retry?.policy,
			max_attempts: capModelRetryAttempts(retry?.policy, maxAttempts),
		},
	};
}

function resolveAINodeTurnRuntimeLimits(
	limits: Partial<AINodeTurnRuntimeLimits> | undefined,
): AINodeTurnRuntimeLimits {
	return {
		maxModelCallsPerTurn: resolveWorkCountLimit(
			limits?.maxModelCallsPerTurn,
			DEFAULT_AI_NODE_TURN_RUNTIME_LIMITS.maxModelCallsPerTurn,
		),
		maxToolInvocationsPerTurn: resolveWorkCountLimit(
			limits?.maxToolInvocationsPerTurn,
			DEFAULT_AI_NODE_TURN_RUNTIME_LIMITS.maxToolInvocationsPerTurn,
		),
	};
}

/** Consecutive correctable framework-argument errors tolerated in one Turn before the Turn fails. */
const FRAMEWORK_ARGUMENT_RETRY_LIMIT = 3;

function repeatedInvalidArgumentsFailure(
	input: AINodeTurnInput,
	response: ModelResponse,
	followup: ToolResultFollowupSnapshot,
	attempts: number,
): AINodeTurnResult {
	const reason = followup.summary ?? "invalid arguments";
	return {
		kind: "failed",
		diagnostics: [
			{
				code: "AI_NODE_TOOL_ARGUMENTS_INVALID_REPEATED",
				message: `${followup.toolId} was called with invalid arguments ${attempts} times in a row; the last error was: ${reason}`,
				path: followup.toolId,
			},
		],
		sourceRef: { ...sourceRef(input), tool_id: followup.toolId, tool_call_id: followup.toolCallId },
		modelResponse: response,
	};
}

function modelCallLimitExceeded(
	input: AINodeTurnInput,
	state: AINodeTurnLimitState,
): AINodeTurnResult {
	return {
		kind: "failed",
		diagnostics: [
			{
				code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED",
				message: `AINode exceeded maxModelCallsPerTurn=${state.limits.maxModelCallsPerTurn}.`,
				path: "runtime_limits.max_model_calls_per_turn",
			},
		],
		sourceRef: sourceRef(input),
	};
}

function toolInvocationLimitExceeded(
	input: AINodeTurnInput,
	response: ModelResponse,
	toolCall: ModelToolCall,
	state: AINodeTurnLimitState,
): AINodeTurnResult {
	return {
		kind: "failed",
		diagnostics: [
			{
				code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED",
				message: `AINode exceeded maxToolInvocationsPerTurn=${state.limits.maxToolInvocationsPerTurn}.`,
				path: "runtime_limits.max_tool_invocations_per_turn",
			},
		],
		sourceRef: sourceRef(input, toolCall),
		modelResponse: response,
	};
}

function canCorrectFrameworkArguments(
	code: string | undefined,
): boolean {
	return (
		code === "tool_input_schema_invalid" ||
		code === "tool_input_invalid" ||
		code === "provider_tool_arguments_malformed"
	);
}

export function toolCatalogSpecsFromInvocationService(
	specs: readonly ToolSpec[],
): ModelToolSpec[] {
	// Framework tools are added by the ability layer per request kind; the Flow
	// variable readers are the one framework pair the AINode calls like an
	// ordinary tool, so they stay in the catalog and the ability layer decides
	// whether this request is an AINode inside a Flow.
	return specs
		.filter(
			(spec) =>
				(spec.kind !== "framework" || isFlowRunVariableToolId(spec.tool_id)) &&
				spec.tool_id !== SKILL_LOAD_TOOL_ID,
		)
		.map((spec) => ({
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
		}));
}

function toolResultFollowupFromInputResponse(
	response: AINodeInputResponseContext,
): ToolResultFollowupSnapshot {
	const structured: Record<string, string> = {
		kind: "user.input_response",
		input_request_id: response.inputRequestId,
		answer_text: response.answerText,
	};
	if (response.responseMessageId)
		structured.response_message_id = response.responseMessageId;
	if (response.requestMessageId)
		structured.request_message_id = response.requestMessageId;
	if (response.toolInvocationId)
		structured.tool_invocation_id = response.toolInvocationId;
	if (response.prompt) structured.prompt = response.prompt;
	if (response.answerLabel) structured.answer_label = response.answerLabel;
	if (response.requestModelCallId)
		structured.request_model_call_id = response.requestModelCallId;

	return markToolResultBatch({
		toolCallId: response.modelToolCallId,
		toolId: USER_INPUT_REQUEST_TOOL_ID,
		ok: true,
		summary: "User answered required input.",
		modelText: response.answerText,
		structured,
	}, response.requestModelCallId);
}

function toolResultFollowupFromExecution(
	toolCall: ModelToolCall,
	execution: ToolInvocationExecution,
	options: {
		modelCallId?: string;
		omitModelText?: boolean;
		responseProviderMetadata?: ModelResponse["provider_metadata"];
	} = {},
): ToolResultFollowupSnapshot {
	return markToolResultBatch({
		toolCallId: toolCall.tool_call_id,
		toolId: toolCall.tool_id,
		ok: execution.result.ok,
		summary: execution.result.summary,
		modelText: options.omitModelText ? undefined : execution.result.modelText,
		structured: execution.result.structured,
		contentRefs: execution.result.contentRefs,
		...(execution.result.images?.length ? { images: execution.result.images, toolInvocationId: execution.tool_invocation_id } : {}),
		toolArguments: toolCall.arguments_json,
		providerMetadata: mergeToolResultProviderMetadata(
			toolCall.provider_metadata,
			options.responseProviderMetadata,
		),
	}, options.modelCallId, Date.now());
}

function mergeToolResultProviderMetadata(
	toolCallMetadata: ModelToolCall["provider_metadata"],
	responseMetadata: ModelResponse["provider_metadata"],
): ToolResultFollowupSnapshot["providerMetadata"] {
	const metadata = {
		...(responseMetadata ?? {}),
		...(toolCallMetadata ?? {}),
	};
	return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function loadedSkillFragmentFromExecution(
	input: AINodeTurnInput,
	toolCall: ModelToolCall,
	execution: ToolInvocationExecution,
): LoadedSkillFragmentSnapshot | undefined {
	if (toolCall.tool_id !== SKILL_LOAD_TOOL_ID || !execution.result.ok) {
		return undefined;
	}
	const structured = structuredRecord(execution.result.structured);
	if (structured?.kind !== "skill.loaded") return undefined;
	const name = stringField(structured, "name");
	const contentHash = stringField(structured, "content_hash");
	const skillRevisionId = stringField(structured, "skill_revision_id");
	const text = execution.result.modelText;
	if (!name || !contentHash || !skillRevisionId || !text) return undefined;
	return {
		name,
		content_hash: contentHash,
		title: LOADED_SKILL_PROMPT({ name, text: "" }).title,
		text,
		skill_revision_id: skillRevisionId,
		loaded_at: input.context.now(),
		provenance: {
			actor_id: input.context.actorId,
			conversation_id: input.context.conversationId,
			turn_id: input.context.turnId,
			flow_run_id: input.context.flowRunId,
			node_run_id: input.context.nodeRunId,
			tool_invocation_id: execution.tool_invocation_id,
		},
	};
}

function waitingAgentFromAgentSpawnExecution(
	input: AINodeTurnInput,
	response: ModelResponse,
	toolCall: ModelToolCall,
	execution: ToolInvocationExecution,
): AINodeTurnResult | undefined {
	if (toolCall.tool_id !== AGENT_SPAWN_TOOL_ID || !execution.result.ok) {
		return undefined;
	}
	const structured = structuredRecord(execution.result.structured);
	if (structured?.kind !== "agent.spawned") {
		return invalidAgentSpawnResult(input, response, toolCall, execution);
	}
	const parentActorId = input.context.actorId;
	const parentConversationId = input.context.conversationId;
	const parentTurnId = input.context.turnId;
	if (!parentActorId || !parentConversationId || !parentTurnId) {
		return invalidAgentSpawnResult(input, response, toolCall, execution, {
			code: "AI_NODE_AGENT_SPAWN_PARENT_CONTEXT_MISSING",
			message:
				"tool:agent.spawn succeeded without parent actor, conversation, or turn context.",
		});
	}
	const childActorId = stringField(structured, "child_actor_id");
	const childConversationId = stringField(structured, "child_conversation_id");
	const spawnInputMessageId = stringField(structured, "spawn_input_message_id");
	if (!childActorId || !childConversationId || !spawnInputMessageId) {
		return invalidAgentSpawnResult(input, response, toolCall, execution);
	}
	return {
		kind: "waiting_agent",
		parentActorId,
		parentConversationId,
		parentTurnId,
		childActorId,
		childConversationId,
		childTurnId: stringField(
			structuredRecord(structured.child_turn) ?? {},
			"turn_id",
		),
		spawnInputMessageId,
		sourceRef: sourceRef(input, toolCall, execution),
		modelResponse: response,
	};
}

function agentWaitFromWaitingAgent(
	result: Extract<AINodeTurnResult, { kind: "waiting_agent" }>,
): AINodeAgentResultHandoffWait {
	return {
		childActorId: result.childActorId,
		childConversationId: result.childConversationId,
		childTurnId: result.childTurnId,
		spawnInputMessageId: result.spawnInputMessageId,
		sourceRef: result.sourceRef,
	};
}

function waitingAgentResultFromAgentWaits(
	input: AINodeTurnInput,
	response: ModelResponse,
	waits: readonly AINodeAgentResultHandoffWait[],
): AINodeTurnResult {
	const first = waits[0];
	const parentActorId = input.context.actorId;
	const parentConversationId = input.context.conversationId;
	const parentTurnId = input.context.turnId;
	if (!first || !parentActorId || !parentConversationId || !parentTurnId) {
		return {
			kind: "failed",
			diagnostics: [
				{
					code: "AI_NODE_AGENT_SPAWN_PARENT_CONTEXT_MISSING",
					message:
						"tool:agent.spawn succeeded without parent actor, conversation, or turn context.",
				},
			],
			sourceRef: sourceRef(input),
			modelResponse: response,
		};
	}
	return {
		kind: "waiting_agent",
		parentActorId,
		parentConversationId,
		parentTurnId,
		childActorId: first.childActorId,
		childConversationId: first.childConversationId,
		childTurnId: first.childTurnId,
		spawnInputMessageId: first.spawnInputMessageId,
		sourceRef: first.sourceRef,
		childResultHandoffWaits: waits,
		modelResponse: response,
	};
}

function invalidAgentSpawnResult(
	input: AINodeTurnInput,
	response: ModelResponse,
	toolCall: ModelToolCall,
	execution: ToolInvocationExecution,
	diagnostic: AINodeTurnDiagnostic = {
		code: "AI_NODE_AGENT_SPAWN_RESULT_INVALID",
		message:
			"tool:agent.spawn succeeded without the structured Actor, Conversation, or spawn-attempt locators.",
	},
): AINodeTurnResult {
	return {
		kind: "failed",
		diagnostics: [diagnostic],
		sourceRef: sourceRef(input, toolCall, execution),
		modelResponse: response,
	};
}

function structuredRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	return value as Record<string, unknown>;
}

function errorCode(error: unknown, fallback: string): string {
	if (!error || typeof error !== "object") return fallback;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" && code.length > 0 ? code : fallback;
}

function errorMessage(error: unknown, fallback: string): string {
	return error instanceof Error && error.message.length > 0
		? error.message
		: fallback;
}

function stringField(
	record: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function findFrameworkToolCall(
	response: ModelResponse,
): ModelToolCall | undefined {
	return response.tool_calls?.find((toolCall) =>
		isFrameworkToolId(toolCall.tool_id),
	);
}

function findNonFrameworkToolCalls(response: ModelResponse): ModelToolCall[] {
	return (response.tool_calls ?? []).filter(
		(toolCall) => !isFrameworkToolId(toolCall.tool_id),
	);
}

function isFrameworkToolId(toolId: string): boolean {
	return (
		toolId === AI_NODE_COMPLETE_TOOL_ID ||
		toolId === AI_NODE_FAIL_TOOL_ID ||
		toolId === USER_INPUT_REQUEST_TOOL_ID
	);
}

function frameworkStringResult(
	result: ToolResult,
	kind: "ai_node.complete" | "ai_node.fail" | "user.input_request",
	key: "reason" | "prompt" | "answer_label",
): string | undefined {
	const structured = result.structured;
	if (
		!structured ||
		typeof structured !== "object" ||
		Array.isArray(structured)
	) {
		return undefined;
	}
	if (structured.kind !== kind) return undefined;
	const value = structured[key];
	return typeof value === "string" ? value : undefined;
}

function frameworkToolFailure(
	input: AINodeTurnInput, response: ModelResponse, toolCall: ModelToolCall,
	execution: ToolInvocationExecution, diagnostic: AINodeTurnDiagnostic,
): AINodeTurnLoopResult {
	if (!execution.result.ok && canCorrectFrameworkArguments(execution.result.error?.code)) {
		return { kind: "retry_tool_result", followup: toolResultFollowupFromExecution(toolCall, execution, {
			modelCallId: input.context.modelCallId, responseProviderMetadata: response.provider_metadata,
		}) };
	}
	return toolCallFailed(input, response, toolCall, execution, diagnostic);
}

function toolCallFailed(
	input: AINodeTurnInput,
	response: ModelResponse,
	toolCall: ModelToolCall,
	execution: ToolInvocationExecution,
	diagnostic: AINodeTurnDiagnostic,
): AINodeTurnResult {
	return {
		kind: "failed",
		diagnostics: [diagnostic],
		sourceRef: sourceRef(input, toolCall, execution),
		modelResponse: response,
	};
}

function sourceRef(
	input: AINodeTurnInput,
	toolCall?: ModelToolCall,
	execution?: ToolInvocationExecution,
): AINodeTurnSourceRef {
	return {
		kind: "ai_node_turn",
		model_call_id: input.context.modelCallId,
		operation_id: input.context.operationId,
		tool_invocation_id: execution?.tool_invocation_id,
		tool_operation_id: execution?.operation_id,
		tool_call_id: toolCall?.tool_call_id,
		tool_id: toolCall?.tool_id,
		arguments_json: toolCall?.arguments_json,
	};
}

function toolProvenance(input: AINodeTurnInput) {
	return {
		session_id: input.context.sessionId,
		actor_id: input.context.actorId,
		conversation_id: input.context.conversationId,
		turn_id: input.context.turnId,
		flow_run_id: input.context.flowRunId,
		node_run_id: input.context.nodeRunId,
		graph_version_id: input.context.graphVersionId,
		graph_node_id: input.context.graphNodeId,
		model_call_id: input.context.modelCallId,
	};
}
