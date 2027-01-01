import {
	MODEL_REASONING_EFFORTS,
	normalizeReasoningEffort,
	normalizeSupportedReasoningEfforts,
	resolveFallbackReasoningEffort,
	type ModelLimits,
	type ModelReasoningEffort,
} from "../../core";
import type { ProviderCatalogModelDTO } from "./settingsContracts";

export type DiscoveredModelCapabilities = {
	model_id: string;
	context_window?: number;
	max_output_tokens?: number;
	image_input?: boolean;
	supports_reasoning_effort?: boolean;
	supported_reasoning_efforts?: ModelReasoningEffort[];
	default_reasoning_effort?: ModelReasoningEffort;
};

type RemoteLimitsEntry = { model_id: string } & Partial<
	Omit<ModelLimits, "source" | "matched_model_id">
>;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveContext(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 1024
		? Math.floor(value)
		: undefined;
}

function positiveOutput(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.floor(value)
		: undefined;
}

export function toRemoteLimitsEntry(cap: DiscoveredModelCapabilities): RemoteLimitsEntry {
	return {
		model_id: cap.model_id,
		...(cap.context_window !== undefined ? { context_window: cap.context_window } : {}),
		...(cap.max_output_tokens !== undefined ? { max_output_tokens: cap.max_output_tokens } : {}),
		...(cap.image_input !== undefined ? { image_input: cap.image_input } : {}),
		...(cap.supports_reasoning_effort !== undefined
			? { supports_reasoning_effort: cap.supports_reasoning_effort }
			: {}),
		...(cap.supported_reasoning_efforts !== undefined
			? { supported_reasoning_efforts: cap.supported_reasoning_efforts }
			: {}),
		...(cap.default_reasoning_effort !== undefined
			? { default_reasoning_effort: cap.default_reasoning_effort }
			: {}),
	};
}

export function attachCapabilitiesToModelOption(
	option: { value: string; label: string },
	cap: Pick<DiscoveredModelCapabilities, "supported_reasoning_efforts" | "default_reasoning_effort"> | undefined,
): ProviderCatalogModelDTO {
	if (!cap) return option;
	const defaultEffort =
		cap.default_reasoning_effort ??
		resolveFallbackReasoningEffort(cap.supported_reasoning_efforts);
	return {
		...option,
		...(cap.supported_reasoning_efforts !== undefined
			? { supported_reasoning_efforts: [...cap.supported_reasoning_efforts] }
			: {}),
		...(defaultEffort !== undefined
			? { default_reasoning_effort: defaultEffort }
			: {}),
	};
}

/** Parse Anthropic `GET /v1/models` items including `capabilities.effort`, `image_input`, and token limits. */
export function parseAnthropicModelsResponse(body: unknown): {
	models: ProviderCatalogModelDTO[];
	capabilities: DiscoveredModelCapabilities[];
} {
	if (!isRecord(body) || !Array.isArray(body.data)) return { models: [], capabilities: [] };
	const models: ProviderCatalogModelDTO[] = [];
	const capabilities: DiscoveredModelCapabilities[] = [];
	for (const item of body.data) {
		if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
		const id = item.id.trim();
		const label =
			typeof item.display_name === "string" && item.display_name.trim()
				? item.display_name.trim()
				: id;
		const cap: DiscoveredModelCapabilities = { model_id: id };
		const ctx = positiveContext(item.max_input_tokens);
		if (ctx !== undefined) cap.context_window = ctx;
		const maxOut = positiveOutput(item.max_tokens);
		if (maxOut !== undefined) cap.max_output_tokens = maxOut;
		const caps = isRecord(item.capabilities) ? item.capabilities : undefined;
		const imageInput = caps && isRecord(caps.image_input) ? caps.image_input : undefined;
		if (typeof imageInput?.supported === "boolean") cap.image_input = imageInput.supported;
		const effort = caps && isRecord(caps.effort) ? caps.effort : undefined;
		if (effort) {
			if (effort.supported === false) {
				cap.supports_reasoning_effort = false;
				cap.supported_reasoning_efforts = [];
			} else if (effort.supported === true) {
				const levels = MODEL_REASONING_EFFORTS.filter((level) => {
					const leaf = effort[level];
					return isRecord(leaf) && leaf.supported === true;
				});
				cap.supports_reasoning_effort = levels.length > 0;
				cap.supported_reasoning_efforts = levels;
			}
		}
		capabilities.push(cap);
		models.push(attachCapabilitiesToModelOption({ value: id, label }, cap));
	}
	return { models, capabilities };
}

/** Parse LiteLLM `GET /model_group/info` rows keyed by `model_group`. */
export function parseLiteLlmModelGroupInfo(body: unknown): Map<string, DiscoveredModelCapabilities> {
	const result = new Map<string, DiscoveredModelCapabilities>();
	if (!isRecord(body) || !Array.isArray(body.data)) return result;
	for (const item of body.data) {
		if (!isRecord(item) || typeof item.model_group !== "string" || !item.model_group.trim()) continue;
		const id = item.model_group.trim();
		const cap: DiscoveredModelCapabilities = { model_id: id };
		const ctx = positiveContext(item.max_input_tokens);
		if (ctx !== undefined) cap.context_window = ctx;
		const maxOut = positiveOutput(item.max_output_tokens);
		if (maxOut !== undefined) cap.max_output_tokens = maxOut;
		if (typeof item.supports_vision === "boolean") cap.image_input = item.supports_vision;
		const normalizedEfforts = normalizeSupportedReasoningEfforts(item.supported_reasoning_efforts);
		if (normalizedEfforts !== undefined) {
			cap.supported_reasoning_efforts = normalizedEfforts;
			cap.supports_reasoning_effort = normalizedEfforts.length > 0;
		} else if (item.supports_reasoning === false) {
			cap.supports_reasoning_effort = false;
			cap.supported_reasoning_efforts = [];
		} else if (item.supports_reasoning === true) {
			cap.supports_reasoning_effort = true;
		}
		result.set(id, cap);
	}
	return result;
}

function deriveEffortsFromModelInfo(info: Record<string, unknown>): ModelReasoningEffort[] | undefined {
	const explicit = normalizeSupportedReasoningEfforts(info.reasoning_effort_levels);
	if (explicit !== undefined) return explicit;
	if (info.supports_reasoning === false) return [];
	if (info.supports_reasoning !== true) return undefined;
	const params = Array.isArray(info.supported_openai_params) ? info.supported_openai_params : undefined;
	if (params && !params.includes("reasoning_effort")) return [];
	const hasAnyTierFlag =
		info.supports_none_reasoning_effort !== undefined ||
		info.supports_low_reasoning_effort !== undefined ||
		info.supports_xhigh_reasoning_effort !== undefined ||
		info.supports_max_reasoning_effort !== undefined;
	if (!hasAnyTierFlag) return undefined;
	const levels: ModelReasoningEffort[] = [];
	if (info.supports_none_reasoning_effort === true) levels.push("none");
	if (info.supports_low_reasoning_effort !== false) levels.push("low");
	levels.push("medium", "high");
	if (info.supports_xhigh_reasoning_effort === true) levels.push("xhigh");
	if (info.supports_max_reasoning_effort === true) levels.push("max");
	return levels;
}

/** Parse LiteLLM `GET /model/info` (or `/v1/model/info`) rows keyed by `model_name`. */
export function parseLiteLlmModelInfo(body: unknown): Map<string, DiscoveredModelCapabilities> {
	const result = new Map<string, DiscoveredModelCapabilities>();
	if (!isRecord(body) || !Array.isArray(body.data)) return result;
	for (const item of body.data) {
		if (!isRecord(item) || typeof item.model_name !== "string" || !item.model_name.trim()) continue;
		const id = item.model_name.trim();
		const info = isRecord(item.model_info) ? item.model_info : undefined;
		if (!info) continue;
		const existing = result.get(id) ?? { model_id: id };
		const ctx = positiveContext(info.max_input_tokens);
		if (ctx !== undefined && existing.context_window === undefined) existing.context_window = ctx;
		const maxOut = positiveOutput(info.max_output_tokens);
		if (maxOut !== undefined && existing.max_output_tokens === undefined) existing.max_output_tokens = maxOut;
		if (typeof info.supports_vision === "boolean" && existing.image_input === undefined) {
			existing.image_input = info.supports_vision;
		}
		const defaultEffort = normalizeReasoningEffort(info.default_reasoning_effort);
		if (defaultEffort !== undefined && existing.default_reasoning_effort === undefined) {
			existing.default_reasoning_effort = defaultEffort;
		}
		const efforts = deriveEffortsFromModelInfo(info);
		if (efforts !== undefined && existing.supported_reasoning_efforts === undefined) {
			existing.supported_reasoning_efforts = efforts;
			existing.supports_reasoning_effort = efforts.length > 0;
		} else if (typeof info.supports_reasoning === "boolean" && existing.supports_reasoning_effort === undefined) {
			existing.supports_reasoning_effort = info.supports_reasoning;
		}
		result.set(id, existing);
	}
	return result;
}

async function fetchJsonFirstOk(
	urls: readonly string[],
	headers: Record<string, string>,
	signal: AbortSignal,
	doFetch: FetchLike,
): Promise<unknown | undefined> {
	for (const url of urls) {
		try {
			const res = await doFetch(url, { headers, signal });
			if (!res.ok) {
				await res.body?.cancel().catch(() => undefined);
				continue;
			}
			return await res.json();
		} catch {
			// Best-effort probe; silently fall through to next URL or omit.
		}
	}
	return undefined;
}

/**
 * Best-effort probe of LiteLLM proxy capability endpoints (`/model_group/info` and `/model/info`).
 * Non-LiteLLM gateways return 404 and resolve cleanly to an empty map.
 */
export async function fetchLiteLlmCapabilities(input: {
	baseUrl: string;
	headers: Record<string, string>;
	signal: AbortSignal;
	fetch?: FetchLike;
}): Promise<Map<string, DiscoveredModelCapabilities>> {
	const doFetch: FetchLike = input.fetch ?? ((url, init) => fetch(url, init));
	const base = input.baseUrl.trim().replace(/\/+$/g, "");
	const root = base.replace(/\/v1$/i, "");
	const groupUrls = root !== base ? [`${root}/model_group/info`, `${base}/model_group/info`] : [`${base}/model_group/info`];
	const infoUrls = root !== base ? [`${base}/model/info`, `${root}/model/info`] : [`${base}/model/info`];

	const [groupBody, infoBody] = await Promise.all([
		fetchJsonFirstOk(groupUrls, input.headers, input.signal, doFetch),
		fetchJsonFirstOk(infoUrls, input.headers, input.signal, doFetch),
	]);

	const merged = new Map<string, DiscoveredModelCapabilities>();
	const infoMap = infoBody ? parseLiteLlmModelInfo(infoBody) : new Map<string, DiscoveredModelCapabilities>();
	const groupMap = groupBody ? parseLiteLlmModelGroupInfo(groupBody) : new Map<string, DiscoveredModelCapabilities>();

	for (const [id, cap] of infoMap) merged.set(id, { ...cap });
	for (const [id, cap] of groupMap) {
		const prev = merged.get(id);
		merged.set(id, prev ? { ...prev, ...cap } : { ...cap });
	}
	return merged;
}
