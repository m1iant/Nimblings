import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	normalizeReasoningEffort,
	normalizeSupportedReasoningEfforts,
	type ModelReasoningEffort,
} from "../core";
import { CODEX_CHATGPT_BACKEND_BASE_URL, resolveCodexChatGptAuth } from "./codexChatgptAuth";
import type { ModelProviderFetch } from "./types";

/**
 * Per-model limits read from the Codex ChatGPT backend model catalog
 * (`GET {backend}/models?client_version=…`, the same call Codex CLI makes after
 * a ChatGPT login). The public OpenAI API has no equivalent, so this layer only
 * exists for `codex_chatgpt` auth; everything else falls back to the built-in
 * table and Settings overrides.
 */
export type CodexCatalogModelLimits = {
	model_id: string;
	context_window?: number;
	/** `truncation_policy.limit` when the backend expresses tool output caps in tokens. */
	tool_output_token_limit?: number;
	supports_reasoning_summaries?: boolean;
	supports_reasoning_effort?: boolean;
	supported_reasoning_efforts?: ModelReasoningEffort[];
	default_reasoning_effort?: ModelReasoningEffort;
	/** `effective_context_window_percent`: the share of the window a request may use. */
	usable_percent?: number;
	/** `auto_compact_token_limit` as a percent of the window, at most 90 (Codex's own default). */
	compact_percent?: number;
	/** `default_verbosity` when the backend says the model supports verbosity. */
	default_verbosity?: "low" | "medium" | "high";
	/** Whether `input_modalities` lists "image". */
	image_input?: boolean;
};

export type FetchCodexModelCatalogResult =
	| { ok: true; models: CodexCatalogModelLimits[]; etag?: string }
	| { ok: false; message: string };

export const CODEX_MODEL_CATALOG_CLIENT_VERSION = "0.166.0";

/** Pure mapping from the backend body to the limit fields Nimblings understands. */
export function parseCodexModelCatalog(body: unknown): CodexCatalogModelLimits[] {
	if (!isRecord(body) || !Array.isArray(body.models)) return [];
	const models: CodexCatalogModelLimits[] = [];
	for (const entry of body.models) {
		if (!isRecord(entry) || typeof entry.slug !== "string" || entry.slug.length === 0) continue;
		const limits: CodexCatalogModelLimits = { model_id: entry.slug };
		// Codex resolves the window as `context_window` or, when absent, `max_context_window`.
		const contextWindow = positiveInteger(entry.context_window) ?? positiveInteger(entry.max_context_window);
		if (contextWindow !== undefined) limits.context_window = contextWindow;
		const usable = positiveInteger(entry.effective_context_window_percent);
		if (usable !== undefined && usable <= 100) limits.usable_percent = usable;
		const truncation = isRecord(entry.truncation_policy) ? entry.truncation_policy : undefined;
		const toolLimit = truncation?.mode === "tokens" ? positiveInteger(truncation.limit) : undefined;
		if (toolLimit !== undefined) limits.tool_output_token_limit = toolLimit;
		if (typeof entry.supports_reasoning_summary_parameter === "boolean")
			limits.supports_reasoning_summaries = entry.supports_reasoning_summary_parameter;
		if (Array.isArray(entry.supported_reasoning_levels)) {
			const rawEfforts = entry.supported_reasoning_levels.map((level) =>
				isRecord(level) ? level.effort : level,
			);
			const efforts = normalizeSupportedReasoningEfforts(rawEfforts);
			if (efforts !== undefined) {
				limits.supported_reasoning_efforts = efforts;
				limits.supports_reasoning_effort = efforts.length > 0;
			}
		}
		const defaultEffort = normalizeReasoningEffort(entry.default_reasoning_level);
		if (defaultEffort !== undefined) limits.default_reasoning_effort = defaultEffort;
		if (entry.support_verbosity === true && (entry.default_verbosity === "low" || entry.default_verbosity === "medium" || entry.default_verbosity === "high"))
			limits.default_verbosity = entry.default_verbosity;
		if (Array.isArray(entry.input_modalities))
			limits.image_input = entry.input_modalities.includes("image");
		const compactLimit = positiveInteger(entry.auto_compact_token_limit);
		if (compactLimit !== undefined && contextWindow !== undefined)
			limits.compact_percent = Math.min(90, (compactLimit / contextWindow) * 100);
		models.push(limits);
	}
	return models;
}

export async function fetchCodexModelCatalog(input: {
	codexHome?: string;
	fetch?: ModelProviderFetch;
	signal?: AbortSignal;
	clientVersion?: string;
	baseUrl?: string;
} = {}): Promise<FetchCodexModelCatalogResult> {
	const auth = await resolveCodexChatGptAuth({ codexHome: input.codexHome, fetch: input.fetch, signal: input.signal, allowRefresh: false });
	if (!auth.ok) return { ok: false, message: auth.message };
	const headers: Record<string, string> = {
		authorization: `Bearer ${auth.auth.accessToken}`,
		accept: "application/json",
	};
	if (auth.auth.accountId) headers["ChatGPT-Account-ID"] = auth.auth.accountId;
	if (auth.auth.residency) headers["x-openai-internal-codex-residency"] = auth.auth.residency;
	if (auth.auth.isFedrampAccount) headers["X-OpenAI-Fedramp"] = "true";
	const base = (input.baseUrl ?? CODEX_CHATGPT_BACKEND_BASE_URL).replace(/\/+$/u, "");
	const url = `${base}/models?client_version=${encodeURIComponent(input.clientVersion ?? CODEX_MODEL_CATALOG_CLIENT_VERSION)}`;
	const doFetch: ModelProviderFetch = input.fetch ?? ((request, init) => fetch(request, init));
	let response: Response;
	try {
		response = await doFetch(url, { method: "GET", headers, signal: input.signal });
	} catch (error) {
		return { ok: false, message: `Model catalog request failed: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		return { ok: false, message: `Model catalog request returned HTTP ${response.status}.` };
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return { ok: false, message: "Model catalog response was not JSON." };
	}
	const models = parseCodexModelCatalog(body);
	if (models.length === 0) return { ok: false, message: "Model catalog response listed no models." };
	const etag = response.headers.get("etag");
	return { ok: true, models, ...(etag ? { etag } : {}) };
}

/** Read local Codex CLI cache (`~/.codex/models_cache.json`) when the live catalog endpoint is unavailable. */
export function readCodexModelCatalogCache(input: { codexHome?: string } = {}): FetchCodexModelCatalogResult {
	const configured = input.codexHome?.trim() || process.env.CODEX_HOME?.trim();
	const codexHome = resolve(configured || join(homedir(), ".codex"));
	const cachePath = join(codexHome, "models_cache.json");
	if (!existsSync(cachePath)) {
		return { ok: false, message: `Codex model cache not found at ${cachePath}.` };
	}
	try {
		const body = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
		const models = parseCodexModelCatalog(body);
		return models.length > 0
			? { ok: true, models }
			: { ok: false, message: "Codex model cache listed no models." };
	} catch (error) {
		return {
			ok: false,
			message: `Codex model cache could not be read: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}
