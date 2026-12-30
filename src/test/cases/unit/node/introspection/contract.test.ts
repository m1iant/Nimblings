import { describe, expect, it } from "vitest";
import {
	normalizeIntrospectionRequest,
	introspectionInputSchema,
	introspectionViewParameters,
	INTROSPECTION_DOMAINS,
} from "../../../../../introspection/contract";
import { readContent, asObject, IntrospectionReadError } from "../../../../../introspection/contentRead";
import { renderContentText } from "../../../../../introspection/contentText";
import { introspectionGraphView } from "../../../../../introspection/graphView";
import { createGraphFixtureBuilder } from "../../../../support";
import type { JsonValue } from "../../../../../core";
import { buildIntrospectionResult } from "../../../../../introspection/result";
import { renderBoundedToolResultFollowup, toolResultProviderBytes } from "../../../../../modelContext/toolResultProjection";

describe("behavioral introspection contracts and content", () => {
	it("points invalid arguments to the parameter list the model can actually read", () => {
		expect(() => normalizeIntrospectionRequest("graph", { view: "nodes", graph_id: "g", node_ids: "worker" }))
			.toThrow("node_ids expected array");
		expect(() => normalizeIntrospectionRequest("graph", { view: "nodes", graph_id: "g", node_ids: "worker" }))
			.toThrow("parameter list in the graph tool description");
		expect(introspectionViewParameters("query")).toContain("messages(conversation_id|turn_id|message_id*,");
		expect(() => normalizeIntrospectionRequest("query", { view: "messages" }))
			.toThrow(/messages requires conversation_id, turn_id, or message_id.*conversations or turns/);
	});

	it("separates four tools, rejects paging, cross-domain views and body reads without IDs", () => {
		for (const domain of INTROSPECTION_DOMAINS) {
			expect(introspectionInputSchema(domain)).toMatchObject({ type: "object" });
			const schema = JSON.stringify(introspectionInputSchema(domain));
			for (const key of [
				'"cursor"',
				'"page"',
				'"include_content"',
				'"node_offset"',
			])
				expect(schema).not.toContain(key);
		}
		expect(() =>
			normalizeIntrospectionRequest("query", { view: "typescript" }),
		).toThrow();
		expect(() =>
			normalizeIntrospectionRequest("flow", { view: "tools", flow_run_id: "f" }),
		).toThrow();
		expect(() =>
			normalizeIntrospectionRequest("query", { view: "tools", field: "result" }),
		).toThrow("exact object ID");
		expect(() =>
			normalizeIntrospectionRequest("query", { view: "tools", cursor: "old" }),
		).toThrow();
		expect(() =>
			normalizeIntrospectionRequest("query", {
				view: "operations",
				filter: { operation_kind: "unknown" },
			}),
		).toThrow();
		// A read range applies to every selected node field; it needs fields to apply to.
		expect(
			normalizeIntrospectionRequest("graph", {
				view: "nodes",
				graph_id: "g",
				node_ids: ["a", "b"],
				fields: ["code"],
				read: { start_line: 2 },
			}),
		).toMatchObject({ node_ids: ["a", "b"], fields: ["code"], read: { start_line: 2 } });
		expect(() =>
			normalizeIntrospectionRequest("graph", { view: "nodes", graph_id: "g", node_ids: ["a"], read: { start_line: 2 } }),
		).toThrow("add fields");
		const filter = {invocation_surface:"tool_node",flow_run:{type:"flow_run",scope:"current"}};
		expect(() => normalizeIntrospectionRequest("query",{view:"tools",filter})).toThrow();
		expect(normalizeIntrospectionRequest("query",{view:"tools",filter},"f")).toMatchObject({filter:{invocation_surface:"tool_node",flow_run_id:"f"}});
		expect(() => normalizeIntrospectionRequest("query",{view:"tools",filter:{...filter,flow_run_id:"other"}},"f")).toThrow();
	});
	it("resolves current only from authenticated Flow provenance", () => {
		expect(() =>
			normalizeIntrospectionRequest("flow", { view: "summary", current: true }),
		).toThrow();
		expect(
			normalizeIntrospectionRequest("flow", { view: "summary", current: true }, "f"),
		).toEqual({ view: "summary", flow_run_id: "f" });
		expect(() =>
			normalizeIntrospectionRequest(
				"flow",
				{ view: "summary", current: true, flow_run_id: "other" },
				"f",
			),
		).toThrow("exactly one");
	});
	it("reads the end of large Unicode content directly and preserves JSON values", () => {
		const lines = Array.from(
			{ length: 500 },
			(_, n) => `キ${n + 1}コ 🌱 ${"スセ".repeat(30)}`,
		);
		expect(readContent(lines.join("\n"))).toMatchObject({
			complete: true,
			value: lines.join("\n"),
		});
		expect(
			readContent(lines.join("\n"), { start_line: 500, max_lines: 1 }),
		).toMatchObject({
			total_lines: 500,
			lines: [{ line: 500, text: lines[499] }],
			selection_complete: true,
		});
		expect(
			readContent(
				{ huge: "x".repeat(30000), "a/b": { "~c": [false, 0, null, "tail"] } },
				{ json_pointer: "/a~1b/~0c/3" },
			),
		).toMatchObject({ available: true, complete: true, value: "tail" });
		expect(() => readContent({ x: 1 }, { json_pointer: "/missing" })).toThrow(
			"does not exist",
		);
		expect(readContent("x".repeat(20000), { start_line: 1 })).toMatchObject({selection_complete:true,lines:[{line:1,text:"x".repeat(20000)}]});
		expect(
			readContent("🌱".repeat(20000) + "サシ", {
				start_char: 20000,
				max_chars: 2,
			}),
		).toMatchObject({ text: "サシ", total_chars: 20002 });
	});
	it("searches literal text with line numbers and reports match/selection limits", () => {
		expect(
			readContent("first\nneedle.*\nlast", {
				match: "needle.*",
				context_lines: 0,
			}),
		).toMatchObject({
			lines: [{ line: 2, text: "needle.*" }],
			selection_complete: true,
		});
		expect(
			readContent("a\na\na", { match: "a", context_lines: 0, max_lines: 1 }),
		).toMatchObject({ selection_complete: true, lines: [{line:1,text:"a"},{line:2,text:"a"},{line:3,text:"a"}] });
		expect(
			readContent({ huge: "x".repeat(30000) }, { depth: 1 }),
		).toMatchObject({ structure: { entries: { huge: { chars: 30000 } } } });
	});
	it("Graph structure omits bodies; direct node and variable reads select the real definitions", () => {
		const draft = createGraphFixtureBuilder()
			.start("s")
			.aiNode("ai", {
				initial_prompt: "secret".repeat(4000),
				context_mode: "fresh",
			})
			.end("e")
			.edge("one", "s", "ai")
			.edge("two", "ai", "e")
			.build();
		draft.contract.variables = [
			{
				name: "data",
				type: "json",
				description: "description".repeat(4000),
				initial: { final: "initial" },
			},
		];
		draft.edges.push({ edge_id: "dep", kind: "execution", from: { graph_node_id: "s" }, to: { graph_node_id: "ai" }, input_name: "work" });
		const structure = introspectionGraphView(
			{ graph_id: "g" },
			draft as unknown as JsonValue,
			{ view: "structure", node_ids: ["ai"] },
		);
		expect(structure).toMatchObject({
			nodes: { items: [{ id: "ai" }] },
			edges: {
				total: 3,
				items: expect.arrayContaining([
					{ id: "dep", kind: "execution", from_label: "Start", to_label: "ai", from: { graph_node_id: "s" }, to: { graph_node_id: "ai" }, input_name: "work" },
				]),
			},
		});
		expect(JSON.stringify(structure)).not.toContain("secret".repeat(100));
		expect(
			introspectionGraphView({}, draft as unknown as JsonValue, {
				view: "variables",
				names: ["data"],
				field: "initial_value",
				read: { json_pointer: "/final" },
			}),
		).toMatchObject({ items: [{ initial_value: { value: "initial" } }] });
		expect(() =>
			buildIntrospectionResult(
				"graph",
				"variables",
				introspectionGraphView({}, draft as unknown as JsonValue, {
					view: "variables",
					names: ["data"],
					field: "initial_value",
					read: { json_pointer: "/final" },
				}),
				1,
			),
		).not.toThrow();
	});
	it("keeps stored behavioral bodies intact while marking model-budget omissions", () => {
		const stored = buildIntrospectionResult(
			"query",
			"tools",
			{
				invocation_id: "tool",
				content: {
					available: true,
					complete: true,
					value: { items: ["x".repeat(18000)] },
				},
			},
			100,
		);
		const original = JSON.stringify(stored);
		const projected = renderBoundedToolResultFollowup(
			{
				toolId: "tool:introspection.query",
				toolInvocationId: "read",
				toolCallId: "call",
				...stored,
			},
			{ maxBytes: 8192 },
		);
		expect(projected.followup.structured).toMatchObject({
			snapshot_event_seq: 100,
			model_projection: { omitted: true },
		});
		expect(toolResultProviderBytes(projected.followup, projected.segment)).toBeLessThan(8192);
		expect(JSON.stringify(stored)).toBe(original);
	});
});

describe("introspection reads tell the model what to do next (2026-10-19)", () => {
	const draft = () => {
		const built = createGraphFixtureBuilder()
			.start("s")
			.aiNode("store_domain_review", { initial_prompt: "line one\nline two\nline three", context_mode: "fresh" })
			.aiNode("store_final_review", { initial_prompt: "final one\nfinal two", context_mode: "fresh" })
			.end("e")
			.edge("one", "s", "store_domain_review")
			.edge("two", "store_domain_review", "store_final_review")
			.edge("three", "store_final_review", "e")
			.build();
		built.contract.variables = [{ name: "domain_order", type: "json", initial: ["F01", "F02"] }];
		return built as unknown as JsonValue;
	};
	it("names unknown node ids, the closest existing ids and the ids that do exist", () => {
		expect(() => introspectionGraphView({ graph_id: "g" }, draft(), { view: "nodes", node_ids: ["store_review", "store_final_review", "reviewer"], fields: ["prompt"] }))
			.toThrow("Unknown node_ids in this Graph revision: store_review, reviewer. Closest existing: store_review → store_final_review or store_domain_review; reviewer → store_final_review or store_domain_review. The other requested ids exist: store_final_review. Copy ids from the structure view instead of typing them from memory.");
	});
	it("names unknown variables and lists the declared ones", () => {
		expect(() => introspectionGraphView({ graph_id: "g" }, draft(), { view: "variables", names: ["domain_order", "work_queue"] }))
			.toThrow(/Unknown variable names in this Graph revision: work_queue\. Declared variables: domain_order\./);
	});
	it("says where a JSON pointer stopped and which keys exist there", () => {
		expect(() => readContent({ contract: { variables: [] }, nodes: [] }, { json_pointer: "/draft_graph/contract" }))
			.toThrow(/JSON pointer does not exist: \/draft_graph\/contract\. The root is an object with 2 keys: contract, nodes\. Use one of them, or read\.depth 1 at the root/);
		expect(() => readContent({ nodes: [{ id: "a" }] }, { json_pointer: "/nodes/3" }))
			.toThrow(/The value at \/nodes is an array of 1 items; use an index such as \/nodes\/0\./);
	});
	it("shows short scalars as themselves in a depth view and describes only long strings and deeper containers", () => {
		const value = { a: "F01", n: 3, flag: false, nothing: null, long: "x".repeat(100), list: ["F01", "F02"], nested: { deep: { x: 1 } } };
		const read = asObject(readContent(value, { depth: 2 }));
		expect(read.structure).toEqual({ type: "object", entries: {
			a: "F01", n: 3, flag: false, nothing: null,
			long: { type: "string", chars: 100, lines: 1, preview: "x".repeat(80) },
			list: { type: "array", entries: { "0": "F01", "1": "F02" } },
			nested: { type: "object", entries: { deep: { type: "object", entries: 1, chars: 7 } } },
		} });
		expect(JSON.stringify(read)).not.toContain("omitted_entries");
		expect(read.content).toEqual({ type: "object", chars: JSON.stringify(value).length, entries: 7 });
	});
	it("returns a whole value as indented JSON (strings as themselves) and labels the format", () => {
		expect(readContent({ a: 1 })).toMatchObject({ format: "json", value: { a: 1 } });
		expect(readContent("plain")).not.toHaveProperty("format");
		const result = buildIntrospectionResult("graph", "program", { program: readContent({ a: [1, 2] }) }, 1);
		expect(result.modelText).toContain('  {\n    "a": [\n      1,\n      2\n    ]\n  }');
	});
	it("refuses a body read that does not fit max_output_tokens and says how to split it, while list views still page", () => {
		const big = { contract: { variables: Array.from({ length: 200 }, (_, i) => ({ name: `v${i}`, initial: "x".repeat(60) })) } };
		let error: unknown;
		try {
			buildIntrospectionResult("graph", "program", { program: readContent(big) }, 1, { view: "program", max_output_tokens: 256 } as never);
		} catch (caught) { error = caught; }
		expect(error).toBeInstanceOf(IntrospectionReadError);
		expect((error as IntrospectionReadError).code).toBe("introspection_output_too_large");
		expect((error as Error).message).toMatch(/This read renders about \d+ tokens; max_output_tokens is 256\. Read less at a time: use read\.json_pointer/);
		const structure = introspectionGraphView({ graph_id: "g" }, draft(), { view: "structure" });
		const paged = buildIntrospectionResult("graph", "structure", structure, 1, { view: "structure", max_output_tokens: 256 } as never);
		expect(paged.ok).toBe(true);
		expect(asObject(paged.structured).output).toMatchObject({ omitted: true, selection_complete: false });
	});

	it("keeps structure rows to one or two lines and YAML no longer than indented JSON", () => {
		const graph = draft();
		const text = buildIntrospectionResult("graph", "structure", introspectionGraphView({ graph_id: "g" }, graph, { view: "structure" }), 1).modelText ?? "";
		const lines = text.split("\n");
		const indentOf = (line: string) => line.length - line.trimStart().length;
		const rowStarts = lines.map((line, index) => (/^\s*\d+\. /.test(line) ? index : -1)).filter((index) => index >= 0);
		expect(rowStarts.length).toBeGreaterThanOrEqual(6);
		for (const start of rowStarts) {
			// A row owns the lines indented deeper than its own number until the next row or section.
			let end = start + 1;
			while (end < lines.length && indentOf(lines[end]!) > indentOf(lines[start]!) && !/^\s*\d+\. /.test(lines[end]!)) end += 1;
			expect(end - start, lines.slice(start, end).join("\n")).toBeLessThanOrEqual(2);
		}
		for (const part of [asObject(graph).contract, asObject(graph).nodes, asObject(graph).edges]) {
			const yaml = renderContentText(part as JsonValue, "").text.length;
			const json = JSON.stringify(part, null, 2).length;
			expect(yaml / json).toBeLessThanOrEqual(1.0);
		}
	});
	it("applies one read range to every selected node field", () => {
		const nodes = asObject(introspectionGraphView({ graph_id: "g" }, draft(), { view: "nodes", node_ids: ["store_domain_review", "store_final_review"], fields: ["prompt"], read: { start_line: 1, max_lines: 1 } })).nodes as JsonValue[];
		expect(nodes).toHaveLength(2);
		for (const node of nodes) expect(asObject(asObject(asObject(node).fields).prompt)).toMatchObject({ lines: [{ line: 1 }], complete: false });
	});
});
