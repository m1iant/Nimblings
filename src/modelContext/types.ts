import type { JsonValue, ModelInputContentPart, ModelLimits, ModelReasoningEffort, ModelToolResultImagePart, ReasoningItemSnapshot } from "../core";
import type {
	BuildVisibleAbilitiesInput,
	ModelToolSpec,
	ModelVisibleAbilities,
} from "../abilityPolicy";

export type {
	BuildVisibleAbilitiesInput,
	ModelToolSpec,
	ModelVisibleAbilities,
} from "../abilityPolicy";

/**
 * Normalized order of a layered request (AINode visits, and Teammate
 * conversations outside a node, which reuse the same prefix). The stable prefix (instructions, the
 * Actor, project context, the node tasks and the Conversation's earlier Turns)
 * comes first so every visit reuses the provider's prompt cache; this visit's
 * opening line follows, then the current Turn's own messages (see
 * `AI_NODE_CURRENT_TURN_RANK`), then abilities and the output contract (which
 * the provider adapters send with the instructions).
 */
export const FIXED_AI_NODE_CONTEXT_LAYER_ORDER = [
	"base_instructions",
	"actor_definition",
	"session_project_context",
	"node_tasks",
	"owning_actor_history",
	"graph_run_frame",
	"policy_filtered_abilities",
	"output_contract",
] as const;

/** Layers that describe this visit of the node; they sit between earlier Turns and the current Turn. */
export const AI_NODE_VISIT_LAYERS: ReadonlySet<string> = new Set([
	"graph_run_frame",
]);

/** Sort rank of the current Turn's history: after this visit's layers, before abilities. */
export const AI_NODE_CURRENT_TURN_RANK =
	FIXED_AI_NODE_CONTEXT_LAYER_ORDER.indexOf("graph_run_frame") + 1.5;

export type ContextLayerName =
	(typeof FIXED_AI_NODE_CONTEXT_LAYER_ORDER)[number];

export const POLICY_FILTERED_ABILITIES_LAYER_INDEX =
	FIXED_AI_NODE_CONTEXT_LAYER_ORDER.indexOf("policy_filtered_abilities");
export const POLICY_FILTERED_ABILITIES_LAYER_PRIORITY =
	POLICY_FILTERED_ABILITIES_LAYER_INDEX + 1;
export const OUTPUT_CONTRACT_LAYER_INDEX =
	FIXED_AI_NODE_CONTEXT_LAYER_ORDER.indexOf("output_contract");
export const OUTPUT_CONTRACT_LAYER_PRIORITY = OUTPUT_CONTRACT_LAYER_INDEX + 1;

export type ContextItemProvenance = {
	component:
		| "llm-context"
		| "guards"
		| "flow"
		| "graph"
		| "messages"
		| "config"
		| "storage"
		| "skills";
	ref?: string;
	policy_id?: string;
};

export type { ReasoningItemSnapshot } from "../core";

export type ModelInputItem = {
	kind:
		| "instruction"
		| "context"
		| "history"
		| "handoff"
		| "tool_result"
		| "repair"
		| "output_contract"
		| "reasoning";
	role_hint?: "system" | "developer" | "user" | "assistant" | "tool";
	message_phase?: "commentary" | "final_answer";
	layer: ContextLayerName;
	title?: string;
	text: string;
	/** Authoritative ordered content; text is only its readable projection. */
	content?: readonly ModelInputContentPart[];
	provenance?: ContextItemProvenance;
	priority: number;
	tool_result?: ToolResultFollowupSnapshot;
	/** Present only for kind "reasoning": the provider reasoning item to replay before its message or call. */
	reasoning?: ReasoningItemSnapshot;
};

export type ModelProviderRef = {
	provider_id: string;
	model_id: string;
};

export type ModelRequestProvenance = {
	session_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_version_id?: string;
	graph_node_id?: string;
	actor_id?: string;
};

export type ModelOutputContract = {
	result_text_required: true;
	input_request_tool: "tool:user.input_request";
	completion_tools: readonly (
		| "tool:ai_node.complete"
		| "tool:ai_node.fail"
	)[];
	result_contract_text: string;
	structured_result_hint?: JsonValue;
};

export type ModelRecordingMetadata = {
	request_match_key?: string;
};

export type ModelPromptIdentity = {
	prompt_id: string;
	prompt_version: number;
	content_hash: string;
};

export type ModelRequest = {
	model: ModelProviderRef;
	/** Resolved per-model limits; adapters and budgeting fall back to the built-in table when absent. */
	limits?: ModelLimits;
	input: ModelInputItem[];
	tools?: ModelToolSpec[];
	/** Keep definitions stable while temporarily disabling calls. Dispatch still checks. */
	tool_choice?: "auto" | "none";
	output_contract?: ModelOutputContract;
	inference?: {
		temperature?: number;
		max_tokens?: number;
		reasoning_effort?: ModelReasoningEffort;
	};
	provenance: ModelRequestProvenance;
	recording?: ModelRecordingMetadata;
};

export type BuildPolicyFilteredAbilityLayerInput =
	BuildVisibleAbilitiesInput & {
		/**
		 * A Teammate (or a node's agent) outside its node lists its node tools too, so its requests keep one tool
		 * list in every Turn; a call to one of them there is refused.
		 */
		listNodeTools?: boolean;
		model?: ModelProviderRef;
		layerPriority?: number;
		provenance?: ContextItemProvenance;
	};

export type BuildPolicyFilteredAbilityLayerResult = {
	visible: ModelVisibleAbilities;
	item: ModelInputItem;
	tools: ModelToolSpec[];
};

export type BuildOutputContractInput = {
	resultContractText?: string;
	structuredResultHint?: JsonValue;
	behavioralValidator?: {
		verdictValues?: readonly string[];
	};
	requiresStructuredUserInput?: boolean;
	availableToolIds?: readonly string[];
	layerPriority?: number;
	provenance?: ContextItemProvenance;
};

export type BuildOutputContractResult = {
	contract: ModelOutputContract;
	item: ModelInputItem;
};

export type TextSnapshot = string | readonly string[];

export type ActorDefinitionSnapshot = {
	actorKind?: "captain_agent" | "ordinary_agent" | "teammate" | "nimbling_agent";
	displayName?: string;
	/** Segment title of the rendered role text; "Role" when absent. */
	title?: string;
	text?: TextSnapshot;
};

/** The opening line of one AINode visit (see AI_NODE_VISIT_PROMPT); a Turn that continues a visit has none. */
export type AINodeVisitSnapshot = {
	graphNodeId: string;
	nodeLabel?: string;
	continuedFrom?: { flowRunId: string; graphNodeId: string; attempt: number };
	subgraphVisit?: {
		callPath: readonly string[];
		sourceGraphName: string;
		sourcePreviewId: string;
		sourceNodeId: string;
		visitOrdinal: number;
	};
	onDemandTask?: {
		task: string;
		dataSchema?: JsonValue;
	};
};

/** The node tasks block (NODE_TASKS_PROMPT), rendered once by the caller and kept byte for byte. */
export type NodeTasksSnapshot = { title: string; text: string };

export type AINodeRepairContextSnapshot = {
	repairAttempt: number;
	guardKind?: "incoming_contract" | "input_guard" | "output_guard";
	guardCheckId?: string;
	failureReason?: string;
	expectedShape?: TextSnapshot;
	repairHint?: TextSnapshot;
	diagnostics?: readonly {
		code?: string;
		message: string;
		path?: string;
	}[];
};

export type ToolResultFollowupSnapshot = {
	/** Durable `tool_result` Item id when read back from storage; becomes `provenance.ref`, never provider input. */
	resultItemId?: string;
	toolInvocationId?: string;
	toolCallId?: string;
	toolId: string;
	ok: boolean;
	summary?: string;
	modelText?: string;
	structured?: JsonValue;
	contentRefs?: readonly string[];
	images?: readonly ModelToolResultImagePart[];
	toolArguments?: JsonValue;
	providerMetadata?: Record<string, JsonValue>;
};

export type LoadedSkillFragmentSnapshot = {
	name: string;
	content_hash: string;
	title?: string;
	text: string;
	skill_revision_id: string;
	loaded_at?: string;
	provenance?: {
		actor_id?: string;
		conversation_id?: string;
		turn_id?: string;
		flow_run_id?: string;
		node_run_id?: string;
		tool_invocation_id?: string;
	};
};


export type OwningActorHistoryItem = {
	turnId: string;
	role: "user" | "assistant" | "tool" | "system";
	text: string;
	message_phase?: "commentary" | "final_answer";
	/** A persisted provider reasoning item; rendered as a native reasoning input for the same model. */
	reasoning?: ReasoningItemSnapshot;
	content?: readonly ModelInputContentPart[];
	itemId?: string;
	/** Actual prior call/result pair, used only when bounded history is materialized. */
	toolResult?: ToolResultFollowupSnapshot;
	completedAt?: string;
	flowRunId?: string;
	nodeRunId?: string;
};

export type BuildStaticAINodeModelRequestInput = {
	model: ModelProviderRef;
	/** Resolved per-model limits; defaults to the built-in table for `model`. */
	limits?: ModelLimits;
	requestProvenance: ModelRequestProvenance;
	recording?: ModelRecordingMetadata;
	inference?: ModelRequest["inference"];
	baseInstructions?: TextSnapshot;
	actorDefinition?: ActorDefinitionSnapshot;
	sessionProjectContext?: TextSnapshot;
	teammateCatalog?: string;
	sessionProjectRoot?: string;
	sessionProjectContextTitle?: string;
	visit?: AINodeVisitSnapshot;
	nodeTasks?: NodeTasksSnapshot;
	repairContext?: AINodeRepairContextSnapshot;
	owningActorHistory?: readonly OwningActorHistoryItem[];
	toolResultFollowups?: readonly ToolResultFollowupSnapshot[];
	loadedSkillFragments?: readonly LoadedSkillFragmentSnapshot[];
	abilities: BuildPolicyFilteredAbilityLayerInput;
	output: BuildOutputContractInput;
};


export type BuildStaticAINodeModelRequestResult = {
	request: ModelRequest;
};
