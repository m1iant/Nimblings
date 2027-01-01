import { AI_NODE_COMPLETE_TOOL_ID, AI_NODE_FAIL_TOOL_ID, isFlowRunVariableToolId } from "../../tools";
import { resolveModelLimits, type EffectiveAbilityPolicy, type ModelLimitsOverrides } from "../../core";
import {
	buildPolicyFilteredAbilityLayer,
	buildStaticAINodeModelRequest,
	POLICY_FILTERED_ABILITIES_LAYER_PRIORITY,
	selectLoadedSkillFragments,
	type LoadedSkillFragmentSnapshot,
	type ModelInputItem,
	type ModelToolSpec,
} from "../../modelContext";
import type { SkillCandidateSummary } from "../../abilityPolicy";
import type { ModelProviderRef, ModelRequest } from "../../model";
import { DELEGATED_TASK_PROMPT, NIMBLINGS_BASE_PROMPT, OUTSIDE_GRAPH_NOTICES_PROMPT } from "../../prompts";
import type { SessionDbHandle } from "../../storage";
import { prepareAINodeModelRequest } from "../flowRuns/nodes/aiNodeModelHistory";
import { callerFlowRunIdOf } from "./backgroundCallDenial";
import { readTurnInterruptOpening } from "../control/turnInterruptOpening";

/**
 * The request of a Teammate's (or an AINode agent's) Turn outside a node: direct chat or a delegated task.
 * It is built exactly like the conversation's AINode visits (same instructions, tools, project context, node
 * tasks and history renderer), so moving between node work and chat keeps the cached prefix. Only what the Turn
 * may call differs: node tools stay listed and are refused here.
 */
export function buildConversationTurnRequest(input: {
	db: SessionDbHandle;
	turn: { turn_id: string; conversation_id: string; actor_id: string };
	model: ModelProviderRef;
	modelLimits?: ModelLimitsOverrides;
	inference?: ModelRequest["inference"];
	baseInstructions?: string;
	role: { title: string; text: string };
	actorKind: "teammate" | "ordinary_agent";
	sessionProjectContext?: string;
	teammateCatalog?: string;
	sessionProjectContextTitle?: string;
	/** Decides the listed tools: the same list the conversation's AINode visits show. */
	listPolicy: EffectiveAbilityPolicy;
	/** Decides what this Turn may call. */
	callablePolicy: EffectiveAbilityPolicy;
	toolSpecs: readonly ModelToolSpec[];
	skillCandidates: readonly SkillCandidateSummary[];
	loadedSkillFragments: readonly LoadedSkillFragmentSnapshot[];
	/** A delegated task opens with one line saying where its result goes. */
	delegated?: boolean;
}): { request: ModelRequest; visibleToolIds: ReadonlySet<string>; listedToolIds: ReadonlySet<string> } {
	const abilityScope = {
		nodeKind: "AINode" as const,
		actorKind: input.actorKind,
		actorId: input.turn.actor_id,
		conversationId: input.turn.conversation_id,
		turnId: input.turn.turn_id,
		toolCatalog: { specs: [...input.toolSpecs] },
		skillCandidates: input.skillCandidates,
		listNodeTools: true,
	};
	const allowedSkills = selectLoadedSkillFragments({ loadedFragments: input.loadedSkillFragments, effectivePolicy: input.listPolicy }).fragments;
	const { request: built } = buildStaticAINodeModelRequest({
		model: input.model,
		limits: resolveModelLimits(input.model, input.modelLimits),
		...(input.inference ? { inference: input.inference } : {}),
		requestProvenance: {
			session_id: input.db.session.session_id,
			conversation_id: input.turn.conversation_id,
			turn_id: input.turn.turn_id,
			actor_id: input.turn.actor_id,
		},
		baseInstructions: input.baseInstructions ?? NIMBLINGS_BASE_PROMPT,
		actorDefinition: { actorKind: input.actorKind, title: input.role.title, text: input.role.text },
		sessionProjectContext: input.sessionProjectContext,
		teammateCatalog: input.actorKind === "teammate" ? input.teammateCatalog : undefined,
		sessionProjectContextTitle: input.sessionProjectContextTitle,
		sessionProjectRoot: input.db.session.project_root,
		// Loaded Skills follow the listed tools, as in the conversation's AINode visits.
		loadedSkillFragments: allowedSkills.length ? allowedSkills : undefined,
		abilities: { ...abilityScope, model: input.model, effectivePolicy: input.listPolicy },
		output: {},
	});
	const callable = buildPolicyFilteredAbilityLayer({ ...abilityScope, listNodeTools: false, model: input.model, effectivePolicy: input.callablePolicy })
		.visible.toolIds.filter((toolId) => !NODE_ONLY_TOOL_IDS.has(toolId) && !isFlowRunVariableToolId(toolId));
	// The tools stay the conversation's; a call this Turn may not make is refused, and nothing in the request says so.
	const openingText = input.delegated ? DELEGATED_TASK_PROMPT : "";
	const opening: ModelInputItem[] = openingText
		? [{ kind: "context", role_hint: "user", layer: "graph_run_frame", title: "", text: openingText, priority: 6, provenance: { component: "llm-context" } }]
		: [];
	// A named Teammate outside any node also gets the rules for runtime notices; it is the one that can start
	// background work and receive notices. A Turn whose chain holds a node Turn (a task a node handed on) and a node
	// agent without a Teammate cannot, so their request stays as in the node visits. The rules sit next to the
	// abilities, after the history, so the base, role, project context and earlier history stay the same prefix.
	const namedOutsideNodes = input.actorKind === "teammate" && callerFlowRunIdOf(input.db, input.turn.turn_id) === undefined;
	const notices: ModelInputItem[] = namedOutsideNodes
		? [{ kind: "instruction", role_hint: "developer", layer: "policy_filtered_abilities", ...OUTSIDE_GRAPH_NOTICES_PROMPT,
			priority: POLICY_FILTERED_ABILITIES_LAYER_PRIORITY, provenance: { component: "config", ref: "teammate-outside-node-notices" } }]
		: [];
	const historyAt = built.input.findIndex((item) => item.layer === "policy_filtered_abilities" || item.layer === "output_contract");
	const at = historyAt < 0 ? built.input.length : historyAt;
	const withOpening = [...built.input.slice(0, at), ...opening, ...notices, ...built.input.slice(at)];
	const interrupt = namedOutsideNodes ? readTurnInterruptOpening(input.db, input.turn.turn_id) : undefined;
	const request = prepareAINodeModelRequest(input.db, input.turn.turn_id, { ...built, input: withOpening }, interrupt);
	return { request, visibleToolIds: new Set(callable), listedToolIds: new Set(request.tools?.map(tool => tool.id)) };
}

/** Tools that act on the node a Turn runs in; outside a node they are listed but refused. */
const NODE_ONLY_TOOL_IDS: ReadonlySet<string> = new Set([AI_NODE_COMPLETE_TOOL_ID, AI_NODE_FAIL_TOOL_ID]);

/** Why a node tool was refused outside a node. */
export function nodeOnlyToolRefusal(toolId: string): string | undefined {
	if (!NODE_ONLY_TOOL_IDS.has(toolId) && !isFlowRunVariableToolId(toolId)) return undefined;
	return `No tool handlers ran. ${toolId} works only during an AINode visit, and this Turn is not one; reply in text instead.`;
}
