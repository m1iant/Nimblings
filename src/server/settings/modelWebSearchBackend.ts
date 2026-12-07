import { withoutClosingPeriod } from "../../core";
import { normalizeDomainName, matchesNormalizedDomainPatternSet, parseNormalizedDomainPolicyPattern } from "../../core";
import type { ModelToolSpec } from "../../abilityPolicy";
import {
	createModelCancellationController,
	generateAuxiliaryModelResponse,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelResponse,
} from "../../model";
import { WEB_SEARCH_BACKEND_PROMPT } from "../../prompts";
import {
	createWebSearchToolSpec,
	type WebSearchBackend,
	type WebSearchBackendRequest,
	type WebSearchBackendResult,
	type WebSearchBackendUsage,
	WebToolExecutionError,
} from "../../tools";

const SNIPPET_CODE_UNITS = 600;

/**
 * Web search that runs only after the program let the call through: one request of its own to the configured OpenAI
 * model, with the provider's search tool and nothing else, outside every Conversation. The answer's cited sources
 * become the results; the search tool's domain filter carries the domains the search may visit (searchDomains), and
 * the tool drops any result its caller's policy does not allow. Agent requests list the ordinary tool:web.search, so a node that may
 * not search is refused before anything is sent.
 */
export function createModelWebSearchBackend(input: {
	adapter: ModelProviderAdapter;
	model: ModelProviderRef;
}): WebSearchBackend {
	return {
		async search(request, context) {
			// Built first, so a search the policy cannot hold to is refused before anything is sent.
			const modelRequest = webSearchModelRequest(input.model, request);
			const cancellation = createModelCancellationController();
			const abort = () => cancellation.abort("cancelled");
			if (context.signal.aborted) abort();
			context.signal.addEventListener("abort", abort, { once: true });
			let response: ModelResponse;
			try {
				response = await generateAuxiliaryModelResponse([input.adapter], {
					request: modelRequest,
					cancellation,
				});
			} catch {
				throw new WebToolExecutionError({
					code: context.signal.aborted ? "web_request_aborted" : "web_search_backend_failed",
					message: context.signal.aborted ? "Web search request was aborted." : "The Web search request failed.",
					retryable: !context.signal.aborted,
				});
			} finally {
				context.signal.removeEventListener("abort", abort);
			}
			const usage = searchUsage(input.model, response);
			if (response.status !== "completed") {
				throw new WebToolExecutionError({
					code: "web_search_backend_failed",
					message: `The Web search request did not complete${response.error?.message ? `: ${withoutClosingPeriod(response.error.message)}` : ""}.`,
					retryable: true,
					...(usage ? { detail: { backend_usage: { ...usage } } } : {}),
				});
			}
			return {
				backend: "model_hosted_web_search",
				results: citedResults(response, request.maxResults),
				...(usage ? { usage } : {}),
			};
		},
	};
}

export function webSearchModelRequest(model: ModelProviderRef, request: WebSearchBackendRequest): ModelRequest {
	const domains = searchDomains(request);
	const { tool_id: id, spec_hash: ignoredHash, ...spec } = createWebSearchToolSpec({
		providerExecution: {
			kind: "provider_hosted",
			provider_id: "openai",
			tool_type: "web_search",
			external_web_access: true,
			...(domains ? { filters: { allowed_domains: domains } } : {}),
		},
	});
	const prompt = WEB_SEARCH_BACKEND_PROMPT(request);
	return {
		model,
		input: [
			{ kind: "instruction", role_hint: "developer", layer: "base_instructions", text: prompt.instruction, priority: 1 },
			{ kind: "instruction", role_hint: "user", layer: "owning_actor_history", text: prompt.input, priority: 2 },
		],
		tools: [{ id, ...spec } as ModelToolSpec],
		tool_choice: "auto",
		inference: { reasoning_effort: "low" },
		provenance: {},
	};
}

/**
 * The sites the search may visit, sent as the provider search tool's domain filter: the domains the call asked for,
 * else those a finite allow list names. The provider's filter always admits each domain's subdomains, so a search is
 * sent only when the policy allows each domain and every subdomain of it and denies none of them; with no domains, only
 * when the policy denies nothing. Otherwise it is not run: the provider could visit a site the caller may not reach.
 */
export function searchDomains(request: Pick<WebSearchBackendRequest, "domains" | "domainPolicy">): string[] | undefined {
	const policy = request.domainPolicy;
	const allow = policy?.allow;
	const finite = allow !== undefined && allow !== "*" && !allow.includes("*");
	const wanted = request.domains.length
		? [...request.domains].map(String)
		: finite
			? allow.flatMap((pattern) => {
					const parsed = parseNormalizedDomainPolicyPattern(pattern);
					return parsed && parsed.kind !== "all" ? [String(parsed.domain)] : [];
				})
			: undefined;
	if (!wanted) {
		if (policy?.deny?.length) throw unenforceable("the sites it may not visit cannot be left out of a search of the whole Web; pass domains it may search");
		return undefined;
	}
	// Every subdomain is allowed only when the allow list is open or names a wildcard over the domain.
	const allowsBelow = (domain: string) =>
		allow === undefined || allow === "*" || allow.some((pattern) => {
			const parsed = parseNormalizedDomainPolicyPattern(pattern);
			return parsed?.kind === "all" || (parsed?.kind === "subdomains" && (parsed.domain === domain || domain.endsWith(`.${parsed.domain}`)));
		});
	for (const domain of new Set(wanted)) {
		const exact = normalizeDomainName(domain);
		const deniedBelow = (policy?.deny ?? []).some((pattern) => {
			const parsed = parseNormalizedDomainPolicyPattern(pattern);
			return !parsed || parsed.kind === "all" || parsed.domain === exact || String(parsed.domain).endsWith(`.${domain}`) || (parsed.kind === "subdomains" && domain.endsWith(`.${parsed.domain}`));
		});
		if (!exact || !matchesNormalizedDomainPatternSet(policy, exact) || !allowsBelow(domain) || deniedBelow)
			throw unenforceable(`${domain} and all of its subdomains are not allowed here, and a search of ${domain} also visits its subdomains`);
	}
	return [...new Set(wanted)].sort();
}

/** The tokens the search's own model request spent, in the units a ModelCall records. */
function searchUsage(model: ModelProviderRef, response: ModelResponse): WebSearchBackendUsage | undefined {
	const usage = response.usage;
	if (!usage) return undefined;
	const counts = {
		input_tokens: usage.input_tokens,
		cached_input_tokens: usage.cached_input_tokens,
		output_tokens: usage.output_tokens,
		reasoning_tokens: usage.reasoning_tokens,
	};
	const present = Object.fromEntries(Object.entries(counts).filter(([, value]) => typeof value === "number" && Number.isFinite(value)));
	if (!Object.keys(present).length) return undefined;
	return { provider_id: model.provider_id, model_id: model.model_id, ...present };
}

function unenforceable(reason: string): WebToolExecutionError {
	return new WebToolExecutionError({ code: "web_domain_policy_unenforceable", message: `Not run: ${reason}.`, retryable: false });
}

/**
 * The sources the answer cites, in order and once each. The answer comes with each citation written as a link
 * [label](<url>); a source's snippet is the text just before its first link.
 */
function citedResults(response: ModelResponse, maxResults: number): WebSearchBackendResult[] {
	const text = response.assistant_text ?? "";
	const results = new Map<string, WebSearchBackendResult>();
	for (const citation of response.citations ?? []) {
		if (results.has(citation.url)) continue;
		const link = text.indexOf(`](<${citation.url}>)`);
		const open = link < 0 ? -1 : text.lastIndexOf("[", link);
		const after = (marker: string) => {
			const at = text.lastIndexOf(marker, open);
			return at < 0 ? 0 : at + marker.length;
		};
		const from = Math.max(0, open - SNIPPET_CODE_UNITS, after("\n\n"), after(">)"));
		const cited = open < 0 ? undefined : text.slice(from, open).replace(/^[\s.,;:]+/, "").trim() || undefined;
		results.set(citation.url, {
			url: citation.url,
			...(citation.title ? { title: citation.title } : {}),
			...(cited ? { snippet: cited } : {}),
		});
	}
	for (const call of response.hosted_tool_calls ?? []) {
		for (const url of sourceUrls(call.action)) if (!results.has(url)) results.set(url, { url });
	}
	return [...results.values()].slice(0, maxResults);
}

function sourceUrls(action: unknown): string[] {
	if (!action || typeof action !== "object" || Array.isArray(action)) return [];
	const sources = (action as { sources?: unknown }).sources;
	if (!Array.isArray(sources)) return [];
	return sources.flatMap((source) =>
		source && typeof source === "object" && typeof (source as { url?: unknown }).url === "string" ? [(source as { url: string }).url] : []);
}
