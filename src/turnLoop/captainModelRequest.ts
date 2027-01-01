import { markKeptHistoryContextItem, registerReadProgressScope, renderReasoningHistoryItem, renderToolResultFollowupsWithin } from "../modelContext";
import { type ModelLimits, type ReasoningItemSnapshot, resolveModelLimits, toolOutputByteLimit } from "../core";
import { introspectionModelInputSchema, introspectionViewParameters } from "../introspection";
import { INTROSPECTION_DESCRIPTIONS } from "../prompts";
import { setTurnSteerSelection, type TurnSteerSelection } from "../core";
import { AGENT_SPAWN_MIXED_BATCH_CODE, AGENT_SPAWN_MIXED_BATCH_MESSAGE } from "./toolBatchRules";
import {
	OUTSIDE_GRAPH_NOTICES_PROMPT,
	CAPTAIN_ROLE_PROMPT,
	CAPTAIN_GRAPH_AUTHORING_PROMPT,
	CAPTAIN_GRAPH_AUTHORING_EXAMPLES_PROMPT,
	CAPTAIN_HISTORY_PROMPT,
	CAPTAIN_GRAPH_REPAIR_PROMPT,
	SESSION_PROJECT_PROMPT,
} from "../prompts";
import { renderAvailableAbilities, renderToolReadProgressWarning } from "../modelContext";
import {
	type InternalRecordingNormalizationSpan,
	type ModelInputItem,
	teammateCatalogItems,
	markModelInputItemForRecordingNormalization,
	markModelRequestForRecordingNormalization,
	markRequiredContextItem,
	type ToolResultFollowupSnapshot,
} from "../modelContext";
import { modelFinalText, ModelEmptyResponseError } from "../model";
import type {
	ModelCallPersistence,
	ModelCancellationToken,
	ModelError,
	ModelOutputContract,
	ModelProviderAdapter,
	ModelProviderRef,
	ModelRequest,
	ModelResponse,
	ModelRetryExecutionOptions,
	ModelStreamSink,
	ModelToolCall,
	ModelToolSpec,
} from "../model";
import {
	INTROSPECTION_QUERY_TOOL_ID,
	AGENT_SPAWN_TOOL_ID,
	type ToolError,
} from "../tools";
import { composeNimblingsRoleInstructions } from "./instructionComposer";
import type {
	CaptainProjectContext,
	CaptainProjectContextProvider,
} from "./captainProjectContext";
import {
	CAPTAIN_GRAPH_INSPECT_TOOL_ID,
	CAPTAIN_GRAPH_LIST_TOOL_ID,
	CAPTAIN_FLOW_RUN_TOOL_ID,
	type CaptainGraphAction,
	captainGraphAction,
} from "./captainGraphToolSpecs";

export type CaptainHistoryItem = {
	role: "user" | "assistant" | "tool";
	text: string;
	/** Title of a context change message (kind "context_change"). */
	title?: string;
	message_phase?: "commentary" | "final_answer";
	content?: readonly import("../core").ModelInputContentPart[];
	itemId?: string;
	kind?: "message" | "context_checkpoint" | "tool_result" | "reasoning" | "context_change" | "hosted_search";
	toolResult?: ToolResultFollowupSnapshot;
	/** Provider reasoning item (summary + encrypted content) replayed only to the producing model. */
	reasoning?: ReasoningItemSnapshot;
	itemOrdinal?: number;
	turnId?: string;
	turnStartedEventSeq?: number;
};

type CaptainRequestedBy = {
	actorId: string;
	conversationId?: string;
	turnId?: string;
};

export type CaptainTurnServiceInput = {
	/** Request-only report of the direct Interrupts for which this Turn is the first opening. */
	interruptOpening?: readonly ModelInputItem[];
	/** The context change messages that open this Turn and the earlier attempts it retries (see flow/conversation-context). */
	contextChanges?: readonly CaptainHistoryItem[];
	sessionId: string;
	projectRoot: string;
	teammateCatalog?: string;
	messageText: string;
	messageContent?: readonly import("../core").ModelInputContentPart[];
	messageItemId?: string;
	history?: readonly CaptainHistoryItem[];
	continuationHistory?: readonly CaptainHistoryItem[];
	steerSelection?: TurnSteerSelection;
	/** The ledger's measured calibration, so the budget check scales its estimate like the compaction threshold does. */
	contextCalibration?: (model: ModelProviderRef) => { calibration?: number };
	/** Every selected Guide is required, even when several arrive before dispatch. */
	contextRequiredItemIds?: readonly string[];
	executionCheckpoint?: () => Promise<void>;
	shouldYieldForHostClose?: () => boolean;
	refreshRetryContext?: () => Pick<CaptainTurnServiceInput, "history" | "continuationHistory" | "steerSelection" | "contextRequiredItemIds" | "projectContext" | "teammateCatalog"> | Promise<Pick<CaptainTurnServiceInput, "history" | "continuationHistory" | "steerSelection" | "contextRequiredItemIds" | "projectContext" | "teammateCatalog">>;
	graphMutationCompleted?: boolean;
	graphRepair?: { action: "create" | "update"; graphId?: string };
	skillCandidates?: readonly import("../abilityPolicy").SkillCandidateSummary[];
	toolResultFollowups?: readonly ToolResultFollowupSnapshot[];
	tools: readonly ModelToolSpec[];
	requestedBy: CaptainRequestedBy;
	modelCallId?: string;
	modelCancellation?: ModelCancellationToken;
	/** Remaining actual calls in the owning Turn, including automatic retry attempts. */
	maxModelAttempts?: number;
	/** Project context already resolved by the caller for this call; absent means resolve it here. */
	projectContext?: CaptainProjectContext;
};

type CaptainServiceResult = {
	assistantMessage: string;
	modelResponse: ModelResponse;
	modelCallId?: string;
	graphToolCall?: ModelToolCall;
	graphAction?: CaptainGraphAction;
	toolCall?: ModelToolCall;
	toolCalls?: readonly ModelToolCall[];
	toolCallRejection?: ToolError;
};

/** A compaction call is built from the Turn's next normal request (see buildContextCompactionRequestFrom). */
type CaptainContextCompactionInput = CaptainTurnServiceInput & {
	/** The provider refused the normal request, so the full request is not tried again. */
	afterContextFailure: boolean;
	/** Durable ids of the latest work call's response and tool results (readLatestResponseIds). */
	latestResponseIds: ReadonlySet<string>;
	/** Items that stay verbatim beside the checkpoint: unseen tool results and Guides. */
	retainItemIds: readonly string[];
};

export type CaptainContextCompactionResult =
	| { kind: "compacted"; checkpointText: string; modelCallId?: string; sourceItemIds: string[]; sourceTokens: number; retainedItemIds: string[] }
	| { kind: "failed"; reason: string };

export type CaptainTurnService = {
	readonly supportsTurnSteer?: boolean;
	readonly model: ModelProviderRef;
	/** Per-model limits the service budgets against. */
	readonly limits?: ModelLimits;
	/** Configured inference options (the requested output cap feeds the compaction threshold). */
	readonly inference?: ModelRequest["inference"];
	/** The project context the next request will carry, so budget estimates can include it. */
	resolveProjectContext?(input: CaptainTurnServiceInput): Promise<CaptainProjectContext | undefined>;
	runTurn(
		input: CaptainTurnServiceInput,
	): Promise<CaptainServiceResult> | CaptainServiceResult;
	compactContext?(
		input: CaptainContextCompactionInput,
	): Promise<CaptainContextCompactionResult>;
};

export class CaptainModelCallError extends Error {
	contextInputTokens?: number;
	readonly modelError?: ModelError;
	readonly modelCallId?: string;

	constructor(response: ModelResponse, modelCallId?: string) {
		super(
			response.error?.message ??
				`Captain Agent model call ended with status ${response.status}.`,
		);
		this.name = "CaptainAgentModelCallError";
		this.modelError = response.error;
		this.modelCallId = modelCallId;
	}
}

export type CaptainTurnServiceConfig = {
	model: ModelProviderRef;
	/** Resolved per-model limits; defaults to the built-in table for `model`. */
	limits?: ModelLimits;
	inference?: ModelRequest["inference"];
	adapter: ModelProviderAdapter;
	persistence: ModelCallPersistence;
	imageResolver?: import("../core").InputImageResolver;
	persistProviderDebugPayloads?: boolean;
	modelRetry?: ModelRetryExecutionOptions;
	projectContext?: CaptainProjectContext | string;
	projectContextProvider?: CaptainProjectContextProvider;
	recordingRequestMatchKey?: (input: CaptainTurnServiceInput) => string | undefined;
	modelStreamSink?: ModelStreamSink;
	modelCancellation?: ModelCancellationToken;
};

const CAPTAIN_OUTPUT_CONTRACT: ModelOutputContract = {
	result_text_required: true,
	input_request_tool: "tool:user.input_request",
	completion_tools: [],
	result_contract_text:
		CAPTAIN_ROLE_PROMPT().resultContract,
};

type CaptainModelRequestInput = CaptainTurnServiceInput & {
	projectContext?: CaptainProjectContext;
};

export function buildCaptainModelRequest(
	config: Pick<CaptainTurnServiceConfig, "model" | "inference" | "recordingRequestMatchKey" | "limits">,
	input: CaptainModelRequestInput,
): ModelRequest {
	const composedInstructions = composeNimblingsRoleInstructions({
		roleId: "captain",
		roleTitle: CAPTAIN_ROLE_PROMPT().roleTitle,
		overlay: CAPTAIN_ROLE_PROMPT().overlay,
	});
	const limits = config.limits ?? resolveModelLimits(config.model);
	const toolBytes = toolOutputByteLimit(limits);
	const historyItem = (item: CaptainHistoryItem) => captainHistoryModelInputItems(item, toolBytes, config.model);
	const history = (input.history ?? []).flatMap(historyItem);
	const abilities = renderAvailableAbilities(input.tools, input.skillCandidates);
	const toolResultFollowups = renderToolResultFollowupsWithin(
		input.toolResultFollowups,
		toolBytes,
	);
	// An accepted same-Turn Guide is a trusted new instruction boundary, regardless
	// of its wording. Earlier evidence stays in history but starts no new warning.
	const continuation = input.continuationHistory;
	const afterGuidance = continuation?.slice(continuation.findLastIndex(item => item.role === "user" && !item.toolResult) + 1);
	const readProgressSources = afterGuidance?.flatMap((item) => item.toolResult ? [item.toolResult] : []) ?? input.toolResultFollowups ?? [];
	const readProgressWarning = renderToolReadProgressWarning(readProgressSources);
	const request: ModelRequest = {
		model: config.model,
		limits,
		...(config.inference ? { inference: config.inference } : {}),
		input: [
			...composedInstructions.items,
			// How to treat runtime notices: the same text a Teammate's Turn outside a Graph gets.
			{
				kind: "instruction" as const, role_hint: "developer" as const,
				layer: "policy_filtered_abilities" as const, priority: 2,
				...OUTSIDE_GRAPH_NOTICES_PROMPT,
				provenance: { component: "config" as const, ref: "outside-graph-notices" },
			},
			...(abilities.text ? [{
				kind: "instruction" as const, role_hint: "developer" as const,
				layer: "policy_filtered_abilities" as const, priority: 2,
				...abilities,
			}] : []),
			...[CAPTAIN_GRAPH_AUTHORING_PROMPT(), CAPTAIN_GRAPH_AUTHORING_EXAMPLES_PROMPT()].map((segment) => ({
				kind: "instruction" as const,
				role_hint: "developer" as const,
				layer: "actor_definition" as const,
				...segment,
				priority: 2,
			})),
			captainSessionProjectContext(input),
			...teammateCatalogItems(input.teammateCatalog),
			...history,
			// A change to the project instructions opens the Turn that first saw it, before its message.
			...(input.contextChanges ?? []).flatMap(historyItem),
			...(input.interruptOpening ?? []),
			markRequiredContextItem({
				kind: "history",
				role_hint: "user",
				layer: "owning_actor_history",
				...CAPTAIN_HISTORY_PROMPT({ kind: "current_user", text: input.messageText }),
				...(input.messageContent ? { content: input.messageContent } : {}),
				provenance: {
					component: "messages",
					...(input.messageItemId ? { ref: input.messageItemId } : {}),
				},
				priority: 7,
			}),
			...(input.continuationHistory?.flatMap(historyItem) ?? toolResultFollowups),
			// The repair reminder appears only after a rejected Graph candidate; as a trailing user
			// message it leaves the instructions, and therefore the cached prefix, unchanged.
			...(input.graphRepair ? [markRequiredContextItem({
				kind: "history" as const,
				role_hint: "user" as const,
				layer: "owning_actor_history" as const,
				...CAPTAIN_GRAPH_REPAIR_PROMPT(input.graphRepair),
				priority: 7,
				provenance: { component: "llm-context" as const, ref: "captain-graph-repair" },
			})] : []),
			// Last on purpose: the reminder changes between calls and must not sit inside the cached prefix.
			...readProgressWarning,
		],
		tools: captainModelTools(input),
		...((input.graphMutationCompleted && !input.tools.some((tool) => tool.id === CAPTAIN_FLOW_RUN_TOOL_ID))
			? { tool_choice: "none" as const } : {}),
		output_contract: CAPTAIN_OUTPUT_CONTRACT,
		provenance: {
			session_id: input.sessionId,
			conversation_id: input.requestedBy.conversationId,
			turn_id: input.requestedBy.turnId,
			actor_id: input.requestedBy.actorId,
		},
		recording: requestMatchKeyRecording(config.recordingRequestMatchKey?.(input)),
	};
	markModelRequestForRecordingNormalization(request, {
		source: "captain_graph_generator",
	});
	if (input.steerSelection) setTurnSteerSelection(request, input.steerSelection);
	registerReadProgressScope(request, readProgressSources);
	return request;
}

function captainHistoryModelInputItems(item: CaptainHistoryItem, toolBytes: number, model: ModelProviderRef): ModelInputItem[] {
	if (item.kind === "tool_result" && item.toolResult) {
		return renderToolResultFollowupsWithin([item.toolResult], toolBytes);
	}
	if (item.kind === "reasoning") {
		// Kept for every model here; the final model selection and the provider adapter drop foreign reasoning.
		if (!item.reasoning) return [];
		return [renderReasoningHistoryItem({ turnId: item.turnId ?? "", role: "assistant", text: "", itemId: item.itemId, reasoning: item.reasoning }, item.reasoning)];
	}
	// A provider-hosted web search: what was searched and the sources it returned.
	if (item.kind === "hosted_search") return [{
		kind: "history", role_hint: "developer", layer: "owning_actor_history", text: item.text, priority: 7,
		provenance: { component: "messages", ...(item.itemId ? { ref: item.itemId } : {}) },
	}];
	if (item.kind === "context_change") return [markKeptHistoryContextItem<ModelInputItem>({
		kind: "context", role_hint: "developer", layer: "owning_actor_history", title: item.title ?? "", text: item.text, priority: 7,
		provenance: { component: "storage", ...(item.itemId ? { ref: item.itemId } : {}) },
	})];
	const isCheckpoint = item.kind === "context_checkpoint";
	return [{
		kind: "history",
		role_hint: isCheckpoint ? "user" : item.role,
		...(item.role === "assistant" && !isCheckpoint && item.message_phase ? { message_phase: item.message_phase } : {}),
		layer: "owning_actor_history",
		...CAPTAIN_HISTORY_PROMPT({
      kind: isCheckpoint ? "checkpoint" : item.role === "user" ? "user" : "assistant",
      text: item.text,
    }),
		provenance: {
			component: isCheckpoint ? "storage" : "messages",
			...(item.itemId ? { ref: item.itemId } : {}),
		},
		priority: 7,
		...(item.content ? { content: item.content } : {}),
	}];
}


function captainSessionProjectContext(
	input: CaptainModelRequestInput,
): ModelInputItem {
	const segment = SESSION_PROJECT_PROMPT({ sessionId: input.sessionId,
		projectRoot: input.projectRoot, contextText: input.projectContext?.text,
		contextTitle: input.projectContext?.title, mode: "captain" });
	const textSpans: InternalRecordingNormalizationSpan[] = (segment.references ?? []).map((ref) => ({
		rule_id: ref.kind === "workspace" ? "captain_project_path" : "captain_session_id",
		start: ref.start, end: ref.end,
	}));
	const item: ModelInputItem = {
		kind: "context",
		// Session and project documents are context, not policy: a user message, like Codex's AGENTS.md.
		role_hint: "user",
		layer: "session_project_context",
		title: segment.title,
		text: segment.text,
		provenance: { component: "config" },
		priority: 3,
	};
	return markModelInputItemForRecordingNormalization(item, {
		source: "captain_graph_generator",
		text_spans: textSpans,
	});
}




function captainModelTools(input: CaptainModelRequestInput): ModelToolSpec[] {
	const tools = input.tools
		.filter(tool => tool.id !== CAPTAIN_GRAPH_LIST_TOOL_ID && tool.id !== CAPTAIN_GRAPH_INSPECT_TOOL_ID)
		.map(tool => {
			if (tool.id === "tool:introspection.flow") return {
				...tool, input_schema: introspectionModelInputSchema("flow", false),
				description: INTROSPECTION_DESCRIPTIONS.flow.replace(
					"Pass flow_run_id, or as an AINode pass current:true for your own running FlowRun instead (never both).",
					"Pass flow_run_id; Captain has no current selector.",
				) + introspectionViewParameters("flow", false),
			};
			if (tool.id === INTROSPECTION_QUERY_TOOL_ID) return {
				...tool, input_schema: introspectionModelInputSchema("query", false),
				description: INTROSPECTION_DESCRIPTIONS.query + introspectionViewParameters("query", false),
			};
			return tool;
		});
	return Array.from(new Map(tools.map(tool => [tool.id, tool])).values())
		.sort((a, b) => a.id.localeCompare(b.id));
}

export function interpretCaptainResponse(
	response: ModelResponse,
	modelCallId?: string,
	batchToolCalls: readonly ModelToolCall[] = response.tool_calls ?? [],
): CaptainServiceResult {
	if (response.status !== "completed") {
		throw new CaptainModelCallError(response, modelCallId);
	}
	const toolCalls = response.tool_calls ?? [];
	const assistantMessage = modelFinalText(response);
	const graphToolCalls = batchToolCalls.filter((toolCall) =>
		captainGraphAction(toolCall.tool_id),
	);
	if (graphToolCalls.length > 0 && batchToolCalls.length > 1) {
		return {
			assistantMessage: assistantMessage ?? "",
			modelResponse: response, modelCallId, toolCalls,
			toolCallRejection: {
				code: "captain_graph_mixed_batch_invalid",
				message: "No tool handlers ran. Send one Graph tool in its own response, then use its result before sending other calls.",
				retryable: false,
			},
		};
	}
	if (batchToolCalls.some(call => call.tool_id === AGENT_SPAWN_TOOL_ID) && batchToolCalls.some(call => call.tool_id !== AGENT_SPAWN_TOOL_ID)) {
		return {
			assistantMessage: assistantMessage ?? "",
			modelResponse: response, modelCallId, toolCalls,
			toolCallRejection: {
				code: AGENT_SPAWN_MIXED_BATCH_CODE,
				message: AGENT_SPAWN_MIXED_BATCH_MESSAGE,
				retryable: false,
			},
		};
	}
	const toolCall = toolCalls[0];
	if (!toolCall) {
		if (!assistantMessage) {
			throw new ModelEmptyResponseError();
		}
		return { assistantMessage, modelResponse: response, modelCallId };
	}
	const graphAction = captainGraphAction(toolCall.tool_id);
	if (!graphAction) {
		return {
			assistantMessage: assistantMessage ?? "",
			modelResponse: response,
			modelCallId,
			toolCall,
			toolCalls,
		};
	}
	return {
		assistantMessage: assistantMessage ?? "",
		modelResponse: response,
		modelCallId,
		graphToolCall: toolCall,
		graphAction,
		toolCall,
		toolCalls,
	};
}

function requestMatchKeyRecording(
	requestMatchKey: string | undefined,
): ModelRequest["recording"] {
	return requestMatchKey ? { request_match_key: requestMatchKey } : undefined;
}
