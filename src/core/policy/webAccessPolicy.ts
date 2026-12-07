import { abilityRefusal } from "./abilityRefusalText";
import type { PatternSetLike } from "./patternMatching";
import type { EffectiveAbilityPolicy } from "./abilityPolicy";

declare const normalizedDomainBrand: unique symbol;

/** Lower-case ASCII DNS name without a trailing root dot. */
export type NormalizedDomainName = string & {
	readonly [normalizedDomainBrand]: true;
};

export type NormalizedDomainPolicyPattern =
	| Readonly<{ kind: "all" }>
	| Readonly<{ kind: "exact"; domain: NormalizedDomainName }>
	| Readonly<{ kind: "subdomains"; domain: NormalizedDomainName }>;

export function normalizeDomainName(
	value: string,
): NormalizedDomainName | undefined {
	if (value.length === 0 || value.trim() !== value || value.includes("\0")) {
		return undefined;
	}
	const withoutRootDot = value.endsWith(".") ? value.slice(0, -1) : value;
	if (withoutRootDot.length === 0 || withoutRootDot.length > 253) {
		return undefined;
	}
	if (/[/\\@:?#%[\]\s]/u.test(withoutRootDot)) return undefined;
	let ascii: string;
	try {
		ascii = new URL(`https://${withoutRootDot}/`).hostname.toLowerCase();
	} catch {
		return undefined;
	}
	if (
		ascii.length === 0 ||
		ascii.length > 253 ||
		ascii.includes("..") ||
		isNormalizedIpv4Literal(ascii)
	) {
		return undefined;
	}
	const labels = ascii.split(".");
	if (labels.length < 2) return undefined;
	if (
		labels.some(
			(label) =>
				label.length === 0 ||
				label.length > 63 ||
				!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
		)
	) {
		return undefined;
	}
	return ascii as NormalizedDomainName;
}

function isNormalizedIpv4Literal(value: string): boolean {
	const parts = value.split(".");
	return (
		parts.length === 4 &&
		parts.every(
			(part) =>
				/^\d{1,3}$/u.test(part) &&
				Number.parseInt(part, 10) >= 0 &&
				Number.parseInt(part, 10) <= 255,
		)
	);
}

export function parseNormalizedDomainPolicyPattern(
	value: string,
): NormalizedDomainPolicyPattern | undefined {
	if (value === "*") return { kind: "all" };
	if (value.startsWith("*.")) {
		const domain = normalizeDomainName(value.slice(2));
		return domain ? { kind: "subdomains", domain } : undefined;
	}
	const domain = normalizeDomainName(value);
	return domain ? { kind: "exact", domain } : undefined;
}

export function normalizedDomainPatternMatches(
	pattern: string,
	domain: NormalizedDomainName,
): boolean {
	const parsed = parseNormalizedDomainPolicyPattern(pattern);
	if (!parsed) return false;
	if (parsed.kind === "all") return true;
	if (parsed.kind === "exact") return domain === parsed.domain;
	return domain.endsWith(`.${parsed.domain}`);
}

/**
 * Domain policy is label-boundary aware and fail-closed for malformed policy
 * patterns. Deny patterns always win.
 */
export function matchesNormalizedDomainPatternSet(
	patternSet: PatternSetLike | undefined,
	domain: NormalizedDomainName,
): boolean {
	if (!patternSet) return true;
	const deny = patternSet.deny ?? [];
	if (deny.some((pattern) => !parseNormalizedDomainPolicyPattern(pattern))) {
		return false;
	}
	if (deny.some((pattern) => normalizedDomainPatternMatches(pattern, domain))) {
		return false;
	}
	if (patternSet.allow === undefined || patternSet.allow === "*") return true;
	if (
		patternSet.allow.some(
			(pattern) => !parseNormalizedDomainPolicyPattern(pattern),
		)
	) {
		return false;
	}
	return patternSet.allow.some((pattern) =>
		normalizedDomainPatternMatches(pattern, domain),
	);
}

export function normalizedDomainPatternSetCanAdmit(
	patternSet: PatternSetLike | undefined,
): boolean {
	if (!patternSet) return true;
	const deny = patternSet.deny ?? [];
	if (deny.some((pattern) => !parseNormalizedDomainPolicyPattern(pattern))) {
		return false;
	}
	if (deny.some((pattern) => pattern === "*")) return false;
	if (patternSet.allow === undefined || patternSet.allow === "*") return true;
	if (
		patternSet.allow.some(
			(pattern) => !parseNormalizedDomainPolicyPattern(pattern),
		)
	) {
		return false;
	}
	return patternSet.allow.some((pattern) => {
		const parsed = parseNormalizedDomainPolicyPattern(pattern);
		if (!parsed) return false;
		return !deny.some((denied) => domainPatternContains(denied, parsed));
	});
}

function domainPatternContains(
	containerValue: string,
	contained: NormalizedDomainPolicyPattern,
): boolean {
	const container = parseNormalizedDomainPolicyPattern(containerValue);
	if (!container) return true;
	if (container.kind === "all") return true;
	if (contained.kind === "all") return false;
	if (container.kind === "exact") {
		return contained.kind === "exact" && container.domain === contained.domain;
	}
	if (contained.kind === "exact") {
		return contained.domain.endsWith(`.${container.domain}`);
	}
	return (
		contained.domain === container.domain ||
		contained.domain.endsWith(`.${container.domain}`)
	);
}

export type WebPolicyAction = "search" | "fetch";

export type WebPolicyAdmission =
	| Readonly<{ allowed: true; domains: readonly string[] }>
	| Readonly<{
			allowed: false;
			code: "web_disabled" | "web_domain_denied";
			message: string;
			domain?: string;
	  }>;

export function checkEffectiveWebPolicy(input: {
	policy: EffectiveAbilityPolicy;
	action: WebPolicyAction;
	nodeRunId?: string;
	refusalContext?: string;
	graphNodeId?: string;
	domains?: readonly string[];
}): WebPolicyAdmission {
	if (input.policy.web[input.action] === "deny") {
		return {
			allowed: false,
			code: "web_disabled",
			message: abilityRefusal({ effectivePolicy: input.policy, nodeRunId: input.nodeRunId, refusalContext: input.refusalContext }, `use Web ${input.action}`, "domains", input.policy.web.domains, true),
		};
	}
	if (!normalizedDomainPatternSetCanAdmit(input.policy.web.domains)) {
		return {
			allowed: false,
			code: "web_domain_denied",
			message: abilityRefusal({ effectivePolicy: input.policy, nodeRunId: input.nodeRunId, refusalContext: input.refusalContext }, "use any Web domain", "domains", input.policy.web.domains, true),
		};
	}

	const normalizedDomains: string[] = [];
	for (const rawDomain of input.domains ?? []) {
		const domain = normalizeDomainName(rawDomain);
		if (
			!domain ||
			!matchesNormalizedDomainPatternSet(input.policy.web.domains, domain)
		) {
			return {
				allowed: false,
				code: "web_domain_denied",
				message: abilityRefusal({ effectivePolicy: input.policy, nodeRunId: input.nodeRunId, refusalContext: input.refusalContext }, `use domain ${rawDomain}`, "domains", input.policy.web.domains, false, domain ? input.policy.web.domains?.deny?.filter(pattern => normalizedDomainPatternMatches(pattern, domain)) : []),
				domain: rawDomain,
			};
		}
		normalizedDomains.push(domain);
	}
	return { allowed: true, domains: normalizedDomains };
}

export type DomainPatternIssue = Readonly<{ path: string; pattern: string }>;

/**
 * Each web.domains allow/deny entry the domain parser cannot read. A list
 * holding one refuses every domain, so new policies reject it when written.
 */
export function unparseableDomainPatterns(
	policy: Readonly<{ web?: Readonly<{ domains?: PatternSetLike }> }> | undefined,
	path: string,
): DomainPatternIssue[] {
	const domains = policy?.web?.domains;
	if (!domains) return [];
	const issues: DomainPatternIssue[] = [];
	for (const field of ["allow", "deny"] as const) {
		const patterns = domains[field];
		if (!Array.isArray(patterns)) continue;
		patterns.forEach((pattern, index) => {
			if (!parseNormalizedDomainPolicyPattern(pattern)) {
				issues.push({ path: `${path}.web.domains.${field}[${index}]`, pattern });
			}
		});
	}
	return issues;
}

/** The author- and model-facing explanation of one unparseable domain pattern. */
export function domainPatternIssueMessage(issue: DomainPatternIssue): string {
	return (
		`${issue.path} pattern ${JSON.stringify(issue.pattern)} is not a domain pattern, so this list would refuse every domain. ` +
		'Write "*" for any domain, a full domain such as "example.com" for that domain only (not "www.example.com"; list both to allow both), ' +
		'or "*." before a domain, such as "*.example.com", for its subdomains (not the domain itself). ' +
		'"*" may not appear anywhere else in a domain pattern. ' +
		'A domain pattern names a domain of two or more labels: no scheme, port, path or IP address, and no single-label host such as "localhost".'
	);
}
