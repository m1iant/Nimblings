import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { webInvocationPolicyDenial } from "../../../../../tools/web/invocationPolicy";
import { describe, expect, it } from "vitest";

import {
	normalizedDomainPatternSetCanAdmit,
	normalizedDomainPatternMatches,
	normalizeDomainName,
	matchesNormalizedDomainPatternSet,
} from "../../../../../core";
import {
	WEB_FETCH_CONNECT_ATTEMPTS,
	WEB_FETCH_CONNECT_TIMEOUT_MS,
	WEB_FETCH_DNS_ATTEMPTS,
	WEB_FETCH_DNS_TIMEOUT_MS,
	WEB_FETCH_HEADERS_TIMEOUT_MS,
	WEB_FETCH_MAX_DECODED_BYTES,
	WEB_FETCH_MAX_REDIRECTS,
	WEB_FETCH_MAX_WIRE_BYTES,
	WEB_FETCH_TOTAL_TIMEOUT_MS,
	WEB_MODEL_TEXT_MAX_BYTES,
	WEB_SEARCH_MAX_DOMAINS,
	WEB_SEARCH_MAX_RECENCY_DAYS,
	WEB_SEARCH_MAX_RESULTS,
	WEB_SEARCH_QUERY_MAX_CHARS,
	WEB_SEARCH_TOTAL_TIMEOUT_MS,
	WEB_STRUCTURED_MAX_BYTES,
	normalizePublicHttpsUrl,
	isPublicInternetAddress,
	normalizedAddressKey,
} from "../../../../../tools";

describe("Web normalized URL, domain, and address policy", () => {
	it("pins the V1 safety limits to the audited fixed bounds", () => {
		expect({
			search_query_chars: WEB_SEARCH_QUERY_MAX_CHARS,
			search_domains: WEB_SEARCH_MAX_DOMAINS,
			search_results: WEB_SEARCH_MAX_RESULTS,
			search_recency_days: WEB_SEARCH_MAX_RECENCY_DAYS,
			search_total_ms: WEB_SEARCH_TOTAL_TIMEOUT_MS,
			fetch_total_ms: WEB_FETCH_TOTAL_TIMEOUT_MS,
			dns_ms: WEB_FETCH_DNS_TIMEOUT_MS,
			dns_attempts: WEB_FETCH_DNS_ATTEMPTS,
			connect_ms: WEB_FETCH_CONNECT_TIMEOUT_MS,
			connect_attempts: WEB_FETCH_CONNECT_ATTEMPTS,
			headers_ms: WEB_FETCH_HEADERS_TIMEOUT_MS,
			redirects: WEB_FETCH_MAX_REDIRECTS,
			wire_bytes: WEB_FETCH_MAX_WIRE_BYTES,
			decoded_bytes: WEB_FETCH_MAX_DECODED_BYTES,
			model_text_bytes: WEB_MODEL_TEXT_MAX_BYTES,
			structured_bytes: WEB_STRUCTURED_MAX_BYTES,
		}).toEqual({
			search_query_chars: 1_000,
			search_domains: 10,
			search_results: 10,
			search_recency_days: 3_650,
			search_total_ms: 15_000,
			fetch_total_ms: 30_000,
			dns_ms: 5_000,
			dns_attempts: 2,
			connect_ms: 8_000,
			connect_attempts: 3,
			headers_ms: 15_000,
			redirects: 5,
			wire_bytes: 2_097_152,
			decoded_bytes: 2_097_152,
			model_text_bytes: 32_000,
			structured_bytes: 64_000,
		});
	});

	it("normalizes IDNA domains and applies exact/subdomain label boundaries", () => {
		const unicode = normalizeDomainName("BÜCHER.example.");
		expect(unicode).toBe("xn--bcher-kva.example");
		const subdomain = normalizeDomainName("news.example.com");
		const apex = normalizeDomainName("example.com");
		const lookalike = normalizeDomainName("badexample.com");
		if (!subdomain || !apex || !lookalike) throw new Error("test domain");

		expect(normalizedDomainPatternMatches("*.example.com", subdomain)).toBe(
			true,
		);
		expect(normalizedDomainPatternMatches("*.example.com", apex)).toBe(false);
		expect(normalizedDomainPatternMatches("*.example.com", lookalike)).toBe(
			false,
		);
		expect(
			matchesNormalizedDomainPatternSet(
				{
					allow: ["example.com", "*.example.com"],
					deny: ["private.example.com"],
				},
				subdomain,
			),
		).toBe(true);
		expect(
			matchesNormalizedDomainPatternSet(
				{
					allow: ["example.com", "*.example.com"],
					deny: ["news.example.com"],
				},
				subdomain,
			),
		).toBe(false);
	});

	it("fails closed for malformed normalized-domain policy patterns", () => {
		const domain = normalizeDomainName("example.com");
		if (!domain) throw new Error("test domain");
		expect(
			matchesNormalizedDomainPatternSet({ allow: ["**.example.com"] }, domain),
		).toBe(false);
		expect(
			matchesNormalizedDomainPatternSet(
				{ allow: "*", deny: ["bad pattern"] },
				domain,
			),
		).toBe(false);
		expect(
			normalizedDomainPatternSetCanAdmit({
				allow: ["example.com", "bad pattern"],
			}),
		).toBe(false);
	});

	it("admits only absolute HTTPS URLs on port 443 with DNS hosts", () => {
		expect(
			normalizePublicHttpsUrl("https://BÜCHER.example:443/a?q=1#fragment"),
		).toMatchObject({
			serialized: "https://xn--bcher-kva.example/a?q=1",
			hostname: "xn--bcher-kva.example",
		});

		for (const url of [
			"http://example.com/",
			"https://example.com:444/",
			"https://user:password@example.com/",
			"https://127.0.0.1/",
			"https://[::1]/",
			"https://localhost/",
			"file:///etc/passwd",
		]) {
			expect(() => normalizePublicHttpsUrl(url), url).toThrow();
		}
	});

	it.each([
		"0.0.0.0",
		"10.1.2.3",
		"100.64.0.1",
		"127.0.0.1",
		"169.254.169.254",
		"172.16.0.1",
		"192.0.2.1",
		"192.168.1.1",
		"198.18.0.1",
		"198.51.100.1",
		"203.0.113.1",
		"224.0.0.1",
		"255.255.255.255",
		"::",
		"::1",
		"::ffff:127.0.0.1",
		"64:ff9b::7f00:1",
		"64:ff9b:1::1",
		"100:0:0:1::1",
		"2001:db8::1",
		"2002::1",
		"3fff::1",
		"5f00::1",
		"fc00::1",
		"fe80::1",
		"fec0::1",
		"ff02::1",
	])("rejects non-public address %s", (address) => {
		expect(isPublicInternetAddress(address)).toBe(false);
	});

	it.each([
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
	])("admits globally routable address %s", (address) => {
		expect(isPublicInternetAddress(address)).toBe(true);
	});

	it("normalizes IPv4-mapped peer addresses for DNS pin verification", () => {
		expect(normalizedAddressKey("::ffff:93.184.216.34")).toBe(
			normalizedAddressKey("93.184.216.34"),
		);
	});
});


it("explains a denied Web domain with the allowed domain patterns", () => {
	const policy = resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "reader", nodeRunId: "run-reader", now: () => "2030-01-01T00:00:00.000Z", nodeGuardPolicy: { id: "opaque", web: { domains: { allow: ["example.org"] } } } }).effectivePolicy;
	expect(webInvocationPolicyDenial({ toolId: "tool:web.fetch", rawInput: { url: "https://example.com/path" }, policy })).toMatchObject({ code: "web_domain_denied", message: "Not run: this conversation does not allow you to use domain example.com. Allowed domains here: example.org." });
});


it("keeps the Web refusal code and explains disabled or unusable domain access", () => {
	for (const web of [{ fetch: "deny" as const }, { domains: { allow: [] } }]) {
		const policy = resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "reader", nodeRunId: "run-reader", now: () => "2030-01-01T00:00:00.000Z", nodeGuardPolicy: { id: "opaque", web } }).effectivePolicy;
		expect(webInvocationPolicyDenial({ toolId: "tool:web.fetch", rawInput: { url: "https://example.com" }, policy, graphNodeId: "reader", nodeRunId: "run-reader" })).toMatchObject({
			code: "fetch" in web ? "web_disabled" : "web_domain_denied",
			message: `Not run: this node does not allow you to ${"fetch" in web ? "use Web fetch" : "use any Web domain"}. Do it another way or say what is missing.`,
		});
	}
});

it("explains the normalized domain deny that wins over an overlapping allow", () => {
	const policy = resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "reader", now: () => "2030-01-01T00:00:00.000Z", nodeGuardPolicy: { id: "opaque", web: { domains: { allow: ["*.example.org"], deny: ["private.example.org"] } } } }).effectivePolicy;
	expect(webInvocationPolicyDenial({ toolId: "tool:web.fetch", rawInput: { url: "https://PRIVATE.EXAMPLE.ORG/path" }, policy })).toMatchObject({ code: "web_domain_denied", message: "Not run: this conversation does not allow you to use domain private.example.org because it matches forbidden domains: private.example.org. Use a different target, or say what you could not do.", retryable: false });
});
