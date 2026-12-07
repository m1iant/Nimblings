import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { buildTeammateDefinition } from "../../../../../config/teammateDefinition";
import {
	buildCaptainModelRequest,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
} from "../../../../../turnLoop";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import { sortedJson } from "../../../../../core";
import type { ModelRequest } from "../../../../../model";
import { recordingRequestValue } from "../../../../../model/recording/recordedProviderAdapter";
import { stableJson } from "../../../../../core";
import { parseSkillMarkdown } from "../../../../../skills";

// These inputs come from the four special-key suites; only the two production
// encoders under comparison are invoked here, not the Graph fixture encoders.
const specialKeyInputs = [
	{
		label: "core special keys",
		json: '{"prototype":{"constructor":"nested"},"constructor":{"prototype":true},"__proto__":{"__proto__":"captain"}}',
	},
	{
		label: "storage special keys",
		json: '{"prototype":{"__proto__":3},"constructor":{"constructor":2},"__proto__":{"prototype":1}}',
	},
	{
		label: "graph hash special keys",
		json: '{"prototype":{"prototype":"nested"},"constructor":2,"__proto__":{"constructor":1}}',
	},
	{
		label: "graph builder special keys",
		json: '{"prototype":{"__proto__":"nested"},"constructor":"constructor-value","__proto__":{"marker":"captain"}}',
	},
	{
		label: "storage integer-like keys",
		json: '{"b":2,"10":"ten","2":"two","a":1}',
	},
	{
		label: "storage prototype-like data keys",
		json: '{"constructor":2,"normal":4,"prototype":3,"__proto__":{"polluted":"no"}}',
	},
	{ label: "storage primitive proto key", json: '{"a":1,"__proto__":7}' },
	{ label: "toString data key", json: '{"toString":"data","constructor":2}' },
];

function completeRequestFixtures(): Array<{ label: string; request: ModelRequest }> {
	const config = { model: { provider_id: "fake", model_id: "captain" } };
	const input = {
		sessionId: "session_captain",
		projectRoot: "/project",
		messageText: "Hello",
		tools: [],
		requestedBy: {
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turnMatrixCaptain",
		},
	};
	// The pure Captain path and identities from outside-graph-request-matrix.test.ts;
	// it builds a complete request without a Flow, adapter, database or provider.
	const captainModelRequest = buildCaptainModelRequest(config, input);
	// The tool definitions, history and checkpoint path from captain-request.test.ts.
	const withTools = buildCaptainModelRequest(config, {
		...input,
		messageText: "Create the requested Graph.",
		tools: CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
	});
	const withHistory = buildCaptainModelRequest(config, {
		...input,
		sessionId: "session_test",
		projectRoot: "/workspace",
		messageText: "Current request",
		messageItemId: "conversation_item_current",
		history: Array.from({ length: 20 }, (_, index) => ({
			role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
			text: `Earlier message ${index + 1}`,
			itemId: `conversation_item_${index + 1}`,
		})),
		requestedBy: { ...input.requestedBy, turnId: "turn_current" },
	});
	const withFollowup = buildCaptainModelRequest(config, {
		...input,
		messageText: "Create the Graph.",
		toolResultFollowups: [{
			toolCallId: "call_captain_graph_create",
			toolId: "tool:graph.create",
			ok: true,
			summary: "Created the requested Graph preview.",
			modelText: "The Graph preview is ready.",
			structured: {
				kind: "graph.create",
				graph_id: "graph_actual",
				graph_preview_id: "graph_preview_actual",
				preview_hash: "preview_hash_actual",
			},
			contentRefs: ["content_graph_preview"],
			providerMetadata: {
				provider_tool_name: "graph_create",
				provider_call_id: "provider_call_captain_graph_create",
			},
		}],
	});
	return [
		{ label: "outside-graph Captain", request: captainModelRequest },
		{ label: "Captain with Graph tools", request: withTools },
		{ label: "Captain with twenty history messages", request: withHistory },
		{ label: "Captain with structured tool followup", request: withFollowup },
		{ label: "Captain compaction checkpoint", request: buildContextCompactionRequestFrom(withHistory) },
	];
}

describe("sortedJson and stableJson retained comparison contract", () => {
	it.each(specialKeyInputs)("keeps both encoders equal for parity input $label", ({ json }) => {
		const value: unknown = JSON.parse(json);
		expect(stableJson(value)).toBe(sortedJson(value));
	});

	it.each(completeRequestFixtures())("keeps complete and recording-normalized bytes equal for $label", ({ request }) => {
		expect(request.input.length).toBeGreaterThan(0);
		expect(request.output_contract).toBeDefined();
		expect(stableJson(request)).toBe(sortedJson(request));
		const normalized = recordingRequestValue(request);
		expect(stableJson(normalized)).toBe(sortedJson(normalized));
	});

	it("keeps Teammate definition hash inputs equal across the retained encoders", () => {
		// Reviewer draft and optional-field samples from config/teammate-registry.test.ts.
		const draft = { id: "reviewer", name: "Reviewer", description: "Reviews changes.", prompt: "Review carefully." };
		for (const input of [draft, {
			...draft,
			id: "api",
			name: "Api",
			model: "custom-model",
			reasoningEffort: "high" as const,
			maxTurns: 7,
			tags: ["review"],
			ui: { color: "blue", icon: "owl" },
			defaultAbilityRequest: { tools: { deny: ["tool:shell.exec"] }, mcpServers: { allow: "*" as const } },
		}]) {
			const parsed = buildTeammateDefinition(input);
			expect(parsed.ok).toBe(true);
			if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
			const definition = parsed.definition;
			// Exact hashInput fields from computeTeammateDefinitionHash, excluding paths and hash.
			const hashInput = {
				schemaVersion: definition.schemaVersion,
				id: definition.id,
				name: definition.name,
				description: definition.description,
				model: definition.model,
				reasoningEffort: definition.reasoningEffort,
				maxTurns: definition.maxTurns,
				tags: definition.tags,
				ui: definition.ui,
				defaultAbilityRequest: definition.defaultAbilityRequest,
				prompt: definition.prompt,
			};
			const encoded = stableJson(hashInput);
			expect(encoded).toBe(sortedJson(hashInput));
			expect(createHash("sha256").update(encoded).digest("hex")).toBe(definition.definitionHash);
		}
	});

	it("keeps parsed Skill frontmatter hash inputs equal across the retained encoders", () => {
		// The markdown fixtures written by skills/skills.test.ts, parsed without filesystem IO.
		for (const [name, description, body] of [
			["frontend-review", "Use when reviewing UI implementation.", "# Frontend Review\n\nCheck layout and accessibility."],
			["database-migration", "Use when changing database schemas.", "# Database Migration\n\nValidate migration safety."],
		] as const) {
			const parsed = parseSkillMarkdown({
				path: `/fixture/${name}/SKILL.md`,
				skillDirName: name,
				text: ["---", `name: ${name}`, `description: ${description}`, "---", body, ""].join("\n"),
			});
			expect(parsed.ok).toBe(true);
			if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
			const { optional } = parsed.frontmatter;
			const hashInput = { name, description, optional };
			const encoded = stableJson(hashInput);
			expect(encoded).toBe(sortedJson(hashInput));
			expect(createHash("sha256").update(encoded).digest("hex")).toBe(parsed.frontmatter_hash);
		}
	});

	it("records the retained encoders' different handling of undefined roots", () => {
		expect(sortedJson(undefined)).toBeUndefined();
		expect(() => stableJson(undefined)).toThrow(TypeError);
	});

	it("records enumerable toJSON execution on the normalized copy and stable rejection", () => {
		const receivers: unknown[] = [];
		const value = {
			data: "raw",
			toJSON() {
				receivers.push(this);
				return { converted: this.data };
			},
		};
		expect(sortedJson(value)).toBe('{"converted":"raw"}');
		expect(receivers).toHaveLength(1);
		expect(receivers[0]).not.toBe(value);
		expect(Object.getPrototypeOf(receivers[0])).toBeNull();
		expect(() => stableJson(value)).toThrow(TypeError);
		expect(receivers).toHaveLength(1);
	});

	it.each(["non-enumerable own", "inherited"])("records normalized omission and stable rejection of %s toJSON", (placement) => {
		let calls = 0;
		const toJSON = () => { calls += 1; return { converted: true }; };
		const value = placement === "inherited"
			? Object.assign(Object.create({ toJSON }), { data: "raw" })
			: Object.defineProperty({ data: "raw" }, "toJSON", { value: toJSON });
		expect(sortedJson(value)).toBe('{"data":"raw"}');
		expect(() => stableJson(value)).toThrow(TypeError);
		expect(calls).toBe(0);
	});

	it("records Date flattening by sortedJson and rejection by stableJson", () => {
		const value = new Date("2026-07-05T00:00:00.000Z");
		expect(sortedJson(value)).toBe("{}");
		expect(() => stableJson(value)).toThrow(TypeError);
	});

	it("records getter evaluation by sortedJson without allowing stableJson to invoke it", () => {
		let calls = 0;
		const value = { get data() { calls += 1; return "read"; } };
		expect(sortedJson(value)).toBe('{"data":"read"}');
		expect(calls).toBe(1);
		expect(() => stableJson(value)).toThrow(TypeError);
		expect(calls).toBe(1);
	});

	it("records different key ordering for valid null-prototype JSON records", () => {
		const value = Object.assign(Object.create(null), { z: 1, a: 2 });
		expect(sortedJson(value)).toBe('{"a":2,"z":1}');
		expect(stableJson(value)).toBe('{"z":1,"a":2}');
		expect(Object.getPrototypeOf(value)).toBeNull();
	});

	it("records equal JSON omissions for undefined, function and Symbol property values", () => {
		const value = { kept: 1, undefinedValue: undefined, functionValue: () => "ignored", symbolValue: Symbol("ignored") };
		expect(sortedJson(value)).toBe('{"kept":1}');
		expect(stableJson(value)).toBe('{"kept":1}');
	});

	it("records equal JSON nulls for undefined, function and Symbol array entries", () => {
		const value = [undefined, () => "ignored", Symbol("ignored")];
		expect(sortedJson(value)).toBe("[null,null,null]");
		expect(stableJson(value)).toBe("[null,null,null]");
	});

	it.each([NaN, Infinity, -Infinity])("records equal JSON nulls for non-finite parity input %s", (value) => {
		expect(sortedJson(value)).toBe("null");
		expect(stableJson(value)).toBe("null");
		expect(sortedJson({ value })).toBe('{"value":null}');
		expect(stableJson({ value })).toBe('{"value":null}');
	});

	it("records equal null placeholders in sparse parity arrays", () => {
		const value = new Array<unknown>(3);
		value[1] = "middle";
		expect(sortedJson(value)).toBe('[null,"middle",null]');
		expect(stableJson(value)).toBe('[null,"middle",null]');
	});
});
