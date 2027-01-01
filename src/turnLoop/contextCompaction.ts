import { copyTurnSteerSelection, getTurnSteerSelection, outputReserveTokens, resolveModelLimits } from "../core";
import { fitModelRequestToBudget, ModelContextBudgetError } from "../modelContext";
import { CONTEXT_COMPACTION_REQUEST_PROMPT, CONTEXT_COMPACTION_RESULT_CONTRACT } from "../prompts";
import { USER_INPUT_REQUEST_TOOL_ID } from "../tools";
import {
	contextItemIsCurrentVisit,
	contextItemIsRequired,
	estimateContextItemTokens,
	markModelRequestForRecordingNormalization,
	markRequiredContextItem,
	type ModelInputItem,
	type ModelRequest,
	type OwningActorHistoryItem,
} from "../modelContext";

/** Title the model sees above a continuation checkpoint in later requests. */
export const CONTEXT_CHECKPOINT_TITLE = "Earlier context checkpoint";

export const CONTEXT_CHECKPOINT_PREAMBLE =
	"An earlier model produced this continuation checkpoint of the work so far in this conversation. Build on it instead of redoing finished work; later messages and tool results below take precedence.";

/** Output room for a checkpoint: reasoning models spend part of it before the text. */
const COMPACTION_MAX_OUTPUT_TOKENS = 16_384;

/**
 * A compaction request that the provider can mostly serve from its prompt cache: the conversation's next normal
 * request (instructions, tool definitions, earlier items), plus one final user message asking for the checkpoint.
 * tool_choice "none" keeps the tools in view without letting the model call them. Left out: the changing
 * read-progress reminder at the end, and the selected pending Guide's text and images together with its selection;
 * the Guide stays pending and is applied as written by the first ordinary request after compaction.
 */
export function buildContextCompactionRequestFrom(request: ModelRequest): ModelRequest {
	const guideItems = new Set(getTurnSteerSelection(request)?.input_item_ids ?? []);
	const prompt = CONTEXT_COMPACTION_REQUEST_PROMPT();
	const ask = markRequiredContextItem<ModelInputItem>({
		kind: "instruction",
		role_hint: "user",
		layer: "owning_actor_history",
		title: prompt.title,
		text: prompt.text,
		priority: 9,
		provenance: { component: "llm-context", ref: "context-compaction-request" },
	});
	const next: ModelRequest = {
		...request,
		input: [...request.input.filter((item) => item.provenance?.ref !== "runtime-tool-read-progress" && !guideItems.has(item.provenance?.ref ?? "")), ask],
		tool_choice: "none",
		output_contract: {
			result_text_required: true,
			input_request_tool: USER_INPUT_REQUEST_TOOL_ID,
			completion_tools: [],
			result_contract_text: CONTEXT_COMPACTION_RESULT_CONTRACT,
		},
		// Never more output room than the normal request reserves, so the same input still fits.
		inference: { ...request.inference, max_tokens: Math.min(COMPACTION_MAX_OUTPUT_TOKENS,
			outputReserveTokens(request.limits ?? resolveModelLimits(request.model), request.inference?.max_tokens)) },
	};
	markModelRequestForRecordingNormalization(next, { source: "llm_context_builder" });
	// Guides are neither summarised nor applied here. The next ordinary request
	// selects current pending input again, including Guides arriving during this call.
	return next;
}

/** How a persisted checkpoint re-enters later requests of the same conversation. */
export function contextCheckpointHistoryItem(input: {
	turnId: string;
	itemId: string;
	checkpointText: string;
	completedAt?: string;
}): OwningActorHistoryItem {
	return {
		turnId: input.turnId,
		role: "user",
		text: `${CONTEXT_CHECKPOINT_TITLE}\n\n${CONTEXT_CHECKPOINT_PREAMBLE}\n\n${input.checkpointText.trim()}`,
		itemId: input.itemId,
		...(input.completedAt ? { completedAt: input.completedAt } : {}),
	};
}

/** The checkpoint text a completed compaction response must contain. */
export function compactionCheckpointText(response: { status: string; assistant_text?: string; tool_calls?: readonly unknown[] }): string {
	if (response.status !== "completed") throw new Error(`Context compaction ended ${response.status}.`);
	if ((response.tool_calls?.length ?? 0) > 0) throw new Error("Context compaction may not call tools.");
	const text = response.assistant_text?.trim();
	if (!text) throw new Error("Context compaction returned no checkpoint text.");
	return text;
}

/** The durable ids a rendered history item stands for: its Item id, or its tool call and invocation ids. */
export function contextItemIds(item: ModelInputItem): string[] {
	return [item.provenance?.ref, item.tool_result?.toolCallId, item.tool_result?.toolInvocationId].filter((id): id is string => Boolean(id));
}

/** Whether a request (after the final model selection) fits its model's input budget as it is. */
export function requestFitsBudget(request: ModelRequest, calibration: (model: ModelRequest["model"]) => { calibration?: number }, imageMissing?: import("../core").InputImageResolver["imageMissing"]): boolean {
	try {
		fitModelRequestToBudget(request, { ...calibration(request.model), imageMissing });
		return true;
	} catch (error) {
		if (error instanceof ModelContextBudgetError) return false;
		throw error;
	}
}

/** History a checkpoint could stand for: everything in the conversation history except this call's own input. */
function summarisable(item: ModelInputItem): boolean {
	return item.layer === "owning_actor_history" && !contextItemIsRequired(item) && !contextItemIsCurrentVisit(item);
}

/** A compaction call only pays off when the history it would replace is a real share of the threshold. */
const MIN_HISTORY_SHARE_OF_THRESHOLD = 0.1;

/**
 * Whether a request that reached the compaction threshold has enough history for a checkpoint to matter. When the
 * instructions, tools and current input alone fill most of the window, summarising a little history would only
 * spend a call and move the cached prefix. The budget check is separate: a request that does not fit always compacts.
 */
export function compactionWorthwhile(request: ModelRequest, thresholdTokens: number, imageMissing?: import("../core").InputImageResolver["imageMissing"]): boolean {
	const history = request.input.reduce((sum, item) => summarisable(item) ? sum + estimateContextItemTokens(item, imageMissing) : sum, 0);
	return history >= Math.ceil(thresholdTokens * MIN_HISTORY_SHARE_OF_THRESHOLD);
}

/**
 * The compaction request that fits: the normal request plus the checkpoint request, or else the same without
 * the newest step — the latest work ModelCall's response and tool results, left out whole so a reasoning item
 * never loses the calls it led to; that step then stays verbatim after the checkpoint. After a provider refused
 * the normal request, the full version is not tried again. Nothing else is left out: what the summariser does
 * not see must stay verbatim, so a request that still does not fit is a clear failure.
 */
export function selectContextCompactionRequest(input: {
	request: ModelRequest;
	latestResponseIds: ReadonlySet<string>;
	afterContextFailure: boolean;
	fits: (candidate: ModelRequest) => boolean;
}): { kind: "selected"; compactionRequest: ModelRequest; leftOut: ReadonlySet<ModelInputItem> } | { kind: "failed"; reason: string } {
	if (!input.afterContextFailure) {
		const full = buildContextCompactionRequestFrom(input.request);
		if (input.fits(full)) return { kind: "selected", compactionRequest: full, leftOut: new Set() };
	}
	const leftOut = new Set(input.request.input.filter((item) => item.layer === "owning_actor_history" && contextItemIds(item).some((id) => input.latestResponseIds.has(id))));
	if (leftOut.size > 0) {
		const withoutLatest: ModelRequest = { ...input.request, input: input.request.input.filter((item) => !leftOut.has(item)) };
		copyTurnSteerSelection(input.request, withoutLatest);
		const reduced = buildContextCompactionRequestFrom(withoutLatest);
		if (input.fits(reduced)) return { kind: "selected", compactionRequest: reduced, leftOut };
	}
	return { kind: "failed", reason: "even the history before the newest step does not fit the model's input budget" };
}
