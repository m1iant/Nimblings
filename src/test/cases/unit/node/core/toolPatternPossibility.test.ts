import { describe, expect, it } from "vitest";

import {
	domainPatternIssueMessage,
	genericPatternMatches,
	toolPatternCanMatch,
	toolPatternIssueMessage,
	unmatchableRequestedToolPatterns,
	unparseableDomainPatterns,
} from "../../../../../core";
import { parseMcpToolId } from "../../../../../mcp/toolId";

describe("tool pattern possibility check", () => {
	it.each([
		["*", true, true],
		["mcp:*", true, true],
		["mcp:github.*", true, true],
		["mcp:github.search", true, true],
		["mcp:github.issues.search", true, true],
		["*.search", true, true],
		["*search", true, true],
		["m*", true, true],
		["mcp:git*", true, true],
		["*p:github.search", true, true],
		["tool:*", false, true],
		["tool:file.read", false, true],
		["tool:sleep", false, true],
		["t*", false, true],
		["search", false, false],
		["github.search", false, false],
		["file.read", false, false],
		["search*", false, false],
		["mcp:*.search", false, false],
		["*search*", false, false],
		["**", false, false],
		["mcp:", false, false],
		["tool:", false, false],
	] as const)("%s: mcp.tools %s, tools.toolIds %s", (pattern, mcp, tools) => {
		expect([toolPatternCanMatch(pattern, "mcp"), toolPatternCanMatch(pattern, "tools")]).toEqual([
			mcp,
			tools,
		]);
	});

	it("keeps the exact MCP ID rule the same as src/mcp/toolId.ts", () => {
		for (const id of [
			"mcp:github.search",
			"mcp:a-b_c.d.e-f_g",
			"mcp:github.",
			"mcp:.search",
			"mcp:git hub.search",
			"mcp:github",
			"mcp:github.se/arch",
		]) {
			expect([id, toolPatternCanMatch(id, "mcp")]).toEqual([id, Boolean(parseMcpToolId(id))]);
		}
	});

	it("accepts a prefix or suffix pattern only when some well-formed ID really matches it", () => {
		const witnesses: Array<[string, string]> = [
			["m*", "mcp:a.b"],
			["mcp:git*", "mcp:github.search"],
			["mcp:github.*", "mcp:github.search"],
			["*p:github.search", "mcp:github.search"],
			["*.search", "mcp:github.issues.search"],
			["t*", "tool:x"],
		];
		for (const [pattern, id] of witnesses) expect(genericPatternMatches(pattern, id)).toBe(true);
	});

	it("collects allow and deny entries of both tool fields with their paths", () => {
		const issues = unmatchableRequestedToolPatterns(
			{
				tools: { toolIds: { allow: ["tool:file.read", "file.read"], deny: [] } },
				mcp: { tools: { allow: "*", deny: ["search", "mcp:github.delete_repo"] } },
			},
			"$.requested_ability_policy",
		);
		expect(issues).toEqual([
			{ path: "$.requested_ability_policy.tools.toolIds.allow[1]", pattern: "file.read", domain: "tools" },
			{ path: "$.requested_ability_policy.mcp.tools.deny[0]", pattern: "search", domain: "mcp" },
		]);
		expect(unmatchableRequestedToolPatterns({}, "$")).toEqual([]);
		expect(unmatchableRequestedToolPatterns(undefined, "$")).toEqual([]);
	});

	it("explains the problem in English without tool: examples for mcp.tools", () => {
		const mcp = toolPatternIssueMessage({ path: "$.mcp.tools.deny[0]", pattern: "search", domain: "mcp" });
		expect(mcp).toBe(
			'$.mcp.tools.deny[0] pattern "search" cannot match any full tool ID, so it would never take effect. ' +
				'Write a full tool ID such as "mcp:github.search", or a supported pattern: "*", "mcp:*", "mcp:<server>.*", "*.<tool>", or "*<suffix>". ' +
				'"*" is only allowed at the start or the end of a pattern. ' +
				'Note that "*.search" also matches "mcp:github.issues.search"; it is not an exact tool-name pattern. ' +
				'Server IDs belong in mcp.servers, where a bare server ID such as "github" is correct.',
		);
		expect(mcp).not.toContain("tool:");
		expect(
			toolPatternIssueMessage({ path: "$.tools.toolIds.allow[0]", pattern: "file.read", domain: "tools" }),
		).toContain('"mcp:github.search" or "tool:file.read"');
		expect(
			toolPatternIssueMessage(
				{ path: "default_ability_request.tools.deny[0]", pattern: "search", domain: "tools" },
				"mcp_servers",
			),
		).toMatch(/Server IDs belong in mcp_servers, where a bare server ID such as "github" is correct\.$/);
	});
});

describe("domain pattern check", () => {
	it("collects allow and deny entries the domain parser cannot read, and explains them in English", () => {
		const issues = unparseableDomainPatterns(
			{ web: { domains: { allow: ["*", "example.com", "*.example.com", "api.*"], deny: ["*example.com"] } } },
			"$.requested_ability_policy",
		);
		expect(issues).toEqual([
			{ path: "$.requested_ability_policy.web.domains.allow[3]", pattern: "api.*" },
			{ path: "$.requested_ability_policy.web.domains.deny[0]", pattern: "*example.com" },
		]);
		expect(unparseableDomainPatterns({ web: { domains: { allow: "*" } } }, "$")).toEqual([]);
		expect(unparseableDomainPatterns(undefined, "$")).toEqual([]);
		expect(domainPatternIssueMessage(issues[0]!)).toBe(
			'$.requested_ability_policy.web.domains.allow[3] pattern "api.*" is not a domain pattern, so this list would refuse every domain. ' +
				'Write "*" for any domain, a full domain such as "example.com" for that domain only (not "www.example.com"; list both to allow both), ' +
				'or "*." before a domain, such as "*.example.com", for its subdomains (not the domain itself). ' +
				'"*" may not appear anywhere else in a domain pattern. ' +
				'A domain pattern names a domain of two or more labels: no scheme, port, path or IP address, and no single-label host such as "localhost".',
		);
	});
});
