import type { EffectiveAbilityPolicy, JsonValue } from "../core";
import type { AINode } from "../graph";
import type { SkillCandidateSummary } from "../abilityPolicy";
import type {
	ActorDefinitionSnapshot,
	LoadedSkillFragmentSnapshot,
	ModelInputItem,
	OwningActorHistoryItem,
	ToolResultFollowupSnapshot,
} from "../modelContext";
import type {
	ModelCallPersistence,
	ModelCancellationToken,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelResponse,
	ModelToolCall,
	ModelRetryExecutionOptions,
	ModelStreamSink,
} from "../model";
import type { ToolCancellationToken, ToolInvocationService } from "../tools";

export type AINodeTurnRunner = {
	readonly supportsTurnSteer?: boolean;
	runAINodeTurn(input: AINodeTurnInput): Promise<AINodeTurnResult>;
};

export type AINodeTurnInput = {
	node: AINode;
	context: AINodeTurnContext;
};

export type AINodeTurnContext = {
	sessionId?: string;
	flowRunId: string;
	graphVersionId: string;
	graphNodeId: string;
	nodeRunId: string;
	actorId?: string;
	conversationId?: string;
	turnId?: string;
	modelCallId?: string;
	operationId?: string;
	modelCancellation?: ModelCancellationToken;
	toolCancellation?: ToolCancellationToken;
	/**
	 * Cooperative Flow execution boundary. It resolves immediately while the
	 * Flow is running, parks this exact Turn while Pause is pending, and rejects
	 * when Stop wins the boundary.
	 */
	executionCheckpoint?: () => Promise<void>;
	resumedInputResponse?: AINodeInputResponseContext;
	priorToolResultFollowups?: readonly ToolResultFollowupSnapshot[];
	/** Rebuild from exact applied facts plus the selected pending inputs at a safe ModelCall boundary. */
	prepareModelRequest?: (request: ModelRequest) => ModelRequest;
	/** Durable ids of the latest work ModelCall's response and tool results (see readLatestResponseIds). */
	readLatestResponseIds?: () => ReadonlySet<string>;
	/** Exact successful ordinary request inclusion; absent evidence keeps results verbatim. */
	readUnseenToolResultItems?: (history: readonly ModelInputItem[]) => ModelInputItem[];
	/** Last real provider usage for this conversation; drives summary compaction before the next call. */
	readContextLedger?: () => import("../storage").ConversationContextLedger | undefined;
	/** Persist a compaction checkpoint for this Turn and return how it re-enters history. */
	persistContextCheckpoint?: (input: {
		checkpointText: string;
		modelCallId: string;
		sourceItemIds: readonly string[];
		/** Estimated size of the summarised history. */
		sourceTokens: number;
		/** Items kept verbatim beside the checkpoint (Item ids, tool invocation or call ids); later Turns keep them as well. */
		retainedItemIds: readonly string[];
		/** Earlier NodeResults the checkpoint covers; later requests leave them out. */
		coveredResultIds?: readonly string[];
	}) => OwningActorHistoryItem;

	/** Exact stored successful response whose Tool calls have not all been admitted. */
	recoveredModelResponse?: {
		modelCallId: string;
		response: ModelResponse;
		pendingToolCalls: readonly ModelToolCall[];
	};
	initialModelCallCount?: number;
	initialToolInvocationCount?: number;
	/** Conversation/Turn history selected by AINode execution (`aiNodeExecution.ts`). */
	owningActorHistory?: readonly OwningActorHistoryItem[];
	/** Current-tool-filtered historical work by this Teammate in this Session, bounded to the final model's share. */
	effectivePolicy: EffectiveAbilityPolicy;
	skillCandidates?: readonly SkillCandidateSummary[];
	loadedSkillFragments?: readonly LoadedSkillFragmentSnapshot[];
	actorDefinition?: ActorDefinitionSnapshot;
	teammateCatalog?: string;
	listsTeammatePeers?: boolean;
	/**
	 * The node tasks this conversation serves in the current Graph (NODE_TASKS_PROMPT). The normalized request
	 * renders the block stored for the conversation; this one is used where nothing is stored.
	 */
	nodeTasks?: import("../modelContext").NodeTasksSnapshot;
	/**
	 * At the start of a visit: when the stored node tasks differ from this visit's (a new Graph or a changed
	 * one), returns how to store the new block. The runner first compacts what came before under the old block,
	 * so the block keeps its place at the start of the conversation and is never summarised.
	 */
	pendingNodeTasks?: () => { commit(): void } | undefined;
	/** This Turn continues a visit (the user answered the node's question): no visit line, no visit-start compaction. */
	continuesVisit?: boolean;
	/**
	 * At the first model call of the Turn: record the project instructions and definition the Turn found (a
	 * baseline for a new conversation, a change message when they differ from what the model has).
	 */
	settleTurnContext?: (current: import("../storage").ContextVersions) => void;
	/** The versions the request opens with; when absent the current ones are shown. */
	readContextBaseline?: () => import("../storage").ContextVersions | undefined;
	/** Results of this conversation's earlier node Turns, oldest first, as compaction weighs them. */
	readResultHandoffs?: () => ReadonlyArray<{ id: string; tokens: number }>;
	/** Set on this Conversation's first node Turn in a Run that continues an earlier Run. */
	continuedFrom?: { flowRunId: string; graphNodeId: string; attempt: number };
	/** Dynamic call-path / visit boundary for an AINode expanded from a GraphCall subgraph. */
	subgraphVisit?: import("../modelContext").AINodeVisitSnapshot["subgraphVisit"];
	/** Full task prompt & schema delivered on demand when `nodeTasks` uses a compact index. */
	onDemandTask?: import("../modelContext").AINodeVisitSnapshot["onDemandTask"];
	/** Per-Turn same-provider model-id selection captured by the host. */
	model?: ModelProviderRef;
	/** Current Teammate reasoning selection for this live Turn. */
	inference?: ModelRequest["inference"];
	/**
	 * Decides which tools the request lists when it differs from effectivePolicy, which still decides what may be
	 * called. A Teammate node lists every tool its Teammate may use, the same in every node, so the Teammate's
	 * cached conversation survives moving between nodes; the node's own ability_request is applied when a tool is
	 * called.
	 */
	toolListPolicy?: EffectiveAbilityPolicy;
	runtimeLimits?: Partial<AINodeTurnRuntimeLimits>;
	now: () => string;
};

export type AINodeTurnRuntimeLimits = {
	maxModelCallsPerTurn: number | null;
	maxToolInvocationsPerTurn: number | null;
};

export type AINodeInputResponseContext = {
	inputRequestId: string;
	answerText: string;
	prompt?: string;
	answerLabel?: string;
	requestMessageId?: string;
	responseMessageId?: string;
	toolInvocationId?: string;
	modelToolCallId?: string;
	requestModelCallId?: string;
};

export type AINodeTurnRunnerConfig = {
	model: ModelProviderRef;
	/** Settings/remote overrides applied when resolving per-model limits for each request. */
	modelLimits?: import("../core").ModelLimitsOverrides;
	inference?: ModelRequest["inference"];
	teammateModel?: ModelProviderRef;
	teammateInference?: ModelRequest["inference"];
	teammateAdapter?: ModelProviderAdapter;
	adapter: ModelProviderAdapter;
	persistence: ModelCallPersistence;
	imageResolver?: import("../core").InputImageResolver;
	persistProviderDebugPayloads?: boolean;
	modelRetry?: ModelRetryExecutionOptions;
	recordingRequestMatchKey?: (input: AINodeTurnInput) => string | undefined;
	toolInvocationService: ToolInvocationService;
	modelStreamSink?: ModelStreamSink;
	baseInstructions?: string;
	sessionProjectContext?: string;
	projectRoot?: string;
	sessionProjectContextProvider?: (
		projectRoot: string,
	) => { text: string; title?: string } | undefined | Promise<{ text: string; title?: string } | undefined>;
};

export type AINodeTurnResult =
	| {
			kind: "completed";
			/** `result.text`, kept for readers that only need the readable handoff. */
			resultText: string;
			result: import("../core").AINodeResult;
			sourceRef: AINodeTurnSourceRef;
			modelResponse: ModelResponse;
	  }
	| {
			kind: "failed";
			diagnostics: AINodeTurnDiagnostic[];
			sourceRef: AINodeTurnSourceRef;
			modelResponse?: ModelResponse;
	  }
	| {
			kind: "waiting_interaction";
			assistantText: string;
			sourceRef: AINodeTurnSourceRef;
			modelResponse: ModelResponse;
	  }
	| {
			kind: "waiting_input";
			inputRequestId: string;
			messageId?: string;
			prompt: string;
			answerLabel?: string;
			sourceRef: AINodeTurnSourceRef;
			modelResponse: ModelResponse;
	  }
	| {
			kind: "waiting_agent";
			parentActorId: string;
			parentConversationId: string;
			parentTurnId: string;
			childActorId: string;
			childConversationId: string;
			childTurnId?: string;
			spawnInputMessageId: string;
			sourceRef: AINodeTurnSourceRef;
			childResultHandoffWaits?: readonly AINodeAgentResultHandoffWait[];
			modelResponse: ModelResponse;
	  };

export type AINodeAgentResultHandoffWait = {
	childActorId: string;
	childConversationId: string;
	childTurnId?: string;
	spawnInputMessageId: string;
	sourceRef: AINodeTurnSourceRef;
};

export type AINodeTurnDiagnostic = {
	code: string;
	message: string;
	path?: string;
	detail?: import("../modelContext").ModelContextBudgetDetail | import("../core").ToolWorkProtectionDetail;
	context_input_tokens?: number;
};

export type AINodeTurnSourceRef = {
	kind: "ai_node_turn";
	model_call_id?: string;
	operation_id?: string;
	tool_invocation_id?: string;
	tool_operation_id?: string;
	tool_call_id?: string;
	tool_id?: string;
	input_request_id?: string;
	arguments_json?: JsonValue;
};
