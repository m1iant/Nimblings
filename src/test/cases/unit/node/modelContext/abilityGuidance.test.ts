import { describe, expect, it } from "vitest";

import type { JsonValue } from "../../../../../core";
import { type ModelToolSpec, resolveNodeAbilityPolicy, type NodeAbilityPolicyResolver } from "../../../../../abilityPolicy";
import {
	buildOutputContractLayer,
	buildPolicyFilteredAbilityLayer,
} from "../../../../../modelContext";
import { anthropicToolPayloads } from "../../../../../model/providers/anthropic/messagesRequestBody";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { openAiToolPayloads } from "../../../../../model/providers/openai/responsesRequestBody";
import {
	anthropicInputPayloads,
	openAiInputPayloads,
} from "../../../../../model/providers/http/inputItemPayloads";

describe("ability guidance in provider requests", () => {
	it.each([
		{ provider: "openai", toolPayloads: openAiToolPayloads },
		{ provider: "anthropic", toolPayloads: anthropicToolPayloads },
	])(
		"keeps complete native manuals once without a duplicate $provider catalog",
		({ provider, toolPayloads }) => {
			const description = "Read exact UTF-8 text.";
			const manual = `Preserve all supplied whitespace.\n\n${"Read a bounded range before editing. ".repeat(8)}\nNever discard the final marker: MANUAL_END.`;
			const input = {
				effectivePolicy: policy(),
				nodeKind: "AINode" as const,
				model: { provider_id: provider, model_id: "fixture" },
				toolCatalog: {
					specs: [
						{
							...fileTool("tool:file.read"),
							display_name: "Read File",
							description,
							manual: "Read File: Read exact UTF-8 text.",
						},
						{
							...fileTool("tool:file.write"),
							description: "Replace UTF-8 text.",
							manual,
						},
					],
				},
			};
			const original = JSON.stringify(input);
			const layer = buildPolicyFilteredAbilityLayer(input);
			const mappings = createProviderToolMappings(layer.tools);
			const payloads = toolPayloads(mappings) ?? [];
			const wire = JSON.stringify(payloads);
			expect(layer.item.text).toBe("");
			expect(layer.item.provenance).toMatchObject({
				policy_id: layer.visible.policyId,
			});
			expect(openAiInputPayloads([layer.item])).toEqual([]);
			expect(anthropicInputPayloads([layer.item])).toEqual({
				systemItems: [],
				messages: [],
			});
			expect(wire.match(/Read exact UTF-8 text\./gu)).toHaveLength(1);
			expect(wire.match(/MANUAL_END/gu)).toHaveLength(1);
			const writeName = mappings.entries.find(
				(entry) => entry.tool.id === "tool:file.write",
			)?.providerName;
			const write = payloads.find(
				(value) => isRecord(value) && value.name === writeName,
			);
			expect(write).toMatchObject({
				description: expect.stringContaining(manual),
			});
			expect(JSON.stringify(input)).toBe(original);
			expect(buildPolicyFilteredAbilityLayer(input)).toEqual(layer);
		},
	);

	it.each([
		{
			label: "exact description prefix",
			manual: "Replace UTF-8 text.\nKeep the expected hash.",
			occurrences: 1,
		},
		{
			label: "exact titled prefix",
			manual: "Write File: Replace UTF-8 text.\nKeep the expected hash.",
			occurrences: 1,
		},
		{
			label: "similar prefix without a whitespace boundary",
			manual: "Replace UTF-8 text.suffix is a literal marker. Keep it intact.",
			occurrences: 2,
		},
		{
			label: "interior description text",
			manual:
				"Keep this quotation intact: Replace UTF-8 text. It is reference data.",
			occurrences: 2,
		},
	])("preserves manual meaning for $label", ({ manual, occurrences }) => {
		const description = "Replace UTF-8 text.";
		const layer = buildPolicyFilteredAbilityLayer({
			effectivePolicy: policy(),
			nodeKind: "AINode",
			toolCatalog: {
				specs: [
					{
						...fileTool("tool:file.write"),
						display_name: "Write File",
						description,
						manual,
					},
				],
			},
		});
		const mappings = createProviderToolMappings(layer.tools);
		const name = mappings.entries.find(
			(entry) => entry.tool.id === "tool:file.write",
		)?.providerName;
		const tool = (openAiToolPayloads(mappings) ?? []).find(
			(value) => isRecord(value) && value.name === name,
		);
		expect(tool).toMatchObject({
			description: expect.stringContaining(manual),
		});
		const actual =
			tool !== undefined && isRecord(tool) ? tool.description : undefined;
		expect(typeof actual).toBe("string");
		if (typeof actual !== "string")
			throw new Error("Missing native tool description");
		expect(actual.split(description).length - 1).toBe(occurrences);
		const prefix = "Registered tool ID: tool:file.write\n";
		expect(actual.startsWith(prefix)).toBe(true);
		const guidance = actual.slice(prefix.length);
		if (occurrences === 1) expect(guidance).toBe(manual);
		else expect(guidance.startsWith(description)).toBe(true);
	});

	it("retains full hosted guidance because its native definition has no description slot", () => {
		const manual = `Cite the returned sources.\n${"Compare dated primary sources. ".repeat(10)}\nReport unresolved disagreement: HOSTED_END.`;
		const layer = buildPolicyFilteredAbilityLayer({
			effectivePolicy: policy(),
			nodeKind: "AINode",
			model: { provider_id: "openai", model_id: "gpt-6-astra" },
			toolCatalog: {
				specs: [{ ...hostedTool(), manual }, fileTool("tool:file.read")],
			},
		});
		const payloads = openAiToolPayloads(
			createProviderToolMappings(layer.tools),
		);
		const context = JSON.stringify(openAiInputPayloads([layer.item]));
		expect(payloads).toContainEqual({
			type: "web_search",
			external_web_access: true,
		});
		expect(layer.item.text).toContain(manual);
		expect(
			context.match(/Use primary sources for current facts\./gu),
		).toHaveLength(1);
		expect(context.match(/HOSTED_END/gu)).toHaveLength(1);
		expect(layer.item.text).not.toContain("tool:file.read");
		expect(layer.item.text).not.toContain(layer.visible.policyId);
	});

	it.each(["different provider", "unrepresentable domain policy"])(
		"removes unavailable hosted definitions and guidance for %s",
		(boundary) => {
			const restricted = policy(
				boundary === "unrepresentable domain policy"
					? {
							id: "domain_deny",
							profile: "custom",
							web: { domains: { deny: ["blocked.example"] } },
						}
					: undefined,
			);
			const layer = buildPolicyFilteredAbilityLayer({
				effectivePolicy: restricted,
				nodeKind: "AINode",
				model: {
					provider_id:
						boundary === "different provider" ? "anthropic" : "openai",
					model_id: "fixture",
				},
				toolCatalog: { specs: [hostedTool()] },
			});
			expect(layer.tools.map((tool) => tool.id)).not.toContain(
				"tool:web.search",
			);
			expect(layer.item.text).toBe("");
			expect(layer.visible.filtered).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						abilityId: "tool:web.search",
						reasonCode: "provider_hosted_tool_unavailable",
					}),
				]),
			);
			expect(
				JSON.stringify(
					openAiToolPayloads(createProviderToolMappings(layer.tools)),
				),
			).not.toContain("Use primary sources for current facts.");
		},
	);

	it("keeps Skill discovery and completion guidance while hiding denied tools and policy diagnostics", () => {
		const restricted = policy({
			id: "policy_not_model_guidance",
			profile: "custom",
			tools: {
				toolIds: {
					deny: [
						"tool:file.write",
						"tool:ai_node.fail",
						"tool:user.input_request",
					],
				},
			},
			mcp: { tools: { deny: ["mcp:private.search"] } },
			skills: { skillNames: { deny: ["private_skill"] } },
		});
		const abilityLayer = buildPolicyFilteredAbilityLayer({
			effectivePolicy: restricted,
			nodeKind: "AINode",
			model: { provider_id: "openai", model_id: "gpt-6-astra" },
			toolCatalog: {
				specs: [
					fileTool("tool:file.read"),
					{ ...fileTool("tool:file.write"), manual: "PRIVATE_TOOL_MANUAL" },
				],
			},
			mcpCatalog: {
				tools: [
					{
						server_id: "private",
						tool_name: "search",
						description: "PRIVATE_MCP_GUIDANCE",
					},
				],
			},
			skillCandidates: [
				{
					name: "writer",
					summary: "Produce concise documentation.",
					match_reason: "explicitly requested",
				},
				{ name: "private_skill", summary: "PRIVATE_SKILL_GUIDANCE" },
			],
		});
		const outputLayer = buildOutputContractLayer({
			resultContractText: "Return the verified result.",
			availableToolIds: abilityLayer.visible.toolIds,
		});
		const built = { abilityLayer, outputLayer };
		expect(built.abilityLayer.tools.map((tool) => tool.id)).toEqual([
			"tool:ai_node.complete",
			"tool:file.read",
			"tool:skill.load",
		]);
		expect(built.abilityLayer.item.text).toContain(
			"writer: Produce concise documentation. (explicitly requested)",
		);
		expect(
			built.abilityLayer.tools.find((tool) => tool.id === "tool:skill.load")
				?.input_schema,
		).toMatchObject({ properties: { name: { enum: ["writer"] } } });
		expect(built.outputLayer.contract.completion_tools).toEqual([
			"tool:ai_node.complete",
		]);
		expect(built.outputLayer.item.text).toContain("tool:ai_node.complete");
		expect(built.outputLayer.item.text).toContain(
			"Return the verified result.",
		);
		const actual = JSON.stringify({
			input: openAiInputPayloads([built.abilityLayer.item, built.outputLayer.item]),
			tools: openAiToolPayloads(
				createProviderToolMappings(built.abilityLayer.tools),
			),
		});
		for (const hidden of [
			"PRIVATE_TOOL_MANUAL",
			"PRIVATE_MCP_GUIDANCE",
			"PRIVATE_SKILL_GUIDANCE",
			"tool:ai_node.fail",
			"tool:user.input_request",
			"policy_not_model_guidance",
			"Effective Ability Policy:",
			"Filtered ability count:",
			"Visible tools:",
		])
			expect(actual).not.toContain(hidden);
		expect(built.abilityLayer.visible.filtered.length).toBeGreaterThan(0);
		expect(built.abilityLayer.item.provenance).toMatchObject({
			policy_id: built.abilityLayer.visible.policyId,
		});
	});
});

function policy(
	nodeGuardPolicy?: Parameters<
		NodeAbilityPolicyResolver
	>[0]["nodeGuardPolicy"],
) {
	return resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		nodeGuardPolicy,
		now: () => "2026-09-10T00:00:00.000Z",
	}).effectivePolicy;
}

function fileTool(id: string): ModelToolSpec {
	return {
		id,
		kind: "file",
		description: `${id} guidance`,
		input_schema: {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
		},
	};
}

function hostedTool(): ModelToolSpec {
	return {
		id: "tool:web.search",
		kind: "web",
		description: "Use primary sources for current facts.",
		input_schema: { type: "object" },
		provider_execution: {
			kind: "provider_hosted",
			provider_id: "openai",
			tool_type: "web_search",
			external_web_access: true,
		},
	};
}

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
