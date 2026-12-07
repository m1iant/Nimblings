import { describe, expect, it } from "vitest";

import {
	checkMcpToolAllowed,
	checkToolAllowed,
	resolveForActorTurn,
	resolveNodeAbilityPolicy,
} from "../../../../../abilityPolicy";
import type { TeammateDefinition } from "../../../../../config";
import {
	type EffectiveAbilityPolicy,
	type RequestedAbilityPolicy,
	normalizeDomainName,
	matchesNormalizedDomainPatternSet,
	matchesGenericPatternSet,
} from "../../../../../core";
import { resolveCurrentTeammateExecutionPolicy } from "../../../../../execution/agents/teammateExecutionPolicy";

const now = () => "2026-11-14T00:00:00.000Z";

/** The parent layer as the Flow runtime computes it for an AINode with its own ability_request. */
function nodeParentPolicy(nodeGuardPolicy: RequestedAbilityPolicy): EffectiveAbilityPolicy {
	return resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "worker",
		nodeGuardPolicy,
		now,
	}).effectivePolicy;
}

function teammate(tools: { allow?: "*" | string[]; deny?: string[] }): TeammateDefinition {
	return {
		schemaVersion: 1,
		id: "reviewer",
		name: "Reviewer",
		description: "Reviews.",
		prompt: "Review.",
		defaultAbilityRequest: { tools },
		sourcePath: "/tmp/reviewer.md",
		projectRelativePath: ".nimblings/teammates/reviewer.md",
		definitionHash: "hash",
	};
}

/** What a spawned Agent may call, resolved the way normalized-agent-runtime resolves its Turn policy. */
function childAllows(
	input: {
		parent: EffectiveAbilityPolicy;
		teammate?: TeammateDefinition;
		requested?: RequestedAbilityPolicy;
	},
	calls: Array<["mcp", string, string] | ["tool", string]>,
): Record<string, boolean> {
	const effectivePolicy = resolveCurrentTeammateExecutionPolicy({
		parentPolicy: input.parent,
		teammate: input.teammate,
		requestedPolicy: input.requested,
		actorId: "actor_child",
		turnId: "turn_child",
		now,
	});
	const ctx = { effectivePolicy, surface: "model_tool_call" as const };
	return Object.fromEntries(
		calls.map((call) =>
			call[0] === "mcp"
				? [`mcp:${call[1]}.${call[2]}`, checkMcpToolAllowed(call[1], call[2], {}, ctx).allowed]
				: [call[1], checkToolAllowed(call[1], ctx).allowed],
		),
	);
}

describe("narrowing an allow list across ability policy layers", () => {
	it("lets a spawned Agent narrow the parent's mcp.tools wildcard to one tool", () => {
		const parent = nodeParentPolicy({
			id: "node_policy",
			profile: "custom",
			mcp: { tools: { allow: ["mcp:github.*"] } },
		});
		expect(
			childAllows(
				{
					parent,
					requested: { id: "spawn_policy", profile: "custom", mcp: { tools: { allow: ["mcp:github.search"] } } },
				},
				[
					["mcp", "github", "search"],
					["mcp", "github", "delete_repo"],
					["mcp", "gitlab", "search"],
				],
			),
		).toEqual({
			"mcp:github.search": true,
			"mcp:github.delete_repo": false,
			"mcp:gitlab.search": false,
		});
	});

	it("lets a spawn request narrow a Teammate's tools wildcard to one tool", () => {
		const parent = nodeParentPolicy({ id: "node_policy", profile: "custom" });
		expect(
			childAllows(
				{
					parent,
					teammate: teammate({ allow: ["mcp:github.*", "tool:file.*"] }),
					requested: {
						id: "spawn_policy",
						profile: "custom",
						tools: { toolIds: { allow: ["mcp:github.search", "tool:file.read"] } },
					},
				},
				[
					["tool", "mcp:github.search"],
					["tool", "tool:file.read"],
					["tool", "mcp:github.delete_repo"],
					["tool", "tool:file.write"],
					["tool", "tool:shell.exec"],
				],
			),
		).toEqual({
			"mcp:github.search": true,
			"tool:file.read": true,
			"mcp:github.delete_repo": false,
			"tool:file.write": false,
			"tool:shell.exec": false,
		});
	});
});

type AllowList = "*" | string[] | undefined;

/** The merged mcp.tools allow list of two layers, through the production resolver. */
function mergedAllow(parent: AllowList, child: AllowList): AllowList {
	const layer = (id: string, allow: AllowList): RequestedAbilityPolicy => ({
		id,
		profile: "custom",
		...(allow === undefined ? {} : { mcp: { tools: { allow } } }),
	});
	const allow = resolveForActorTurn({
		parentPolicy: layer("parent", parent),
		requestedPolicy: layer("child", child),
		actorId: "actor_child",
		turnId: "turn_child",
		now,
	}).mcp.tools?.allow;
	return allow === "*" || allow === undefined ? allow : [...allow];
}

const allows = (list: AllowList, value: string) =>
	matchesGenericPatternSet(list === undefined ? undefined : { allow: list }, value);

describe("allow list merge rule", () => {
	it.each([
		["*", ["mcp:github.search"], ["mcp:github.search"]],
		[["mcp:github.search"], "*", ["mcp:github.search"]],
		[["mcp:github.search"], ["mcp:github.search"], ["mcp:github.search"]],
		[["mcp:github.*"], ["mcp:github.search"], ["mcp:github.search"]],
		[["mcp:github.search"], ["mcp:github.*"], ["mcp:github.search"]],
		[["mcp:*"], ["mcp:github.*"], ["mcp:github.*"]],
		[["*.search"], ["mcp:github.search"], ["mcp:github.search"]],
		[["*search"], ["*.search"], ["*.search"]],
		[["mcp:github.search"], ["mcp:gitlab.search"], []],
		[["mcp:github.*"], ["mcp:gitlab.*"], []],
		// A prefix and a suffix overlap but no single pattern says "both": dropped (stricter).
		[["mcp:github.*"], ["*.search"], []],
		[["mcp:github.*", "mcp:gitlab.search"], ["mcp:github.search", "*.search"], ["mcp:gitlab.search", "mcp:github.search"]],
	] as const)("merges %j with %j into %j", (parent, child, expected) => {
		const merged = mergedAllow(
			parent === "*" ? "*" : [...parent],
			child === "*" ? "*" : [...child],
		);
		expect(merged).toEqual(expected);
	});

	it("never allows a value that either layer does not allow (table and random lists)", () => {
		const patterns = [
			"*", "mcp:*", "mcp:github.*", "mcp:gitlab.*", "mcp:github.s*", "*.search", "*search", "*.delete",
			"mcp:github.search", "mcp:github.research", "mcp:gitlab.search", "mcp:github.delete", "tool:*",
			"tool:file.*", "tool:file.read", "*read", "t*", "m*", "*x*", "mcp:*.search",
		];
		const values = [
			"mcp:github.search", "mcp:github.research", "mcp:github.delete", "mcp:gitlab.search",
			"mcp:gitlab.delete", "mcp:other.search", "tool:file.read", "tool:file.write", "tool:shell.exec",
			"*x*", "mcp:*.search", "search", "",
		];
		let seed = 0x5eed;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const pick = (): AllowList => {
			const roll = random();
			if (roll < 0.08) return undefined;
			if (roll < 0.16) return "*";
			return Array.from({ length: Math.floor(random() * 4) }, () => patterns[Math.floor(random() * patterns.length)] as string);
		};
		const pairs: Array<[AllowList, AllowList]> = patterns.flatMap((a) => patterns.map((b): [AllowList, AllowList] => [[a], [b]]));
		for (let index = 0; index < 400; index += 1) pairs.push([pick(), pick()]);
		for (const [parent, child] of pairs) {
			const merged = mergedAllow(parent, child);
			for (const value of values) {
				if (allows(merged, value)) {
					expect({ parent, child, value, parentAllows: allows(parent, value), childAllows: allows(child, value) }).toEqual({
						parent, child, value, parentAllows: true, childAllows: true,
					});
				}
			}
		}
	});

	it("keeps the old result exactly when the lists only share identical strings", () => {
		// The old rule kept the parent's entries that the child spelled identically, in the parent's order.
		const oldRule = (parent: AllowList, child: AllowList): AllowList => {
			if (child === undefined) return parent;
			if (parent === undefined || parent === "*") return child;
			if (child === "*") return parent;
			return parent.filter((item) => child.includes(item));
		};
		const exact = ["mcp:github.search", "mcp:github.delete", "mcp:gitlab.search", "tool:file.read", "tool:shell.exec"];
		let seed = 0xc0de;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const pick = () => Array.from({ length: 1 + Math.floor(random() * 4) }, () => exact[Math.floor(random() * exact.length)] as string);
		const cases: Array<[AllowList, AllowList]> = [
			[["mcp:github.*"], ["mcp:github.*"]],
			[["mcp:github.*", "*.search"], ["*.search", "mcp:github.*"]],
			[["tool:*"], "*"],
			["*", ["tool:*"]],
		];
		for (let index = 0; index < 200; index += 1) cases.push([pick(), pick()]);
		for (const [parent, child] of cases) {
			expect({ parent, child, merged: mergedAllow(parent, child) }).toEqual({
				parent, child, merged: oldRule(parent, child),
			});
		}
	});
});

/** Every pattern-set field the ability policy merges, with the matcher that field is checked with. */
const MERGED_FIELDS: Array<{
	name: string;
	layer: (allow: AllowList) => Partial<RequestedAbilityPolicy>;
	read: (policy: EffectiveAbilityPolicy) => { allow?: "*" | readonly string[]; deny?: readonly string[] } | undefined;
	allows: (set: { allow?: "*" | readonly string[] } | undefined, value: string) => boolean;
	patterns: string[];
	values: string[];
}> = (() => {
	const generic = (set: { allow?: "*" | readonly string[] } | undefined, value: string) => matchesGenericPatternSet(set, value);
	const genericPatterns = ["*", "a*", "ab*", "abc", "abd", "*c", "*bc", "*x*", "a*c", "b*"];
	const genericValues = ["abc", "abd", "abx", "xbc", "c", "a", "", "*x*", "a*c"];
	const field = (name: string, path: [string, string], patterns = genericPatterns, values = genericValues) => ({
		name,
		layer: (allow: AllowList) => (allow === undefined ? {} : { [path[0]]: { [path[1]]: { allow } } }) as Partial<RequestedAbilityPolicy>,
		read: (policy: EffectiveAbilityPolicy) =>
			(policy as unknown as Record<string, Record<string, { allow?: "*" | readonly string[] } | undefined>>)[path[0]]?.[path[1]],
		allows: generic,
		patterns,
		values,
	});
	return [
		field("tools.toolIds", ["tools", "toolIds"]),
		field("tools.toolTags", ["tools", "toolTags"]),
		field("shell.cwd", ["shell", "cwd"]),
		field("shell.commands", ["shell", "commands"]),
		field("mcp.servers", ["mcp", "servers"]),
		field("mcp.tools", ["mcp", "tools"]),
		field("mcp.resources", ["mcp", "resources"]),
		field("skills.skillNames", ["skills", "skillNames"]),
		field("agents.agentKinds", ["agents", "agentKinds"]),
		field("typescript.bindings", ["typescript", "bindings"]),
		field("variables.read", ["variables", "read"]),
		field("variables.write", ["variables", "write"]),
		{
			...field(
				"web.domains",
				["web", "domains"],
				// Includes patterns the domain parser rejects ("api.*", "*example.com", "*.com", ""): a list
				// holding one is refused whole, and the merge must keep it refused.
				["*", "*.example.com", "example.com", "api.example.com", "evil.com", "www.example.com", "api.*", "*example.com", "*.com", ""],
				["api.example.com", "example.com", "www.example.com", "evil.com", "apiexample.com"],
			),
			allows: (set: { allow?: "*" | readonly string[] } | undefined, value: string) => {
				const domain = normalizeDomainName(value);
				return domain !== undefined && matchesNormalizedDomainPatternSet(set, domain);
			},
		},
	];
})();

function mergeField(fieldIndex: number, parent: AllowList, child: AllowList) {
	const field = MERGED_FIELDS[fieldIndex]!;
	const layer = (id: string, allow: AllowList): RequestedAbilityPolicy => ({ id, profile: "custom", ...field.layer(allow) });
	return field.read(
		resolveForActorTurn({
			parentPolicy: layer("parent", parent),
			requestedPolicy: layer("child", child),
			actorId: "actor_child",
			turnId: "turn_child",
			now,
		}),
	);
}

describe("allow list merge across every merged field", () => {
	it.each(MERGED_FIELDS.map((field, index) => [field.name, index] as const))(
		"%s never allows a value that either layer refuses, under that field's own matcher",
		(ignoredName, index) => {
			const field = MERGED_FIELDS[index]!;
			const asSet = (allow: AllowList) => (allow === undefined ? undefined : { allow });
			let seed = 0xab + index;
			const random = () => {
				seed = (seed * 1103515245 + 12345) & 0x7fffffff;
				return seed / 0x7fffffff;
			};
			const pick = (): AllowList => {
				const roll = random();
				if (roll < 0.08) return undefined;
				if (roll < 0.16) return "*";
				return Array.from({ length: Math.floor(random() * 4) }, () => field.patterns[Math.floor(random() * field.patterns.length)] as string);
			};
			const pairs: Array<[AllowList, AllowList]> = field.patterns.flatMap((a) =>
				field.patterns.map((b): [AllowList, AllowList] => [[a], [b]]),
			);
			for (let round = 0; round < 200; round += 1) pairs.push([pick(), pick()]);
			for (const [parent, child] of pairs) {
				const merged = mergeField(index, parent, child);
				for (const value of field.values) {
					if (field.allows(merged, value)) {
						expect({ field: field.name, parent, child, value, parent_allows: field.allows(asSet(parent), value), child_allows: field.allows(asSet(child), value) }).toEqual({
							field: field.name, parent, child, value, parent_allows: true, child_allows: true,
						});
					}
				}
			}
		},
	);

	it("merges well-formed web.domains allow lists exactly as before (spelling intersection)", () => {
		const index = MERGED_FIELDS.findIndex((field) => field.name === "web.domains");
		const cases: Array<[AllowList, AllowList, AllowList]> = [
			[["example.com", "api.example.com", "example.com"], ["example.com", "evil.com"], ["example.com", "example.com"]],
			[["*.example.com"], ["*.example.com", "api.example.com"], ["*.example.com"]],
			["*", ["api.example.com"], ["api.example.com"]],
			[["api.example.com"], "*", ["api.example.com"]],
			[undefined, ["api.example.com"], ["api.example.com"]],
			[["api.example.com"], undefined, ["api.example.com"]],
		];
		for (const [parent, child, expected] of cases) {
			expect({ parent, child, merged: mergeField(index, parent, child)?.allow }).toEqual({ parent, child, merged: expected });
		}
	});

	it.each([
		// Each side holds a malformed pattern and so refuses every domain; intersecting by spelling alone
		// would keep only "evil.com" and allow it.
		[["evil.com", "api.*"], ["evil.com", "*example.com"]],
		[["evil.com", "api.*"], ["evil.com"]],
	] as const)("keeps web.domains %j merged with %j refusing evil.com", (parent, child) => {
		const index = MERGED_FIELDS.findIndex((field) => field.name === "web.domains");
		const merged = mergeField(index, [...parent], [...child]);
		const domain = normalizeDomainName("evil.com");
		if (!domain) throw new Error("Expected a normalized domain.");
		expect(matchesNormalizedDomainPatternSet(merged, domain)).toBe(false);
	});

	it.each([
		// The domain matcher rejects "*example.com" outright, so the parent allows no domain at all;
		// the malformed pattern is carried into the merge so it stays refused.
		[["*example.com"], ["api.example.com"], ["*example.com"]],
		// "*.example.com" is a valid domain pattern, but domain allow lists still intersect by spelling.
		[["*.example.com"], ["api.example.com"], []],
	] as const)("keeps web.domains %j narrowed by %j refusing api.example.com (merged %j)", (parent, child, expected) => {
		const index = MERGED_FIELDS.findIndex((field) => field.name === "web.domains");
		const merged = mergeField(index, [...parent], [...child]);
		expect(merged?.allow).toEqual(expected);
		const domain = normalizeDomainName("api.example.com");
		if (!domain) throw new Error("Expected a normalized domain.");
		expect(matchesNormalizedDomainPatternSet(merged, domain)).toBe(false);
	});
});
