import { describe, expect, it } from "vitest";
import type { JsonObject } from "../../../../../core";
import {
	compileGraph,
	type DraftGraph,
	AuthoredGraphRevisionSchema,
	GraphNodeSchema,
	parseGraphPayloadStrict,
} from "../../../../../graph";
import { createGraphFixtureBuilder } from "../../../../support";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};
const invalidCases: Array<{ label: string; fields: JsonObject; path: string }> =
	[
		{ label: "missing config", fields: {}, path: "$.nodes[1].config" },
		{
			label: "null config",
			fields: { config: null },
			path: "$.nodes[1].config",
		},
		{
			label: "missing tool name",
			fields: { config: {} },
			path: "$.nodes[1].config.tool_name",
		},
		{
			label: "null tool name",
			fields: { config: { tool_name: null } },
			path: "$.nodes[1].config.tool_name",
		},
		{
			label: "numeric tool name",
			fields: { config: { tool_name: 1 } },
			path: "$.nodes[1].config.tool_name",
		},
		...[
			["empty tool name", ""],
			["space-only tool name", "   "],
			["tabs and line breaks", "\t\n"],
			["leading space", " tool:file.read"],
			["trailing space", "tool:file.read "],
			["trailing newline", "tool:file.read\n"],
			["trailing CRLF", "tool:file.read\r\n"],
			["Unicode leading whitespace", "\u00a0mcp:server.lookup"],
			["Unicode trailing whitespace", "mcp:server.lookup\u2028"],
		].map(([label, toolName]) => ({
			label: label as string,
			fields: { config: { tool_name: toolName as string } },
			path: "$.nodes[1].config.tool_name",
		})),
	];

describe("explicit ToolNode authoring contract", () => {
	it.each(invalidCases)(
		"rejects $label before execution",
		async ({ fields, path }) => {
			const node = {
				graph_node_id: "tool",
				kind: "ToolNode",

				...fields,
			};
			const draft = toolGraph("tool:file.read");
			const invalidDraft = {
				...draft,
				nodes: draft.nodes.map((existing) =>
					existing.graph_node_id === "tool" ? node : existing,
				),
			};
			expect(GraphNodeSchema.safeParse(node).success).toBe(false);
			expect(parseGraphPayloadStrict(invalidDraft).ok).toBe(false);
			const result = await compileGraph({
				// Deliberately malformed authoring input must fail runtime admission too.
				draft: invalidDraft as unknown as DraftGraph,
				actor,
				projectRoot: process.cwd(),
			});
			expect(result.ok).toBe(false);
			expect(result.diagnostics).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ severity: "error", path }),
				]),
			);
		},
	);

	it.each([
		"tool:file.read",
		"mcp:my_server.lookup",
		"vendor:NewTool.v2/lookup",
		"x",
	])(
		"retains exact dynamic identifier %s and authored arguments without a registry enumeration",
		async (toolName) => {
			const draft = toolGraph(toolName);
			const result = await compileGraph({
				draft,
				actor,
				projectRoot: process.cwd(),
			});
			expect(result.ok).toBe(true);
			if (!result.ok) throw new Error("Expected a valid ToolNode graph.");
			const node = result.compiled.nodes.find(
				(candidate) => candidate.graph_node_id === "tool",
			);
			expect(node?.config).toEqual({
				tool_name: toolName,
				input: { path: "./notes.md", selected: [1, true, null] },
				input_template: "{{inputs}}",
			});
			expect(GraphNodeSchema.parse(node)).toEqual(node);
		},
	);

	it("requires authored config and tool_name without filling defaults", () => {
		const node = { graph_node_id: "tool", kind: "ToolNode" };
		expect(GraphNodeSchema.safeParse(node)).toMatchObject({
			success: false,
			error: { issues: [{ code: "invalid_type", path: ["config"] }] },
		});
		expect(GraphNodeSchema.safeParse({ ...node, config: {} })).toMatchObject({
			success: false,
			error: { issues: [{ code: "invalid_type", path: ["config", "tool_name"] }] },
		});
		const authored = { ...node, config: { tool_name: "tool:file.read" } };
		expect(GraphNodeSchema.parse(authored)).toEqual(authored);
	});

	it(
		"preserves exact ToolNode constraints in authored revisions",
		() => {
			const draft = toolGraph("mcp:dynamic.tool_V2");
			const revision = {
				name: "ToolNode contract",
				execution_profile: { rerun: "safe", recovery: "restart", reason: "Test fixture." },
				draft_graph: draft,
			};
			expect(AuthoredGraphRevisionSchema.parse(revision)).toEqual(revision);
			for (const { label, fields } of invalidCases) {
				const invalid = {
					...revision,
					draft_graph: {
						...draft,
						nodes: draft.nodes.map((node) => node.kind === "ToolNode"
							? { graph_node_id: node.graph_node_id, kind: "ToolNode", ...fields }
							: node),
					},
				};
				expect(AuthoredGraphRevisionSchema.safeParse(invalid).success, label).toBe(false);
			}
		},
	);
});

function toolGraph(toolName: string) {
	return createGraphFixtureBuilder()
		.start("start")
		.toolNode("tool", {
			tool_name: toolName,
			input: { path: "./notes.md", selected: [1, true, null] },
			input_template: "{{inputs}}",
		})
		.end("end")
		.edge("start_tool", "start", "tool")
		.edge("tool_end", "tool", "end")
		.build();
}
