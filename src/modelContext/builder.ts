import { registerReadProgressScope, renderToolReadProgressWarning } from "./toolReadProgress";
import { isFlowRunVariableToolId } from "../tools";
import { MAX_TOOL_RESULT_PROJECTION_BYTES, renderBoundedToolResultFollowup, renderWholeToolResultFollowup, toolResultProviderBytes } from "./toolResultProjection";
import { attachToolResultProjection } from "./historyCompactionMetadata";
import {
	AI_NODE_VISIT_PROMPT,
	BASE_INSTRUCTIONS_PROMPT,
	REPAIR_CONTEXT_PROMPT,
	SESSION_PROJECT_PROMPT,
	type PromptSegment,
} from "../prompts";
import { buildPolicyFilteredAbilityLayer } from "./abilities";
import { resolveModelLimits, toolOutputByteLimit } from "../core";
import {
	renderLoadedSkillFragments,
	selectLoadedSkillFragments,
} from "./loadedSkills";
import { buildOutputContractLayer } from "./outputContract";
import {
	type InternalRecordingNormalizationAuthority,
	type InternalRecordingNormalizationSpan,
	markModelInputItemForRecordingNormalization,
	markModelRequestForRecordingNormalization,
} from "./recordingNormalization";
import {
	type BuildStaticAINodeModelRequestInput,
	type BuildStaticAINodeModelRequestResult,
	type ContextLayerName,
	AI_NODE_CURRENT_TURN_RANK,
	FIXED_AI_NODE_CONTEXT_LAYER_ORDER,
	type ModelInputItem,
	type ModelRequestProvenance,
	type OwningActorHistoryItem,
	type TextSnapshot,
	type ToolResultFollowupSnapshot,
} from "./types";

export function buildStaticAINodeModelRequest(
	input: BuildStaticAINodeModelRequestInput,
): BuildStaticAINodeModelRequestResult {
	const abilityLayer = buildPolicyFilteredAbilityLayer({
		...input.abilities,
		model: input.model,
	});
	const loadedSkills = selectLoadedSkillFragments({
		loadedFragments: input.loadedSkillFragments,
		effectivePolicy: input.abilities.effectivePolicy,
	});
	const outputLayer = buildOutputContractLayer({
		...input.output,
		availableToolIds:
			input.output.availableToolIds ?? abilityLayer.visible.toolIds,
	});
	const limits = input.limits ?? resolveModelLimits(input.model);
	const toolBytes = toolOutputByteLimit(limits);
	// Earlier Turns stay in the cached prefix; the current Turn (from its first
	// history entry on) follows this visit's opening line and handoff.
	const history = input.owningActorHistory ?? [];
	const currentTurnId = input.requestProvenance.turn_id;
	const currentStart = currentTurnId ? history.findIndex((entry) => entry.turnId === currentTurnId) : -1;
	const pastHistoryItems = renderOwningActorHistoryItems(currentStart < 0 ? history : history.slice(0, currentStart), toolBytes, input.model);
	const currentTurnItems = [
		...renderOwningActorHistoryItems(currentStart < 0 ? [] : history.slice(currentStart), toolBytes, input.model),
		...renderToolResultFollowupsWithin(input.toolResultFollowups, toolBytes),
	];
	const items: ModelInputItem[] = [
		renderBaseInstructions(input.baseInstructions),
		renderActorDefinition(input.actorDefinition),
		...renderToolReadProgressWarning(input.toolResultFollowups ?? []),
		renderSessionProjectContext(
			input.sessionProjectContext,
			input.sessionProjectRoot,
			input.sessionProjectContextTitle,
		),
		...teammateCatalogItems(input.teammateCatalog),
		...renderNodeTasks(input.nodeTasks),
		...renderVisit(input.visit),
		...renderRepairContext(input.repairContext),
		...pastHistoryItems,
		...currentTurnItems,
		abilityLayer.item,
		...renderLoadedSkillFragments(loadedSkills),
		outputLayer.item,
	];
	const request = {
		model: input.model,
		limits,
		input: orderByFixedLayer(items, new Set(currentTurnItems)),
		tools: abilityLayer.tools,
		output_contract: outputLayer.contract,
		inference: input.inference,
		provenance: input.requestProvenance,
		recording: input.recording,
	};
	registerReadProgressScope(request, input.toolResultFollowups ?? []);
	markModelRequestForRecordingNormalization(request, {
		source: "llm_context_builder",
	});

	return { request };
}

/** The node tasks, once near the start of the conversation; a request outside any Graph may have none. */
function renderNodeTasks(input: BuildStaticAINodeModelRequestInput["nodeTasks"]): ModelInputItem[] {
	if (!input) return [];
	return [item({ kind: "context", role_hint: "user", layer: "node_tasks", title: input.title, text: input.text })];
}

function renderBaseInstructions(
	input: TextSnapshot | undefined,
): ModelInputItem {
	return item({
		kind: "instruction",
		role_hint: "system",
		layer: "base_instructions",
		...renderPromptSegment(BASE_INSTRUCTIONS_PROMPT(snapshotText(input))),
	});
}

/** The role text (TEAMMATE_IDENTITY_PROMPT and the like), already rendered by the caller. */
function renderActorDefinition(
	input: BuildStaticAINodeModelRequestInput["actorDefinition"],
): ModelInputItem {
	return item({
		kind: "instruction",
		role_hint: "developer",
		layer: "actor_definition",
		title: input?.title ?? "Role",
		text: snapshotText(input?.text) ?? "No role text was supplied.",
	});
}

/** A separate baseline item. Only the project block carries workspace recording spans. */
export function teammateCatalogItems(text?: string): ModelInputItem[] {
	return text ? [{
		kind: "context", role_hint: "user", layer: "session_project_context",
		title: "Project Teammate catalog", text, priority: 3.5, provenance: { component: "config" },
	}] : [];
}

function renderSessionProjectContext(
	input: TextSnapshot | undefined,
	projectRoot?: string,
	contextTitle?: string,
): ModelInputItem {
	const segment = SESSION_PROJECT_PROMPT({
		projectRoot,
		contextText: snapshotText(input),
		contextTitle,
		mode: "ainode",
	});
	const workspaceSpans = (segment.references ?? [])
		.filter((reference) => reference.kind === "workspace")
		.map((reference) => ({
			rule_id: "captain_project_path" as const,
			start: reference.start,
			end: reference.end,
		}));
	return item({
		kind: "context",
		// Project documents are context the model reads, not policy: a user message, like Codex's AGENTS.md.
		role_hint: "user",
		layer: "session_project_context",
		title: segment.title,
		text: segment.text,
		...(workspaceSpans.length
			? {
				recordingNormalization: {
					source: "runtime_project_context" as const,
					text_spans: workspaceSpans,
				},
			}
			: {}),
	});
}

/** The visit's opening line; a Turn that continues a visit (an answer to the node's question) has none. */
function renderVisit(input: BuildStaticAINodeModelRequestInput["visit"]): ModelInputItem[] {
	if (!input) return [];
	return [item({ kind: "context", role_hint: "user", layer: "graph_run_frame", ...renderPromptSegment(AI_NODE_VISIT_PROMPT(input)) })];
}

function renderRepairContext(
	input: BuildStaticAINodeModelRequestInput["repairContext"],
): ModelInputItem[] {
	if (!input) return [];
	return [
		item({
			kind: "repair",
			role_hint: "user",
			layer: "graph_run_frame",
			...renderPromptSegment(
				REPAIR_CONTEXT_PROMPT({
					repairAttempt: input.repairAttempt,
					guardKind: input.guardKind,
					guardId: input.guardCheckId,
					reason: input.failureReason,
					expected: snapshotText(input.expectedShape),
					hint: snapshotText(input.repairHint),
					diagnostics: input.diagnostics,
				}),
			),
		}),
	];
}

/**
 * History always enters the request as native items: one message per entry and a
 * real call/result pair per tool result. A flattened transcript would land in the
 * provider's system text, hide tool history from the model and break cache prefixes.
 */
function renderOwningActorHistoryItems(
	history: readonly OwningActorHistoryItem[] | undefined,
	toolBytes?: number,
	model?: { provider_id: string; model_id: string },
): ModelInputItem[] {
	if (!history?.length) return [];
	// Reasoning items of every model stay in history; the final model selection and the provider adapter drop foreign ones.
	return history
		.map((entry) => entry.toolResult ? renderToolResultFollowup(entry.toolResult, toolBytes, false) : entry.reasoning ? renderReasoningHistoryItem(entry, entry.reasoning) : ({
		kind: "history",
		role_hint: entry.role === "system" ? "developer" : entry.role,
		layer: "owning_actor_history",
		text: entry.text,
		...(entry.role === "assistant" && entry.message_phase ? { message_phase: entry.message_phase } : {}),
		...(entry.content ? { content: entry.content } : {}),
		provenance: {
			component: "messages",
			...(entry.itemId ? { ref: entry.itemId } : {}),
		},
		priority: layerPriority("owning_actor_history"),
	}));
}

/** Provider reasoning items re-enter as native reasoning input; adapters drop them for other models. */
export function renderReasoningHistoryItem(entry: OwningActorHistoryItem, reasoning: NonNullable<OwningActorHistoryItem["reasoning"]>): ModelInputItem {
	return {
		kind: "reasoning",
		role_hint: "assistant",
		layer: "owning_actor_history",
		text: "",
		reasoning,
		provenance: { component: "messages", ...(entry.itemId ? { ref: entry.itemId } : {}) },
		priority: layerPriority("owning_actor_history"),
	};
}

export function renderToolResultFollowups(
	followups: readonly ToolResultFollowupSnapshot[] | undefined,
	maxBytes?: number,
): ModelInputItem[] {
	return (followups ?? []).map((result) => renderToolResultFollowup(result, maxBytes));
}

/** Ordinary projection under the model's tool-output cap; oversized arguments may still be omitted. */
export function renderToolResultFollowupsWithin(
	followups: readonly ToolResultFollowupSnapshot[] | undefined,
	maxBytes: number,
): ModelInputItem[] {
	return (followups ?? []).map((result) => renderToolResultFollowup(result, maxBytes, false));
}

function renderToolResultFollowup(result: ToolResultFollowupSnapshot, maxBytes?: number, preserveToolArguments = maxBytes !== undefined): ModelInputItem {
	// A Flow variable value is bounded at every write, so it is normally sent whole; one
	// that still does not fit this model's cap is shortened like any other result and
	// marked as shortened, instead of letting the whole request fail later.
	const whole = result.ok && isFlowRunVariableToolId(result.toolId) ? renderWholeToolResultFollowup(result) : undefined;
	const { followup, segment } = whole && toolResultProviderBytes(whole.followup, whole.segment) <= (maxBytes ?? MAX_TOOL_RESULT_PROJECTION_BYTES) - 1024
		? whole
		: renderBoundedToolResultFollowup(result, { maxBytes, preserveToolArguments });
	// The durable result Item id is request provenance only; it never travels inside the provider-facing projection.
	const sent = followup.resultItemId === undefined ? followup : (({ resultItemId: ignoredDurableResultId, ...rest }) => rest)(followup);
	return attachToolResultProjection(item({
		kind: "tool_result",
		role_hint: "tool",
		layer: "owning_actor_history",
		tool_result: sent,
		...(result.resultItemId ? { provenanceRef: result.resultItemId } : {}),
		...renderPromptSegment(segment),
	}), result);
}

function item(input: {
	kind: ModelInputItem["kind"];
	role_hint: ModelInputItem["role_hint"];
	layer: ContextLayerName;
	title: string;
	text: string;
	tool_result?: ModelInputItem["tool_result"];
	/** Durable Item id this rendered item stands for (set before any normalization marking). */
	provenanceRef?: string;
	recordingNormalization?: InternalRecordingNormalizationAuthority;
}): ModelInputItem {
	const { recordingNormalization, provenanceRef, ...visibleInput } = input;
	const result: ModelInputItem = {
		...visibleInput,
		provenance: { component: "llm-context", ...(provenanceRef ? { ref: provenanceRef } : {}) },
		priority: layerPriority(input.layer),
	};
	return recordingNormalization
		? markModelInputItemForRecordingNormalization(
				result,
				recordingNormalization,
			)
		: result;
}

function renderPromptSegment(segment: PromptSegment): {
	title: string;
	text: string;
	recordingNormalization?: InternalRecordingNormalizationAuthority;
} {
	const { references, ...visible } = segment;
	const spans: InternalRecordingNormalizationSpan[] = (references ?? [])
		.filter((reference) => reference.kind === "runtime")
		.map((reference) => ({
			rule_id: "rendered_runtime_reference",
			start: reference.start,
			end: reference.end,
		}));
	return {
		...visible,
		...(spans.length
			? {
					recordingNormalization: {
						source: "llm_context_builder" as const,
						text_spans: spans,
					},
				}
			: {}),
	};
}

function snapshotText(input: TextSnapshot | undefined): string | undefined {
	if (input === undefined || (Array.isArray(input) && input.length === 0))
		return undefined;
	return typeof input === "string" ? input : input.join("\n");
}

function orderByFixedLayer(items: readonly ModelInputItem[], currentTurn: ReadonlySet<ModelInputItem>): ModelInputItem[] {
	return [...items].sort((left, right) => {
		const layerDelta = itemLayerPriority(left, currentTurn) - itemLayerPriority(right, currentTurn);
		if (layerDelta !== 0) return layerDelta;
		return left.priority - right.priority;
	});
}

function itemLayerPriority(item: ModelInputItem, currentTurn: ReadonlySet<ModelInputItem>): number {
	// The runtime read-progress reminder changes between calls; it stays the last
	// message so the cached prefix (instructions, context, history) is unaffected.
	if (item.provenance?.ref === "runtime-tool-read-progress") return FIXED_AI_NODE_CONTEXT_LAYER_ORDER.length + 1;
	if (currentTurn.has(item)) return AI_NODE_CURRENT_TURN_RANK;
	return layerPriority(item.layer);
}

function layerPriority(layer: ContextLayerName): number {
	return FIXED_AI_NODE_CONTEXT_LAYER_ORDER.indexOf(layer) + 1;
}
