import { isIP } from "node:net";
import type { JsonValue } from "../../core";
import { strictObject, optionalBoundedInteger } from "./webInput";
import { WEB_SEARCH_QUERY_MAX_CHARS, WEB_SEARCH_MAX_DOMAINS, WEB_SEARCH_MAX_RECENCY_DAYS, WEB_SEARCH_MAX_RESULTS, WEB_SEARCH_DEFAULT_RESULTS } from "./webLimits";
import {
	WEB_HOSTED_SEARCH_TOOL_DESCRIPTION,
	WEB_HOSTED_SEARCH_TOOL_MANUAL,
	WEB_SEARCH_TOOL_DESCRIPTION,
	WEB_SEARCH_TOOL_MANUAL,
} from "../../prompts";
import {
	type NormalizedDomainName,
	normalizeDomainName,
	checkEffectiveWebPolicy,
	type JsonObject,
	matchesNormalizedDomainPatternSet,
} from "../../core";
import type {
	ToolExecutionContext,
	ToolHandler,
	ToolResult,
	ToolSpec,
} from "../types";
import {
	abortFailure,
	WebToolExecutionError,
	webFailureResult,
} from "./webErrors";
import {
	assertStructuredResultBounded,
	boundedDurationMs,
	WEB_MODEL_TEXT_MAX_BYTES,
	WEB_SEARCH_TOTAL_TIMEOUT_MS,
} from "./webLimits";
import {
	boundedString,
	truncateUtf8,
} from "./htmlText";
import {
	createToolAbortScope,
	raceWithAbort,
} from "../abortScope";
import {
	WEB_SEARCH_TOOL_ID,
} from "../toolIds";
import { normalizePublicHttpsUrl } from "./publicInternetRules";

const SEARCH_RESULT_TITLE_MAX_BYTES = 300;
const SEARCH_RESULT_SNIPPET_MAX_BYTES = 1_000;
const SEARCH_RESULT_DATE_MAX_BYTES = 64;

export function createWebSearchToolHandler(input: {
	backend: WebSearchBackend;
	monotonicNow?: () => number;
}): ToolHandler<WebSearchInput> {
	const monotonicNow = input.monotonicNow ?? (() => performance.now());
	return {
		spec: createWebSearchToolSpec(),
		validate: validateWebSearchInput,
		async execute(validated, context) {
			const startedAt = monotonicNow();
			const bounded = createToolAbortScope(
				context.cancellation,
				WEB_SEARCH_TOTAL_TIMEOUT_MS,
			);
			try {
				assertSearchPolicy(context, validated.domains);
				const response = await boundedBackendSearch(
					input.backend,
					{
						query: validated.query,
						domains: validated.domains,
						recencyDays: validated.recencyDays,
						maxResults: validated.maxResults,
						domainPolicy: context.effectivePolicy?.web.domains,
					},
					bounded,
				);
				if (bounded.signal.aborted) {
					throw abortFailure(bounded.reason(), "search");
				}
				return successfulSearchResult(
					validated,
					response,
					context,
					startedAt,
					monotonicNow,
				);
			} catch (error) {
				if (bounded.signal.aborted) {
					return webFailureResult(abortFailure(bounded.reason(), "search"));
				}
				return webFailureResult(error);
			} finally {
				bounded.finish();
			}
		},
	};
}

export function createWebSearchToolSpec(
	input: { providerExecution?: ToolSpec["provider_execution"] } = {},
): ToolSpec {
	const hosted = input.providerExecution !== undefined;
	return {
		tool_id: WEB_SEARCH_TOOL_ID,
		display_name: "Search the public Web",
		description: hosted
			? WEB_HOSTED_SEARCH_TOOL_DESCRIPTION
			: WEB_SEARCH_TOOL_DESCRIPTION,
		manual: hosted
			? WEB_HOSTED_SEARCH_TOOL_MANUAL
			: WEB_SEARCH_TOOL_MANUAL,
		spec_version: hosted ? 2 : 1,
		namespace: "web",
		phase: "phase2",
		input_schema: {
			type: "object",
			additionalProperties: false,
			required: ["query"],
			properties: {
				query: { type: "string", minLength: 1, maxLength: WEB_SEARCH_QUERY_MAX_CHARS },
				domains: {
					type: "array",
					maxItems: WEB_SEARCH_MAX_DOMAINS,
					items: { type: "string", minLength: 1, maxLength: 253 },
				},
				recency_days: {
					type: "integer",
					minimum: 1,
					maximum: WEB_SEARCH_MAX_RECENCY_DAYS,
				},
				max_results: {
					type: "integer",
					minimum: 1,
					maximum: WEB_SEARCH_MAX_RESULTS,
				},
			},
		},
		kind: "web",
		mutating: false,
		...(input.providerExecution
			? { provider_execution: input.providerExecution }
			: {}),
		source: { component: "tools", ref: "web/search-tool" },
		annotations: {
			read_only: true,
			mutating: false,
			parallel_safe: true,
		},
	};
}

function boundedBackendSearch(
	backend: WebSearchBackend,
	request: Parameters<WebSearchBackend["search"]>[0],
	bounded: ReturnType<typeof createToolAbortScope>,
): Promise<WebSearchBackendResponse> {
	return raceWithAbort(
		() => backend.search(request, { signal: bounded.signal }),
		bounded.signal,
		{ abortError: () => abortFailure(bounded.reason(), "search") },
	);
}

function assertSearchPolicy(
	context: ToolExecutionContext,
	domains: readonly NormalizedDomainName[],
): void {
	if (!context.effectivePolicy) return;
	const admission = checkEffectiveWebPolicy({
		policy: context.effectivePolicy,
		graphNodeId: context.provenance.graph_node_id,
		nodeRunId: context.provenance.node_run_id,
		refusalContext: context.refusalContext,
		action: "search",
		domains,
	});
	if (admission.allowed) return;
	throw new WebToolExecutionError({
		code: admission.code,
		message: admission.message,
		detail: {
			action: "search",
			...(admission.domain ? { domain: admission.domain } : {}),
		},
	});
}

function successfulSearchResult(
	input: WebSearchInput,
	response: Awaited<ReturnType<WebSearchBackend["search"]>>,
	context: ToolExecutionContext,
	startedAt: number,
	monotonicNow: () => number,
): ToolResult {
	const normalized: Array<{
		url: string;
		domain: string;
		title?: string;
		snippet?: string;
		published_at?: string;
	}> = [];
	const seen = new Set<string>();
	let omitted = 0;
	let inspected = 0;
	const inspectionLimit = Math.max(input.maxResults * 5, 50);
	for (const raw of response.results.slice(0, inspectionLimit)) {
		inspected += 1;
		const candidate = normalizeSearchResult(raw);
		if (!candidate || seen.has(candidate.url)) {
			omitted += 1;
			continue;
		}
		if (!searchResultDomainAllowed(candidate.domain, input, context)) {
			omitted += 1;
			continue;
		}
		seen.add(candidate.url);
		normalized.push(candidate);
		if (normalized.length === input.maxResults) break;
	}
	omitted += Math.max(0, response.results.length - inspected);

	const backend = boundedString(response.backend, 80) ?? "configured";
	const durationMs = boundedDurationMs(startedAt, monotonicNow(), WEB_SEARCH_TOTAL_TIMEOUT_MS);
	const structured: JsonObject = {
		kind: "web.search",
		query: input.query,
		domains: [...input.domains],
		recency_days: input.recencyDays ?? null,
		max_results: input.maxResults,
		backend,
		result_count: normalized.length,
		omitted_result_count: omitted,
		duration_ms: durationMs,
		results: normalized.map((result, index) => ({
			source_id: `source_${index + 1}`,
			ordinal: index + 1,
			url: result.url,
			domain: result.domain,
			title: result.title ?? null,
			snippet: result.snippet ?? null,
			published_at: result.published_at ?? null,
		})),
		searched_at: context.now?.() ?? new Date().toISOString(),
		// The backend's own model request is not a ModelCall; its tokens are kept here so totals can count them.
		...(response.usage ? { backend_usage: { ...response.usage } } : {}),
	};
	assertStructuredResultBounded(structured);
	const modelText = normalized
		.map((result, index) => {
			const sourceId = `source_${index + 1}`;
			const heading = `[${sourceId}] ${result.title ?? result.domain}`;
			const details = [result.url, result.snippet, result.published_at]
				.filter((value): value is string => Boolean(value))
				.join("\n");
			return `${heading}\n${details}`;
		})
		.join("\n\n");
	const boundedModelText = truncateUtf8(modelText, WEB_MODEL_TEXT_MAX_BYTES);
	return {
		ok: true,
		summary: `Web search returned ${normalized.length} bounded public result${normalized.length === 1 ? "" : "s"}.`,
		modelText: boundedModelText,
		uiText: `Search: ${input.query.slice(0, 200)}`,
		structured,
	};
}

function normalizeSearchResult(raw: WebSearchBackendResult):
	| {
			url: string;
			domain: string;
			title?: string;
			snippet?: string;
			published_at?: string;
	  }
	| undefined {
	let normalized: ReturnType<typeof normalizePublicHttpsUrl>;
	try {
		normalized = normalizePublicHttpsUrl(raw.url);
	} catch {
		return undefined;
	}
	return {
		url: normalized.serialized,
		domain: normalized.hostname,
		title: boundedString(raw.title, SEARCH_RESULT_TITLE_MAX_BYTES),
		snippet: boundedString(raw.snippet, SEARCH_RESULT_SNIPPET_MAX_BYTES),
		published_at: boundedString(raw.publishedAt, SEARCH_RESULT_DATE_MAX_BYTES),
	};
}

function searchResultDomainAllowed(
	domainValue: string,
	input: WebSearchInput,
	context: ToolExecutionContext,
): boolean {
	const domain = normalizeDomainName(domainValue);
	if (!domain) return false;
	if (
		input.domains.length > 0 &&
		!input.domains.some(
			(requested) => domain === requested || domain.endsWith(`.${requested}`),
		)
	) {
		return false;
	}
	return context.effectivePolicy
		? matchesNormalizedDomainPatternSet(
				context.effectivePolicy.web.domains,
				domain,
			)
		: true;
}

export type WebSearchInput = {
	query: string;
	domains: NormalizedDomainName[];
	recencyDays?: number;
	maxResults: number;
};

export type WebSearchBackendRequest = Readonly<{
	query: string;
	domains: readonly NormalizedDomainName[];
	recencyDays?: number;
	maxResults: number;
	domainPolicy?: Readonly<{
		allow?: "*" | readonly string[];
		deny?: readonly string[];
	}>;
}>;

export type WebSearchBackendResult = Readonly<{
	url: string;
	title?: string;
	snippet?: string;
	publishedAt?: string;
}>;

/**
 * Tokens a backend spent on its own model request for this search. That request runs outside every Conversation, so it
 * is not a ModelCall; the search tool records this with its result so the run's token totals can include it.
 */
export type WebSearchBackendUsage = Readonly<{
	provider_id: string;
	model_id: string;
	input_tokens?: number;
	cached_input_tokens?: number;
	output_tokens?: number;
	reasoning_tokens?: number;
}>;

export type WebSearchBackendResponse = Readonly<{
	backend: string;
	results: readonly WebSearchBackendResult[];
	usage?: WebSearchBackendUsage;
}>;

export type WebSearchBackend = {
	search(
		request: WebSearchBackendRequest,
		context: Readonly<{ signal: AbortSignal }>,
	): Promise<WebSearchBackendResponse>;
};

export function validateWebSearchInput(value: JsonValue): WebSearchInput {
	const record = strictObject(value, [
		"query",
		"domains",
		"recency_days",
		"max_results",
	]);
	const queryValue = record.query;
	if (typeof queryValue !== "string") {
		throw new Error("query must be a string");
	}
	const query = queryValue.trim();
	if (query.length === 0 || query.length > WEB_SEARCH_QUERY_MAX_CHARS) {
		throw new Error(
			`query must contain 1 to ${WEB_SEARCH_QUERY_MAX_CHARS} characters`,
		);
	}

	const domainValues = record.domains;
	if (
		domainValues !== undefined &&
		(!Array.isArray(domainValues) ||
			domainValues.length > WEB_SEARCH_MAX_DOMAINS)
	) {
		throw new Error(
			`domains must be an array of at most ${WEB_SEARCH_MAX_DOMAINS} domains`,
		);
	}
	const domains: NormalizedDomainName[] = [];
	for (const value of domainValues ?? []) {
		if (typeof value !== "string") {
			throw new Error("domains entries must be strings");
		}
		const domain = normalizeDomainName(value);
		if (!domain || isIP(domain) !== 0) {
			throw new Error(`domains contains an invalid public DNS name: ${value}`);
		}
		if (!domains.includes(domain)) domains.push(domain);
	}

	const recencyDays = optionalBoundedInteger(
		record.recency_days,
		"recency_days",
		1,
		WEB_SEARCH_MAX_RECENCY_DAYS,
	);
	const maxResults =
		optionalBoundedInteger(
			record.max_results,
			"max_results",
			1,
			WEB_SEARCH_MAX_RESULTS,
		) ?? WEB_SEARCH_DEFAULT_RESULTS;
	return { query, domains, recencyDays, maxResults };
}
