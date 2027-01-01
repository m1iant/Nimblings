import { createHash } from "node:crypto";
import { refreshProjectedReadProgress } from "./toolReadProgress";
import { copyTurnSteerSelection, quoteAttachmentLabelValue, type ModelImagePart } from "../core";
import {
	getModelRequestRecordingNormalizationAuthority,
	markModelRequestForRecordingNormalization,
} from "./recordingNormalization";
import { contextItemIsCurrentVisit, contextItemIsKeptHistory, contextItemIsRequired, contextToolResultBatch, contextToolResultSource, markRequiredContextItem } from "./historyCompactionMetadata";
import { renderToolResultFollowups, renderToolResultFollowupsWithin } from "./builder";
import { isNativeToolResult, MAX_TOOL_RESULT_PROJECTION_BYTES, ToolResultProjectionBudgetError, toolResultProviderBytes, toolResultProviderOutput } from "./toolResultProjection";
import { type ModelLimits, modelInputTokenBudget, outputReserveTokens, resolveModelLimits, toolOutputByteLimit } from "../core";
import type { ModelInputItem, ModelRequest } from "./types";

/**
 * Application estimates, not a provider tokenizer claim. Four UTF-8 bytes per
 * token is the working ratio for English prose and JSON; the caller can pass a
 * calibration factor measured from the previous response's real usage.
 */
export const ESTIMATED_BYTES_PER_TOKEN = 4;

export type ModelContextFixedParts = {
	instructions_tokens: number;
	tools_tokens: number;
	context_tokens: number;
	current_input_tokens: number;
	image_count: number;
};

export type ModelContextBudgetDetail = {
	estimated_input_tokens: number;
	output_reserve_tokens: number;
	budget_tokens: number;
	context_window_tokens: number;
	protected_tokens: number;
	history_tokens: number;
	recoverable_history_tokens: number;
	fixed_parts: ModelContextFixedParts;
	fixed_input_fingerprint: string;
	model_id: string;
	limits_source: ModelLimits["source"];
	/** history_exceeds_budget: compacting the history would make the request fit; the caller compacts. */
	reason: "fixed_input_exceeds_window" | "protected_input_exceeds_window" | "history_exceeds_budget";
};
export class ModelContextBudgetError extends Error {
	readonly code = "MODEL_CONTEXT_FIXED_INPUT_TOO_LARGE";
	constructor(readonly detail: ModelContextBudgetDetail) {
		super(budgetErrorMessage(detail));
		this.name = "ModelContextBudgetError";
	}
}

function budgetErrorMessage(detail: ModelContextBudgetDetail): string {
	const parts = detail.fixed_parts;
	const breakdown = `instructions ≈${parts.instructions_tokens}, tool definitions ≈${parts.tools_tokens}, project/session context ≈${parts.context_tokens}, current input ≈${parts.current_input_tokens}${parts.image_count ? ` (${parts.image_count} images)` : ""}`;
	if (detail.reason === "history_exceeds_budget")
		return `The conversation needs approximately ${detail.estimated_input_tokens} input tokens, more than the ${detail.budget_tokens}-token input budget of ${detail.model_id}; its history must be compacted before this call.`;
	if (detail.reason === "protected_input_exceeds_window")
		return `The current input and its latest tool results need approximately ${detail.protected_tokens} input tokens, more than the ${detail.budget_tokens}-token input budget of ${detail.model_id} (window ${detail.context_window_tokens}, ${detail.output_reserve_tokens} reserved for output). Fixed parts: ${breakdown}. Shorten the current message, reduce attached images, or select a model with a larger context.`;
	return `The fixed request parts alone need approximately ${detail.protected_tokens} input tokens, more than the ${detail.budget_tokens}-token input budget of ${detail.model_id} (window ${detail.context_window_tokens}, ${detail.output_reserve_tokens} reserved for output). Fixed parts: ${breakdown}. Shrink the project instructions file, reduce attached images, or select a model with a larger context.`;
}

type ImageMissing = (image: ModelImagePart) => boolean;
export type ContextBudgetOptions = {
	imageMissing?: ImageMissing;
	requiredItemIds?: readonly string[];
	/** Per-model limits; defaults to `request.limits` or the built-in table. */
	limits?: ModelLimits;
	/** actual_input_tokens / estimated_input_tokens measured on the previous response of this conversation. */
	calibration?: number;
};

function requestModelLimits(request: ModelRequest, options: Pick<ContextBudgetOptions, "limits"> = {}): ModelLimits {
	return options.limits ?? request.limits ?? resolveModelLimits(request.model);
}

/** Input budget for this request: the model window minus its output reserve. */
export function modelRequestInputBudget(request: ModelRequest, options: Pick<ContextBudgetOptions, "limits"> = {}): number {
	return modelInputTokenBudget(requestModelLimits(request, options), request.inference?.max_tokens);
}

export function estimateModelRequestInputTokens(request: ModelRequest, imageMissing?: ImageMissing): number {
	return fixedRequestTokens(request) + request.input.reduce((sum, item) => sum + estimateContextItemTokens(item, imageMissing), 0);
}

export function estimateContextItemTokens(item: ModelInputItem, imageMissing?: ImageMissing): number {
	if (item.kind === "reasoning" && item.reasoning) {
		// Encrypted reasoning expands to the original reasoning tokens on the provider side; the
		// ciphertext length is the only size signal available here.
		return 24 + estimateTextTokens(item.reasoning.encrypted_content ?? "") + estimateTextTokens(item.reasoning.summary.join("\n"));
	}
	const result = item.tool_result;
	if (item.kind === "tool_result" && result && isNativeToolResult(result)) {
		return 24 + estimateTextTokens(JSON.stringify(result.toolArguments ?? {}))
			+ estimateTextTokens(toolResultProviderOutput(result))
			+ (result.images ?? []).reduce((sum, image) => sum + imageTokens(image, imageMissing), 0);
	}
	if (item.content !== undefined) return 12 + item.content.reduce((sum, part) => sum +
		(part.type === "text" ? estimateTextTokens(part.text) : part.type === "file" ? attachmentLabelTokens(part) : imageTokens(part, imageMissing)), 0);
	return 12 + estimateTextTokens(item.text) + estimateTextTokens(item.title ?? "")
		+ (result?.images ?? []).reduce((sum, image) => sum + imageTokens(image, imageMissing), 0);
}

/** Size of the project-instruction items a request carries; recorded beside each call's usage so later calls can measure growth. */
export function estimateModelRequestProjectContextTokens(request: ModelRequest, imageMissing?: ImageMissing): number {
	return request.input.reduce((sum, item) => item.layer === "session_project_context" ? sum + estimateContextItemTokens(item, imageMissing) : sum, 0);
}

/** Sizes of the parts that history compaction can never remove. */
export function estimateModelRequestFixedParts(
	request: ModelRequest,
	options: Pick<ContextBudgetOptions, "requiredItemIds" | "imageMissing"> = {},
): ModelContextFixedParts & { total_tokens: number } {
	const { imageMissing } = options;
	let instructions = 0, context = 0, current = 0, images = 0;
	const required = new Set(options.requiredItemIds);
	const lastUser = request.input.findLast((item) => item.layer === "owning_actor_history" && item.role_hint === "user");
	for (const item of request.input) {
		const tokens = estimateContextItemTokens(item, imageMissing);
		if (item.layer === "owning_actor_history") {
			if (item === lastUser || contextItemIsRequired(item) || (item.provenance?.ref !== undefined && required.has(item.provenance.ref))) {
				current += tokens;
				images += (item.content ?? []).filter((part) => part.type === "image" && !imageMissing?.(part)).length;
			}
			continue;
		}
		if (item.layer === "session_project_context" || item.layer === "node_tasks" || item.layer === "graph_run_frame") context += tokens;
		else instructions += tokens;
	}
	const tools = fixedRequestTokens(request);
	return { instructions_tokens: instructions, tools_tokens: tools, context_tokens: context, current_input_tokens: current, image_count: images,
		total_tokens: instructions + tools + context + current };
}

/** Stable identity of the fixed request parts: model, instruction/context texts and tool definitions. */
function fixedInputFingerprint(request: ModelRequest): string {
	const hash = createHash("sha256");
	hash.update(request.model.model_id, "utf8");
	for (const item of request.input) {
		if (item.layer === "owning_actor_history") continue;
		hash.update(`\n${item.layer}:${item.role_hint ?? ""}:${item.title ?? ""}\n${item.text}`, "utf8");
	}
	hash.update(`\ntools:${JSON.stringify(request.tools ?? [])}`, "utf8");
	return hash.digest("hex");
}

/**
 * The final request projection before dispatch. It never removes history: every tool result is
 * projected under the model's per-result cap, the read-progress reminder is refreshed and, when the
 * request is over budget, the newest unread tool batch is narrowed together. A request still over
 * budget throws ModelContextBudgetError: `history_exceeds_budget` when compacting the history would
 * make it fit (the caller compacts), otherwise the fixed parts or the current input alone are too large.
 */
export function fitModelRequestToBudget(request: ModelRequest, options: ContextBudgetOptions = {}): ModelRequest {
	const { imageMissing } = options;
	const limits = requestModelLimits(request, options);
	const reserve = outputReserveTokens(limits, request.inference?.max_tokens);
	const budget = modelInputTokenBudget(limits, request.inference?.max_tokens);
	const calibration = calibrationFactor(options);
	const scaled = (tokens: number) => Math.ceil(tokens * calibration);
	const refresh = (next: ModelRequest) => withProjectedInput(next, refreshProjectedReadProgress(next).input);
	let fitted = refresh(withProjectedInput(request, reprojectToolResults(request, limits).input));
	if (scaled(estimateModelRequestInputTokens(fitted, imageMissing)) <= budget) return fitted;
	const ids = new Set(options.requiredItemIds);
	const lastUser = fitted.input.findLast((item) =>
		item.layer === "owning_actor_history" && item.role_hint === "user" && !contextItemIsKeptHistory(item));
	const lastTool = fitted.input.findLast((item) =>
		item.kind === "tool_result");
	const latestBatch = lastTool ? contextToolResultBatch(lastTool) : undefined;
	const freshTools = new Set(fitted.input.filter((item) => item === lastTool || (latestBatch !== undefined
		&& item.kind === "tool_result" && contextToolResultBatch(item) === latestBatch)));
	// What compaction cannot replace: instructions, tools, project context, this message and Guides, the
	// visit's own frame and the newest unread tool batch. Everything else is history a checkpoint can cover.
	const isCurrent = (item: ModelInputItem) => item.layer !== "owning_actor_history" || contextItemIsRequired(item)
		|| (item.provenance?.ref !== undefined && ids.has(item.provenance.ref)) || item === lastUser || freshTools.has(item)
		|| contextItemIsCurrentVisit(item);
	const fixedParts = estimateModelRequestFixedParts(fitted, options);
	const currentTokens = () => fixedRequestTokens(fitted) + fitted.input.filter(isCurrent).reduce((sum, item) => sum + estimateContextItemTokens(item, imageMissing), 0);
	const historyTokens = () => fitted.input.filter((item) => !isCurrent(item)).reduce((sum, item) => sum + estimateContextItemTokens(item, imageMissing), 0);
	const detail = (reason: ModelContextBudgetDetail["reason"], protectedTokens: number): ModelContextBudgetDetail => ({
		estimated_input_tokens: scaled(estimateModelRequestInputTokens(fitted, imageMissing)), output_reserve_tokens: reserve,
		budget_tokens: budget, context_window_tokens: limits.context_window, protected_tokens: protectedTokens,
		history_tokens: historyTokens(), recoverable_history_tokens: historyTokens(),
		fixed_parts: fixedParts, fixed_input_fingerprint: fixedInputFingerprint(fitted),
		model_id: fitted.model.model_id, limits_source: limits.source, reason,
	});
	if (scaled(fixedParts.total_tokens) > budget)
		throw new ModelContextBudgetError(detail("fixed_input_exceeds_window", scaled(fixedParts.total_tokens)));
	// A newly completed sibling must reach the model at least once: narrow the fresh results together
	// before giving up; call IDs, arguments, status, images and file cursors stay authoritative.
	const narrowed = narrowFreshToolBatch(fitted, [...fitted.input], freshTools, isCurrent, Math.floor(budget / calibration), imageMissing);
	if (narrowed !== fitted.input) {
		fitted = refresh(withProjectedInput(fitted, narrowed));
		if (scaled(estimateModelRequestInputTokens(fitted, imageMissing)) <= budget) return fitted;
	}
	if (scaled(currentTokens()) > budget)
		throw new ModelContextBudgetError(detail("protected_input_exceeds_window", scaled(currentTokens())));
	throw new ModelContextBudgetError(detail("history_exceeds_budget", scaled(currentTokens())));
}


function calibrationFactor(options: Pick<ContextBudgetOptions, "calibration">): number {
	const value = options.calibration;
	if (value === undefined || !Number.isFinite(value) || value <= 0) return 1;
	// Bound the factor so one odd measurement cannot swing the budget by more than 3x.
	return Math.min(3, Math.max(1 / 3, value));
}

/**
 * Tool results were projected when history was read, possibly for another model. Once the final
 * model is known, any projection larger than that model's per-result byte cap is rendered again
 * from its original snapshot so the cap, the estimate and the dispatched bytes agree.
 */
function reprojectToolResults(request: ModelRequest, limits: ModelLimits): ModelRequest {
	const cap = toolOutputByteLimit(limits);
	let changed = false;
	const input = request.input.map((item) => {
		if (item.kind !== "tool_result" || !item.tool_result) return item;
		const source = contextToolResultSource(item);
		if (!source) return item;
		if (toolResultProviderBytes(item.tool_result, item) <= cap) return item;
		// Ordinary projection rules: oversized arguments may be omitted, exactly as at history read time.
		const [again] = renderToolResultFollowupsWithin([source], cap);
		if (!again) return item;
		if (contextItemIsRequired(item)) markRequiredContextItem(again);
		changed = true;
		return again;
	});
	return changed ? withProjectedInput(request, input) : request;
}

function withProjectedInput(request: ModelRequest, input: ModelInputItem[]): ModelRequest {
	if (input === request.input) return request;
	const next: ModelRequest = { ...request, input };
	const authority = getModelRequestRecordingNormalizationAuthority(request);
	if (authority) markModelRequestForRecordingNormalization(next, authority);
	copyTurnSteerSelection(request, next);
	return next;
}

function narrowFreshToolBatch(
	request: ModelRequest,
	units: ModelInputItem[],
	freshTools: Set<ModelInputItem>,
	isProtected: (item: ModelInputItem) => boolean,
	budget: number, imageMissing?: ImageMissing,
): ModelInputItem[] {
	const cost = () => fixedRequestTokens(request) + units.filter(isProtected).reduce((sum, item) => sum + estimateContextItemTokens(item, imageMissing), 0);
	for (let maxBytes = MAX_TOOL_RESULT_PROJECTION_BYTES / 2; freshTools.size && cost() > budget && maxBytes >= 4096; maxBytes /= 2) {
		units = units.map((item) => {
			if (!freshTools.has(item)) return item;
			const source = contextToolResultSource(item);
			if (!source) return item;
			try {
				const next = renderToolResultFollowups([source], maxBytes)[0];
				if (!next || estimateContextItemTokens(next, imageMissing) >= estimateContextItemTokens(item, imageMissing)) return item;
				next.provenance = item.provenance;
				if (contextItemIsRequired(item)) markRequiredContextItem(next);
				freshTools.delete(item);
				freshTools.add(next);
				return next;
			} catch (error) {
				if (!(error instanceof ToolResultProjectionBudgetError)) throw error;
				// Keep this identity/image/argument-heavy result intact. The caller's
				// existing fixed-input diagnostic handles a still-oversized batch.
				return item;
			}
		});
	}
	return units;
}

function fixedRequestTokens(request: ModelRequest): number {
	// JSON includes actual normalized schemas, descriptions and structured output.
	// Padding covers provider wrappers without pretending exact tokenization.
	return 64 + estimateTextTokens(JSON.stringify({ tools: request.tools ?? [], output_contract: request.output_contract ?? {} }));
}
/** The request estimator's size of a text: 4 UTF-8 bytes per token. */
export function estimateTextTokens(text: string): number { return Math.ceil(Buffer.byteLength(text, "utf8") / ESTIMATED_BYTES_PER_TOKEN); }
export function attachmentLabelTokens(part: { filename?: string }): number {
	return 24 + (part.filename ? estimateTextTokens(quoteAttachmentLabelValue(part.filename)) : 0);
}

function imageTokens(image: ModelImagePart, imageMissing?: ImageMissing): number {
	if (imageMissing?.(image)) return attachmentLabelTokens(image);
	return attachmentLabelTokens(image) + (image.detail === "low" ? 1_024 : Math.max(1_024, Math.ceil(image.width * image.height / 512)));
}
