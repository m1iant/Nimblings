import {
	type EffectiveAbilityPolicy,
	parseNormalizedDomainPolicyPattern,
} from "../core";
import type { ModelToolSpec } from "../abilityPolicy";
import type { ModelProviderRef } from "./types";

const OPENAI_WEB_SEARCH_DOMAIN_FILTER_LIMIT = 100;

export type ProviderHostedToolProjection = {
	tools: ModelToolSpec[];
	filtered: Array<{
		abilityId: string;
		reasonCode: "provider_hosted_tool_unavailable";
		message: string;
	}>;
};

export function projectProviderHostedTools(input: {
	tools: readonly ModelToolSpec[];
	model?: ModelProviderRef;
	effectivePolicy: EffectiveAbilityPolicy;
}): ProviderHostedToolProjection {
	const tools: ModelToolSpec[] = [];
	const filtered: ProviderHostedToolProjection["filtered"] = [];
	for (const tool of input.tools) {
		const execution = tool.provider_execution;
		if (!execution) {
			tools.push(tool);
			continue;
		}
		if (!input.model || execution.provider_id !== input.model.provider_id) {
			filtered.push({
				abilityId: tool.id,
				reasonCode: "provider_hosted_tool_unavailable",
				message: input.model
					? `${tool.id} requires provider ${execution.provider_id}, but this ModelCall uses ${input.model.provider_id}.`
					: `${tool.id} requires an explicit ${execution.provider_id} ModelCall selection.`,
			});
			continue;
		}
		if (execution.tool_type !== "web_search") {
			filtered.push({
				abilityId: tool.id,
				reasonCode: "provider_hosted_tool_unavailable",
				message: `${tool.id} has an unsupported provider-hosted tool type.`,
			});
			continue;
		}
		const filterProjection = openAiWebSearchFilters(input.effectivePolicy);
		if (!filterProjection.ok) {
			filtered.push({
				abilityId: tool.id,
				reasonCode: "provider_hosted_tool_unavailable",
				message: filterProjection.message,
			});
			continue;
		}
		tools.push({
			...tool,
			provider_execution: {
				...execution,
				...(filterProjection.filters
					? { filters: filterProjection.filters }
					: { filters: undefined }),
			},
		});
	}
	return { tools, filtered };
}

function openAiWebSearchFilters(policy: EffectiveAbilityPolicy):
	| {
			ok: true;
			filters?: {
				allowed_domains?: readonly string[];
			};
	  }
	| { ok: false; message: string } {
	if ((policy.web.domains?.deny?.length ?? 0) > 0) {
		return {
			ok: false,
			message:
				"Web deny policy cannot be represented by OpenAI hosted-search allow filters.",
		};
	}
	const allowed = providerSafeAllowedDomains(policy.web.domains?.allow);
	if (!allowed.ok) return allowed;
	if ((allowed.domains?.length ?? 0) > OPENAI_WEB_SEARCH_DOMAIN_FILTER_LIMIT) {
		return {
			ok: false,
			message: `Web domain policy exceeds OpenAI's ${OPENAI_WEB_SEARCH_DOMAIN_FILTER_LIMIT}-domain hosted-search filter bound.`,
		};
	}
	const filters = {
		...(allowed.domains ? { allowed_domains: allowed.domains } : {}),
	};
	return {
		ok: true,
		...(Object.keys(filters).length > 0 ? { filters } : {}),
	};
}

function providerSafeAllowedDomains(
	allow: "*" | readonly string[] | undefined,
): { ok: true; domains?: readonly string[] } | { ok: false; message: string } {
	if (allow === undefined || allow === "*" || allow.includes("*")) {
		return { ok: true };
	}
	const exact = new Set<string>();
	const subdomains = new Set<string>();
	for (const pattern of allow) {
		const parsed = parseNormalizedDomainPolicyPattern(pattern);
		if (!parsed || parsed.kind === "all") {
			return {
				ok: false,
				message:
					"Web allow policy cannot be represented exactly by OpenAI hosted-search domain filters.",
			};
		}
		(parsed.kind === "exact" ? exact : subdomains).add(parsed.domain);
	}
	const domains = [...new Set([...exact, ...subdomains])];
	if (domains.some((domain) => !exact.has(domain) || !subdomains.has(domain))) {
		return {
			ok: false,
			message:
				"OpenAI hosted-search allow filters include each domain and its subdomains; the effective policy must allow both explicitly or use an unrestricted allow policy.",
		};
	}
	return { ok: true, domains: domains.sort() };
}
