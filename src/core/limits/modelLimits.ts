
import { MODEL_REASONING_EFFORTS, type ModelReasoningEffort } from "./modelOptions";

/**
 * Per-model context limits used for request budgeting, compaction triggers,
 * tool-output truncation and output caps. Like Codex, the window comes from the
 * Codex backend model catalog when that login is in use; the built-in table is
 * only the fallback for models the catalog does not describe. Settings choose
 * percentages of the window, never an absolute window.
 */
export type ModelLimits = {
	/** Total context window in tokens (input + output). */
	context_window: number;
	/** Maximum output tokens one response may produce. */
	max_output_tokens: number;
	/** Share of the window a request may use, in percent (Codex `effective_context_window_percent`, default 95). */
	usable_percent: number;
	/** Context size at which compaction runs, in percent of the window (Codex auto-compacts at 90). */
	compact_percent: number;
	/** Context size at which a new AINode visit compacts before its first model call, in percent of the window. */
	visit_compact_percent: number;
	/** Text budget for one tool result. Project conservatively as one UTF-8 byte per token; arguments/images are separate. */
	tool_output_token_limit: number;
	supports_reasoning_summaries: boolean;
	supports_reasoning_effort: boolean;
	/** Exact effort values advertised by the remote catalog for this model; empty means reasoning effort is unsupported. */
	supported_reasoning_efforts?: readonly ModelReasoningEffort[];
	/** Default effort advertised by the remote catalog when the request omits `reasoning.effort`. */
	default_reasoning_effort?: ModelReasoningEffort;
	/** Whether a request may carry images (Codex catalog `input_modalities` includes "image"). */
	image_input: boolean;
	/** Codex catalog `default_verbosity` for models with `support_verbosity`; sent as `text.verbosity`. */
	default_verbosity?: "low" | "medium" | "high";
	source: "builtin" | "settings" | "remote" | "default_unknown";
	/** Exact table key that produced these limits; the request model id when unknown. */
	matched_model_id: string;
};

export function normalizeReasoningEffort(value: unknown): ModelReasoningEffort | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim().toLowerCase();
	return (MODEL_REASONING_EFFORTS as readonly string[]).includes(trimmed)
		? (trimmed as ModelReasoningEffort)
		: undefined;
}

export function normalizeSupportedReasoningEfforts(values: unknown): ModelReasoningEffort[] | undefined {
	if (!Array.isArray(values)) return undefined;
	const seen = new Set<ModelReasoningEffort>();
	for (const item of values) {
		const normalized = normalizeReasoningEffort(item);
		if (normalized) seen.add(normalized);
	}
	return MODEL_REASONING_EFFORTS.filter((effort) => seen.has(effort));
}

/**
 * Pick a concrete fallback default effort when a provider advertises supported
 * reasoning efforts without declaring an explicit default: prefer `"medium"`,
 * otherwise pick the middle active tier.
 */
export function resolveFallbackReasoningEffort(
	supported: readonly ModelReasoningEffort[] | undefined,
): ModelReasoningEffort | undefined {
	if (!supported || supported.length === 0) return undefined;
	if (supported.includes("medium")) return "medium";
	const active = supported.filter((effort) => effort !== "none");
	const pool = active.length > 0 ? active : supported;
	return pool[Math.floor((pool.length - 1) / 2)];
}

export type ModelLimitsOverride = Partial<Omit<ModelLimits, "source" | "matched_model_id">>;

export type ModelLimitsOverrides = Readonly<Record<string, ModelLimitsOverride>>;

type BuiltinModelLimits = Omit<ModelLimits, "source" | "matched_model_id">;

export const DEFAULT_USABLE_PERCENT = 95;
export const DEFAULT_COMPACT_PERCENT = 90;
export const DEFAULT_VISIT_COMPACT_PERCENT = 30;
export const DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT = 10_000;

/** Conservative values for a model id that no table knows. */
export const UNKNOWN_MODEL_LIMITS: BuiltinModelLimits = {
	context_window: 128_000,
	max_output_tokens: 32_768,
	usable_percent: DEFAULT_USABLE_PERCENT,
	compact_percent: DEFAULT_COMPACT_PERCENT,
	visit_compact_percent: DEFAULT_VISIT_COMPACT_PERCENT,
	tool_output_token_limit: DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT,
	supports_reasoning_summaries: false,
	supports_reasoning_effort: false,
	image_input: false,
};

const openAiReasoning = (contextWindow: number, maxOutput: number): BuiltinModelLimits => ({
	context_window: contextWindow,
	max_output_tokens: maxOutput,
	usable_percent: DEFAULT_USABLE_PERCENT,
	compact_percent: DEFAULT_COMPACT_PERCENT,
	visit_compact_percent: DEFAULT_VISIT_COMPACT_PERCENT,
	tool_output_token_limit: DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT,
	supports_reasoning_summaries: true,
	supports_reasoning_effort: true,
	image_input: true,
});

const anthropic = (contextWindow: number, maxOutput: number): BuiltinModelLimits => ({
	context_window: contextWindow,
	max_output_tokens: maxOutput,
	usable_percent: DEFAULT_USABLE_PERCENT,
	compact_percent: DEFAULT_COMPACT_PERCENT,
	visit_compact_percent: DEFAULT_VISIT_COMPACT_PERCENT,
	tool_output_token_limit: DEFAULT_TOOL_OUTPUT_TOKEN_LIMIT,
	supports_reasoning_summaries: false,
	supports_reasoning_effort: false,
	image_input: true,
});

/**
 * Built-in table. Keys are exact model ids first; family prefixes (ending in
 * a dot or dash boundary) are matched when no exact entry exists.
 */
export const BUILTIN_MODEL_LIMITS: Readonly<Record<string, BuiltinModelLimits>> = {
	// Use standard Codex windows as fallback. The catalog can supply a different window.
	"gpt-6.2-sol": openAiReasoning(500_000, 128_000),
	"gpt-6.2-astra": openAiReasoning(272_000, 128_000),
	"gpt-6.1-terra": openAiReasoning(500_000, 128_000),
	"gpt-6-luna": openAiReasoning(272_000, 128_000),
	// OpenAI GPT-6 family (Codex catalog: 272K standard window; gpt-6.1-sol 500K, 2026-10-23).
	"gpt-6.1-sol": openAiReasoning(500_000, 128_000),
	"gpt-6-astra": openAiReasoning(272_000, 128_000),
	"gpt-6": openAiReasoning(272_000, 128_000),
	// OpenAI GPT-5.5/5.6 family (Codex catalog 2026-10-02: 272K window; 128K output).
	"gpt-5.6-sol": openAiReasoning(272_000, 128_000),
	"gpt-5.6-terra": openAiReasoning(272_000, 128_000),
	"gpt-5.6-luna": openAiReasoning(272_000, 128_000),
	"gpt-5.6": openAiReasoning(272_000, 128_000),
	"gpt-5.5": openAiReasoning(272_000, 128_000),
	// Older GPT-5 releases (public API: 400K window, 128K output).
	"gpt-5.4": openAiReasoning(400_000, 128_000),
	"gpt-5.2": openAiReasoning(400_000, 128_000),
	"gpt-5.1": openAiReasoning(400_000, 128_000),
	"gpt-5-codex": openAiReasoning(400_000, 128_000),
	"gpt-5": openAiReasoning(400_000, 128_000),
	// Current Anthropic Messages API limits.
	"claude-opus-5-5": anthropic(1_000_000, 128_000),
	"claude-sonnet-5-5": anthropic(1_000_000, 128_000),
	"claude-haiku-5-5": anthropic(1_000_000, 128_000),
	"claude-fable-5-2": anthropic(1_000_000, 128_000),
	// Earlier Anthropic models use the existing fallback limits.
	"claude-opus-5": anthropic(200_000, 64_000),
	"claude-sonnet-5": anthropic(200_000, 64_000),
	"claude-sonnet-4-6": anthropic(200_000, 64_000),
	"claude-sonnet-4-5": anthropic(200_000, 64_000),
	"claude-opus-4-6": anthropic(200_000, 64_000),
	"claude-opus-4-5": anthropic(200_000, 64_000),
	"claude-haiku-4-5": anthropic(200_000, 64_000),
	"claude-haiku-4-5-20251001": anthropic(200_000, 64_000),
	"claude": anthropic(200_000, 64_000),
};

/** Remote catalog entries keep only the fields the backend actually reported. */
const REMOTE_MODEL_LIMITS = new Map<string, Partial<BuiltinModelLimits>>();
const REMOTE_PROVIDER_MODEL_LIMITS = new Map<string, Partial<BuiltinModelLimits>>();
const REMOTE_PROVIDER_MODEL_IDS = new Map<string, Set<string>>();

function providerModelKey(providerId: string, modelId: string): string {
	return `${providerId.trim()}\0${modelId}`;
}
/** Settings `models.limits` registered at startup so every resolver sees the same overrides. */
let SETTINGS_MODEL_LIMITS: ModelLimitsOverrides = {};
/** Embedding/test host overrides (e.g. the replay model's window), a separate layer above Settings. */
let HOST_MODEL_LIMITS: ModelLimitsOverrides = {};

/** Replace the host layer (embedders and test hosts; never written by project Settings). */
export function applyHostModelLimits(overrides: ModelLimitsOverrides | undefined): void {
	HOST_MODEL_LIMITS = overrides ? { ...overrides } : {};
}
/** One model-visible tool result never exceeds this many bytes, whatever the token limit says. */
export const TOOL_OUTPUT_BYTE_HARD_CAP = 64 * 1024;

/** Replace the Settings layer (called when project config loads or changes). */
export function applySettingsModelLimits(overrides: ModelLimitsOverrides | undefined): void {
	SETTINGS_MODEL_LIMITS = overrides ? { ...overrides } : {};
}

/** Replace the remote catalog layer (Codex backend models endpoint). */
export function applyRemoteModelLimits(
	entries: ReadonlyArray<{ model_id: string; provider_id?: string } & Partial<BuiltinModelLimits>>,
	defaultProviderId?: string,
): void {
	REMOTE_MODEL_LIMITS.clear();
	REMOTE_PROVIDER_MODEL_LIMITS.clear();
	REMOTE_PROVIDER_MODEL_IDS.clear();
	mergeRemoteModelLimits(entries, defaultProviderId);
}

/** Replace one provider's complete catalog without disturbing other providers. */
export function replaceRemoteProviderModels(
	providerId: string,
	entries: ReadonlyArray<{ model_id: string } & Partial<BuiltinModelLimits>>,
): void {
	const id = providerId.trim();
	if (!id) return;
	for (const modelId of REMOTE_PROVIDER_MODEL_IDS.get(id) ?? []) {
		REMOTE_PROVIDER_MODEL_LIMITS.delete(providerModelKey(id, modelId));
	}
	REMOTE_PROVIDER_MODEL_IDS.delete(id);
	mergeRemoteModelLimits(entries.map(entry => ({ ...entry, provider_id: id })));
}

/** Merge remote catalog entries without clearing other providers' discovered models. */
export function mergeRemoteModelLimits(
	entries: ReadonlyArray<{ model_id: string; provider_id?: string } & Partial<BuiltinModelLimits>>,
	defaultProviderId?: string,
): void {
	for (const entry of entries) {
		const { model_id: rawModelId, provider_id: entryProviderId, ...fields } = entry;
		const modelId = rawModelId.trim();
		if (!modelId) continue;
		const providerId = (entryProviderId ?? defaultProviderId)?.trim();
		const next = definedFields(fields);
		if (providerId) {
			let ids = REMOTE_PROVIDER_MODEL_IDS.get(providerId);
			if (!ids) {
				ids = new Set<string>();
				REMOTE_PROVIDER_MODEL_IDS.set(providerId, ids);
			}
			ids.add(modelId);
			const key = providerModelKey(providerId, modelId);
			const existing = REMOTE_PROVIDER_MODEL_LIMITS.get(key);
			REMOTE_PROVIDER_MODEL_LIMITS.set(key, existing ? { ...existing, ...next } : next);
		} else {
			const existing = REMOTE_MODEL_LIMITS.get(modelId);
			REMOTE_MODEL_LIMITS.set(modelId, existing ? { ...existing, ...next } : next);
		}
	}
}

export function listRemoteProviderModelIds(providerId: string): string[] | undefined {
	const ids = REMOTE_PROVIDER_MODEL_IDS.get(providerId.trim());
	return ids && ids.size > 0 ? [...ids] : undefined;
}

export function clearRemoteModelLimits(): void {
	REMOTE_MODEL_LIMITS.clear();
	REMOTE_PROVIDER_MODEL_LIMITS.clear();
	REMOTE_PROVIDER_MODEL_IDS.clear();
}

/**
 * Resolve limits for one model. Base values come from the remote catalog when
 * present, else the built-in table, else the unknown default; the Settings layer
 * (percentages and tool-output caps) and the host layer apply on top, field by field.
 */
export function resolveModelLimits(
	model: { model_id: string; provider_id?: string },
	overrides?: ModelLimitsOverrides,
): ModelLimits {
	const modelId = model.model_id.trim();
	const providerId = model.provider_id?.trim();
	// Each layer matches the model (exact id, else family prefix) on its own; later layers add field by field.
	const override = mergeOverrideFields(
		mergeOverrideFields(findOverride(SETTINGS_MODEL_LIMITS, modelId), findOverride(HOST_MODEL_LIMITS, modelId)),
		overrides ? findOverride(overrides, modelId) : undefined,
	);
	const remote =
		(providerId ? REMOTE_PROVIDER_MODEL_LIMITS.get(providerModelKey(providerId, modelId)) : undefined) ??
		REMOTE_MODEL_LIMITS.get(modelId);
	if (remote) {
		// Fields the backend reported are capabilities: Settings may shrink them (cost control) but never exceed
		// them. Fields the backend did not report keep the built-in/default base and any Settings value.
		const base = { ...(lookupBuiltin(modelId)?.limits ?? UNKNOWN_MODEL_LIMITS), ...remote };
		return finish(base, override, override ? "settings" : "remote", modelId);
	}
	const builtin = lookupBuiltin(modelId);
	if (builtin) {
		return finish(builtin.limits, override, override ? "settings" : "builtin", builtin.key);
	}
	if (override) return finish(UNKNOWN_MODEL_LIMITS, override, "settings", modelId);
	return finish(UNKNOWN_MODEL_LIMITS, undefined, "default_unknown", modelId);
}

/** Input budget for one request: the usable share of the window, leaving room for the output reserve. */
export function modelInputTokenBudget(limits: ModelLimits, requestedMaxTokens?: number): number {
	const usable = Math.floor((limits.context_window * limits.usable_percent) / 100);
	return Math.max(1, Math.min(usable, limits.context_window - outputReserveTokens(limits, requestedMaxTokens)));
}

/**
 * Compaction runs once the tracked context reaches this many tokens: `compact_percent`
 * of the window, and always 5 % of the window below the input budget, so the
 * compaction request (the current context plus its instruction) still fits and
 * summarisation happens before the budget trimmer starts dropping history.
 */
export function modelCompactionThreshold(limits: ModelLimits, requestedMaxTokens?: number): number {
	const atPercent = Math.floor((limits.context_window * limits.compact_percent) / 100);
	const belowBudget = modelInputTokenBudget(limits, requestedMaxTokens) - Math.floor(limits.context_window / 20);
	return Math.max(1, Math.min(atPercent, belowBudget));
}

/**
 * A new AINode visit compacts before its first model call once the conversation holds this many tokens
 * (`visit_compact_percent` of the window), so a long-lived Teammate does not carry its whole history into
 * every visit. Never above the ordinary compaction threshold.
 */
export function modelVisitCompactionThreshold(limits: ModelLimits, requestedMaxTokens?: number): number {
	const atPercent = Math.floor((limits.context_window * limits.visit_compact_percent) / 100);
	return Math.max(1, Math.min(atPercent, modelCompactionThreshold(limits, requestedMaxTokens)));
}

/** Output reserve: the requested cap (never above the model's output cap), else the model cap bounded to a quarter of the window. */
export function outputReserveTokens(limits: ModelLimits, requestedMaxTokens?: number): number {
	if (Number.isSafeInteger(requestedMaxTokens) && Number(requestedMaxTokens) > 0) {
		return Math.min(Number(requestedMaxTokens), limits.max_output_tokens, limits.context_window - 1);
	}
	return Math.min(limits.max_output_tokens, Math.max(1, Math.floor(limits.context_window / 4)));
}

/**
 * Conservative text ceiling, not an exact provider-tokenizer count. Four bytes/token is a prose average,
 * not an upper bound (dense JSON/HTML can exceed it). One byte per token also covers byte-level BPE's
 * worst case without a provider-dependent tokenizer or request-to-request calibration changing history.
 */
export function toolOutputByteLimit(limits: ModelLimits): number {
	return Math.min(TOOL_OUTPUT_BYTE_HARD_CAP, limits.tool_output_token_limit);
}

function mergeOverrideFields(base: ModelLimitsOverride | undefined, extra: ModelLimitsOverride | undefined): ModelLimitsOverride | undefined {
	if (!base) return extra;
	if (!extra) return base;
	return { ...base, ...definedFields(extra) };
}

function finish(
	base: BuiltinModelLimits,
	override: ModelLimitsOverride | undefined,
	source: ModelLimits["source"],
	matchedModelId: string,
): ModelLimits {
	const merged: BuiltinModelLimits = { ...base, ...(override ? definedFields(override) : {}) };
	validate(merged, matchedModelId);
	return { ...merged, source, matched_model_id: matchedModelId };
}

function validate(limits: BuiltinModelLimits, modelId: string): void {
	if (!Number.isSafeInteger(limits.context_window) || limits.context_window < 1_024)
		throw new Error(`Model limits for ${modelId}: context_window must be an integer of at least 1024.`);
	if (!Number.isSafeInteger(limits.max_output_tokens) || limits.max_output_tokens < 1)
		throw new Error(`Model limits for ${modelId}: max_output_tokens must be a positive integer.`);
	if (!(limits.usable_percent > 0 && limits.usable_percent <= 100))
		throw new Error(`Model limits for ${modelId}: usable_percent must be above 0 and at most 100.`);
	if (!(limits.compact_percent > 0 && limits.compact_percent < 100))
		throw new Error(`Model limits for ${modelId}: compact_percent must be between 0 and 100.`);
	if (!(limits.visit_compact_percent > 0 && limits.visit_compact_percent < 100))
		throw new Error(`Model limits for ${modelId}: visit_compact_percent must be between 0 and 100.`);
	if (!Number.isSafeInteger(limits.tool_output_token_limit) || limits.tool_output_token_limit < 256)
		throw new Error(`Model limits for ${modelId}: tool_output_token_limit must be an integer of at least 256.`);
}

/** The longest key of `keys` that is `modelId` itself or a family prefix of it (the next teammate must be a separator). */
function longestFamilyKey(keys: Iterable<string>, modelId: string): string | undefined {
	let best: string | undefined;
	for (const key of keys) {
		if (!modelId.startsWith(key)) continue;
		const boundary = modelId.charAt(key.length);
		if (boundary !== "" && boundary !== "-" && boundary !== "." && boundary !== "_") continue;
		if (best === undefined || key.length > best.length) best = key;
	}
	return best;
}

function lookupBuiltin(modelId: string): { key: string; limits: BuiltinModelLimits } | undefined {
	const exact = BUILTIN_MODEL_LIMITS[modelId];
	if (exact) return { key: modelId, limits: exact };
	// Longest family prefix wins: "gpt-5.6-sol-preview" → "gpt-5.6-sol" → "gpt-5.6" → "gpt-5".
	const key = longestFamilyKey(Object.keys(BUILTIN_MODEL_LIMITS), modelId);
	return key === undefined ? undefined : { key, limits: BUILTIN_MODEL_LIMITS[key] };
}

function findOverride(overrides: ModelLimitsOverrides, modelId: string): ModelLimitsOverride | undefined {
	if (overrides[modelId]) return overrides[modelId];
	const key = longestFamilyKey(Object.keys(overrides), modelId);
	return key === undefined ? undefined : overrides[key];
}

function definedFields<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Parse a Settings `models.limits` map: `{ "<model id or family>": { compact_percent, visit_compact_percent, usable_percent, ... } }`.
 * The window and output cap are not Settings: they come from the model catalog or the built-in table.
 */
export function parseModelLimitsOverrides(value: unknown): {
	overrides: ModelLimitsOverrides;
	diagnostics: { code: string; message: string; path: string }[];
} {
	const diagnostics: { code: string; message: string; path: string }[] = [];
	const overrides: Record<string, ModelLimitsOverride> = {};
	if (value === undefined || value === null) return { overrides, diagnostics };
	if (typeof value !== "object" || Array.isArray(value)) {
		diagnostics.push({ code: "models.invalid", message: "models must be an object keyed by model id.", path: "models" });
		return { overrides, diagnostics };
	}
	for (const [modelId, raw] of Object.entries(value as Record<string, unknown>)) {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
			diagnostics.push({ code: "models.entry.invalid", message: "Each models entry must be an object.", path: `models.${modelId}` });
			continue;
		}
		const entry = raw as Record<string, unknown>;
		const override: ModelLimitsOverride = {};
		for (const key of ["context_window", "max_output_tokens"] as const) {
			if (entry[key] !== undefined)
				diagnostics.push({ code: `models.${key}.unsupported`, message: `${key} is not a setting: the window comes from the model catalog or the built-in table; use compact_percent and usable_percent.`, path: `models.${modelId}.${key}` });
		}
		if (entry.tool_output_token_limit !== undefined) {
			if (!Number.isSafeInteger(entry.tool_output_token_limit) || Number(entry.tool_output_token_limit) < 1)
				diagnostics.push({ code: "models.tool_output_token_limit.invalid", message: "tool_output_token_limit must be a positive integer.", path: `models.${modelId}.tool_output_token_limit` });
			else override.tool_output_token_limit = Number(entry.tool_output_token_limit);
		}
		for (const [key, max] of [["compact_percent", 99], ["visit_compact_percent", 99], ["usable_percent", 100]] as const) {
			if (entry[key] === undefined) continue;
			const percent = Number(entry[key]);
			if (!(Number.isFinite(percent) && percent > 0 && percent <= max))
				diagnostics.push({ code: `models.${key}.invalid`, message: `${key} must be a number above 0 and at most ${max}.`, path: `models.${modelId}.${key}` });
			else override[key] = percent;
		}
		for (const key of ["supports_reasoning_summaries", "supports_reasoning_effort", "image_input"] as const) {
			if (entry[key] === undefined) continue;
			if (typeof entry[key] !== "boolean") {
				diagnostics.push({ code: `models.${key}.invalid`, message: `${key} must be true or false.`, path: `models.${modelId}.${key}` });
				continue;
			}
			override[key] = entry[key] as boolean;
		}
		overrides[modelId] = override;
	}
	return { overrides, diagnostics };
}
