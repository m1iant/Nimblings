import { describe, expect, it } from "vitest";
import { renderToolResultFollowups } from "../../../../../modelContext/builder";
import type { ToolResultFollowupSnapshot } from "../../../../../modelContext/types";
import { ToolResultProjectionBudgetError, toolResultProviderBytes } from "../../../../../modelContext/toolResultProjection";
import type { ModelInputItem } from "../../../../../modelContext";
import { type JsonValue, omittedToolArgumentPlaceholder } from "../../../../../core";
import { openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";

/** Bytes the provider adapter actually sends for this item: native output plus arguments, or the prompt segment. */
const providerBytes = (item: ModelInputItem | undefined) => { if (!item?.tool_result) throw new Error("Missing tool_result"); return toolResultProviderBytes(item.tool_result, item); };
import { graphProgramReadResult } from "../../../../../server/captain/captainGraphReads";
import { inspectGraphView } from "../../../../../graph/readView";

function render(result: Partial<ToolResultFollowupSnapshot>) {
	const item = renderToolResultFollowups([{ toolId: "tool:fixture", toolInvocationId: "actual_invocation", toolCallId: "actual_call", ok: true, ...result }])[0];
	if (!item) throw new Error("Missing projected item");
	return item;
}
describe("shared live and restored ToolResult model projection", () => {
	it("preserves whole root structure rows and never skips a node or edge in a small context", () => {
		const program = {
			nodes: Array.from({ length: 80 }, (_, i) => ({ graph_node_id: `node_${i}`, kind: "AINode", label: `Check ${i}`, description: "Task description".repeat(40), config: { initial_prompt: "うえ".repeat(1000) } })),
			edges: Array.from({ length: 79 }, (_, i) => ({ edge_id: `edge_${i}`, kind: "Control", from: { node_id: `node_${i}` }, to: { node_id: `node_${i + 1}` } })),
		};
		let nodeOffset = 0, edgeOffset = 0, pages = 0;
		const nodes: string[] = [], edges: string[] = [];
		do {
			const options = { view: "structure" as const, node_offset: nodeOffset, edge_offset: edgeOffset };
			const structured = inspectGraphView({ identity: { graph_id: "g", graph_preview_id: "p" }, program, options });
			const projected = renderToolResultFollowups([{ toolId: "tool:graph.inspect", ok: true,
				structured, modelText: JSON.stringify(structured), toolArguments: { graph_id: "g", graph_preview_id: "p", ...options } }], 8192)[0]!;
			const visible = JSON.parse(projected.tool_result!.modelText!);
			nodes.push(...visible.nodes.map((node: { id: string }) => node.id));
			edges.push(...visible.edges.map((edge: { id: string }) => edge.id));
			expect(visible.nodes.length + visible.edges.length).toBeGreaterThan(0);
			expect(providerBytes(projected)).toBeLessThanOrEqual(8192);
			if (!visible.next_read) break;
			const next = visible.next_read;
			expect(next.graph_preview_id).toBe("p");
			nodeOffset = next.node_offset; edgeOffset = next.edge_offset;
			expect(++pages).toBeLessThan(100);
		} while (true);
		expect(nodes).toEqual(program.nodes.map(node => node.graph_node_id));
		expect(edges).toEqual(program.edges.map(edge => edge.edge_id));
	});
	it("keeps Graph list continuation aligned with complete visible rows", () => {
		const rows = Array.from({ length: 40 }, (_, i) => ({ graph_id: `g${i}`, name: "Graph".repeat(25), node_count: 8, edge_count: 7 }));
		const structured = { view: "list", total_count: 45, graph_summaries: rows, truncated: true };
		const projected = renderToolResultFollowups([{ toolId: "tool:graph.inspect", ok: true, structured,
			modelText: JSON.stringify(structured), toolArguments: { view: "list", list_offset: 5 } }], 8192)[0]!;
		const text = projected.tool_result!.modelText!;
		const visible = JSON.parse(text.slice(text.indexOf("\n") + 1));
		expect(visible.graph_summaries.length).toBeGreaterThan(0);
		expect(visible.graph_summaries.length).toBeLessThan(rows.length);
		expect(visible.graph_summaries).toEqual(rows.slice(0, visible.graph_summaries.length));
		expect(visible.next_read).toEqual({ view: "list", list_offset: 5 + visible.graph_summaries.length });
	});
	it("returns node configuration verbatim even when it has its own next_read field", () => {
		const config = { input: { next_read: { document: "user-data", offset: 4 } } };
		const result = inspectGraphView({ identity: { graph_id: "g", graph_version_id: "v" }, program: {
			nodes: [{ graph_node_id: "node", kind: "ToolNode", config }], edges: [],
		}, options: { view: "nodes", node_ids: ["node"], fields: ["config"] } });
		expect(result).toMatchObject({ nodes: [{ content: { config } }] });
	});
	it("keeps root selected-node content valid and resumes after the actual visible Unicode text", () => {
		const prompt = "うえ😀\\\"".repeat(1800);
		const program = { nodes: [{ graph_node_id: "node", kind: "AINode", config: { initial_prompt: prompt } }], edges: [] };
		let offset = 0, complete = "", pages = 0;
		do {
			const options = { view: "nodes" as const, node_ids: ["node"], fields: ["prompt" as const], content_offset: offset };
			const structured = inspectGraphView({ identity: { graph_id: "g", graph_preview_id: "p", name: "Graph" }, program, options });
			const visible = renderToolResultFollowups([{ toolId: "tool:graph.inspect",
				toolCallId: "call", ok: true, structured, modelText: JSON.stringify(structured),
				toolArguments: { graph_id: "g", graph_preview_id: "p", ...options },
			}], 8192)[0]!;
			const result = JSON.parse(visible.tool_result!.modelText!);
			const content = result.nodes[0].content.prompt;
			expect(content.text.length).toBeGreaterThan(0);
			expect(content.text).not.toContain("�");
			expect(content.offset_chars).toBe(offset);
			complete += content.text;
			offset = content.end_chars;
			if (content.next_read) expect(content.next_read.content_offset).toBe(offset);
			expect(providerBytes(visible)).toBeLessThanOrEqual(8192);
			expect(++pages).toBeLessThan(40);
		} while (offset < prompt.length);
		expect(complete).toBe(prompt);
	});
	it("exports only one selected Graph program without internal records or unsolicited hashes", () => {
		const program = { nodes: [{ graph_node_id: "one", prompt: "unique_program_sentinel" }] };
		const evidence = { graph_id: "graph_one", selected_kind: "preview", selected_preview: {
			graph_preview_id: "preview_one", preview_hash: "hash_one", draft_graph: program, graph_payload: program,
		}, selected_version: { graph_version_id: "version_one", graph: program } };
		const result = graphProgramReadResult(evidence);
		expect(result.modelText?.match(/unique_program_sentinel/g)).toHaveLength(1);
		expect(result.structured).toMatchObject({ selected_preview: { draft_graph: program } });
		expect(JSON.stringify(result)).not.toContain("graph_payload");
		expect(JSON.stringify(result)).not.toContain("hash_one");
		expect(result.structured).toMatchObject({ program_read: { next_read: { graph_id: "graph_one", graph_preview_id: "preview_one", program_offset: 0 } } });
	});

	it("advances a Graph continuation only past program teammates actually visible after adaptive projection", () => {
		const result = graphProgramReadResult({ graph_id: "graph_one", selected_kind: "preview",
			selected_preview: { graph_preview_id: "preview_one", preview_hash: "a".repeat(64),
				draft_graph: { text: "あい😀\\\"".repeat(6000) } } }, 0);
		const before = JSON.stringify(result);
		const item = renderToolResultFollowups([{ ...result, toolId: "tool:graph.inspect", toolCallId: "page_call",
			toolArguments: { graph_id: "graph_one", graph_preview_id: "preview_one", program_offset: 0 } }], 8192)[0]!;
		const visible = item.tool_result!;
		const body = visible.modelText!.slice(visible.modelText!.indexOf("\n") + 1);
		expect(body.length).toBeGreaterThan(0);
		expect(body.length).toBeLessThan(result.modelText!.length);
		expect(result.modelText!.startsWith(body)).toBe(true);
		expect(body).not.toContain("�");
		expect(visible.structured).toMatchObject({ graph_id: "graph_one", graph_preview_id: "preview_one",
			program_page: { offset_chars: 0, end_chars: body.length, next_read: { graph_id: "graph_one", graph_preview_id: "preview_one", program_offset: body.length } } });
		expect(visible.modelText).toContain(`"program_offset":${body.length}`);
		expect(providerBytes(item)).toBeLessThanOrEqual(8192);
		expect(JSON.stringify(result)).toBe(before);
	});

	it("narrows a fresh result without replacing native arguments, and refuses an irreducible argument budget", () => {
		const source = { toolId: "tool:shell.exec", toolCallId: "actual_call", ok: false, summary: "Exit 2", modelText: "body ".repeat(30_000),
			structured: { exit_code: 2 }, toolArguments: { command: "read-only fixture", payload: "x".repeat(1200) },
			providerMetadata: { provider_call_id: "actual_call", provider_tool_name: "shell_exec" } };
		const narrowed = renderToolResultFollowups([source], 8192)[0];
		expect(narrowed?.tool_result?.toolArguments).toEqual(source.toolArguments);
		expect(narrowed?.tool_result?.modelText).toContain('"ok":false');
		expect(narrowed?.tool_result?.modelText).toContain("Exit 2");
		expect(providerBytes(narrowed)).toBeLessThanOrEqual(8192);
		expect(() => renderToolResultFollowups([{ ...source, toolArguments: { command: "x".repeat(12_000) } }], 4096)).toThrow(ToolResultProjectionBudgetError);
		expect(source.modelText).toHaveLength(150_000);
	});

	it("preserves small normal prompt bytes", () => {
		const item = render({ modelText: "done", summary: "Small summary", structured: { count: 1 } });
		expect(item.text).toBe("Tool: tool:fixture\nTool call id: actual_call\nok: true\nSummary: Small summary\nStructured: {\"count\":1}\nModel text:\ndone");
		expect(item.tool_result?.modelText).toBe("done");
	});

	it.each(["modelText", "structured", "summary", "all"])("bounds a legacy giant %s and serialized prompt collectively, retaining true failure and identity", (field) => {
		const huge = '"\\\n😀'.repeat(500_000);
		const source = { toolId: "tool:fixture", toolInvocationId: "actual_invocation", toolCallId: "actual_call", ok: false,
			...(field === "modelText" || field === "all" ? { modelText: huge } : {}),
			...(field === "structured" || field === "all" ? { structured: { giant: huge } } : {}),
			...(field === "summary" || field === "all" ? { summary: huge } : {}),
			...(field === "all" ? { toolArguments: { huge }, providerMetadata: { provider_call_id: "provider_call", provider_tool_name: "fixture", huge } } : {}),
		};
		const item = render(source);
		// The repeated call's arguments have a limit of their own, outside the result's.
		expect(providerBytes(item)).toBeLessThanOrEqual(field === "all" ? 2 * 65536 : 65536);
		expect(item.tool_result).toMatchObject({ toolInvocationId: "actual_invocation", toolCallId: "actual_call", ok: false });
		expect(item.tool_result?.modelText).toContain('"ok":false');
		expect(item.tool_result?.modelText).toContain("stored result is unchanged");
		if (field === "all") {
			expect(item.tool_result?.providerMetadata).toEqual({ provider_call_id: "provider_call", provider_tool_name: "fixture" });
			expect(item.tool_result?.structured).toMatchObject({ tool_arguments_omitted: true });
			expect(item.tool_result?.toolArguments).toEqual({ huge: omittedToolArgumentPlaceholder(Buffer.byteLength(huge, "utf8")) });
			expect(source.toolArguments?.huge).toBe(huge);
		}
	});

	it("preserves Graph result authority when only the submitted program is large", () => {
		const structured = { graph_id: "graph_one", graph_preview_id: "preview_one", preview_hash: "a".repeat(64), revision_ordinal: 1 };
		const item = render({ toolId: "tool:graph.create", structured, modelText: JSON.stringify(structured), toolArguments: { revision: { name: "Build", program: "x".repeat(100_000) } } });
		expect(item.tool_result?.structured).toMatchObject({ ...structured, tool_arguments_omitted: true });
		expect(item.tool_result?.toolArguments).toEqual({ revision: { name: "Build", program: omittedToolArgumentPlaceholder(100_000) } });
		expect(item.tool_result?.modelText).toContain("preview_one");
		expect(providerBytes(item)).toBeLessThanOrEqual(65536);
	});

	it("repeats a 20 KB call whole: later requests show the arguments the model wrote", () => {
		const toolArguments = { path: "docs/report.md", content: "First paragraph\n".repeat(2_000) };
		const item = render({ toolId: "tool:file.write", structured: { path: "docs/report.md", bytes_written: 32_000 }, toolArguments,
			providerMetadata: { provider_call_id: "actual_call", provider_tool_name: "file_write" } });
		expect(item.tool_result?.toolArguments).toEqual(toolArguments);
		expect(item.tool_result?.structured).not.toHaveProperty("tool_arguments_omitted");
		const call = (openAiInputPayloads([item]) as Array<{ type: string; arguments?: string }>).find((payload) => payload.type === "function_call");
		expect(JSON.parse(call?.arguments ?? "null")).toEqual(toolArguments);
	});

	it("keeps exact Graph selection/hash and summary counts alongside an explicitly partial program", () => {
		const coordinates = { graph_id: "graph_one", selected_kind: "preview", selected_preview_id: "preview_one", total_revision_count: 51, total_count: 50 };
		const source = { ...coordinates, selected_preview: { graph_preview_id: "preview_one", preview_hash: "a".repeat(64), draft_graph: { prompt: "x".repeat(100_000) } } };
		const item = render({ toolId: "tool:graph.inspect", structured: source, modelText: JSON.stringify(source) });
		expect(item.tool_result?.structured).toMatchObject({ ...coordinates, model_projection: { omitted: true }, selected_preview: { graph_preview_id: "preview_one", preview_hash: "a".repeat(64) } });
		expect(item.tool_result?.structured).not.toHaveProperty("selected_preview.draft_graph");
		expect(item.tool_result?.modelText).toContain('"preview_hash"');
		expect(providerBytes(item)).toBeLessThanOrEqual(65536);
		expect(source.selected_preview.draft_graph.prompt).toHaveLength(100_000);
	});

	it("bounds deeply nested structured fallback without recursive overflow", () => {
		let nested: { child: unknown } = { child: "end" };
		for (let index = 0; index < 20_000; index++) nested = { child: nested };
		const item = render({ structured: nested as ToolResultFollowupSnapshot["structured"] });
		expect(providerBytes(item)).toBeLessThanOrEqual(65536);
		expect(item.text).toContain("omitted");
	});

	it("distinguishes an old 5.96-MiB File source range from its partial visible excerpt without inventing a cursor", () => {
		const huge = "old-file-output\n".repeat(Math.floor(5.96 * 1024 * 1024 / 16));
		const source: ToolResultFollowupSnapshot = { toolId: "tool:file.read", toolInvocationId: "old_invocation", toolCallId: "old_call", ok: true,
			modelText: huge, summary: "Read 50000 lines.", structured: { path: "/project/log.txt", sha256: "a".repeat(64),
				line_count: 50000, range: { start_line: 1, line_count: 50000 }, preview: huge, truncated: false } };
		const item = render(source), projected = item.tool_result?.structured as Record<string, unknown>;
		expect(Buffer.byteLength(huge)).toBeGreaterThan(5.9 * 1024 * 1024);
		expect(providerBytes(item)).toBeLessThanOrEqual(65536);
		expect(projected.source_range).toEqual({ start_line: 1, line_count: 50000 });
		expect(projected.range).toBeUndefined();
		expect(projected.continuation).toBeUndefined();
		expect(item.tool_result?.summary).toContain("Partial excerpt");
		expect(item.tool_result?.modelText).toContain("Reread the needed range using path and start_line");
		expect(item.tool_result?.modelText).toContain('"path":"/project/log.txt"');
		expect(source.structured).toMatchObject({ range: { start_line: 1, line_count: 50000 }, preview: huge, truncated: false });
		expect(source.modelText).toBe(huge);
	});

	it("retains a failed shell result and its summary alongside a bounded body", () => {
		const item = render({ toolId: "tool:shell.exec", ok: false, modelText: "x".repeat(2_000_000), summary: "Shell command exited 2",
			structured: { exit_code: 2, timed_out: false, stderr_truncated: true } });
		expect(item.tool_result?.modelText).toContain('"ok":false');
		expect(item.tool_result?.modelText).toContain("Shell command exited 2");
		expect(providerBytes(item)).toBeLessThanOrEqual(65536);
	});

	it("budgets optional text alongside the full supported image-locator count without losing identities", () => {
		const images = Array.from({ length: 32 }, (_, index) => ({
			type: "image" as const, artifact_id: `artifact_${index}_${"a".repeat(240)}`,
			source_tool_invocation_id: "i".repeat(256), part_ordinal: index,
			sha256: "a".repeat(64), mime: "image/png" as const, size_bytes: 100, width: 1, height: 1, detail: "auto" as const,
		}));
		const item = render({ ok: false, summary: "\0".repeat(100_000), modelText: "large".repeat(100_000),
			images, contentRefs: images.map((image) => image.artifact_id), toolArguments: { value: "x".repeat(3900) } });
		// The repeated call keeps its arguments whole, outside the result's budget.
		expect(item.tool_result?.toolArguments).toEqual({ value: "x".repeat(3900) });
		expect(providerBytes(item)).toBeLessThanOrEqual(65536 + Buffer.byteLength(JSON.stringify(item.tool_result?.toolArguments)));
		expect(item.tool_result?.images).toEqual(images);
		expect(item.tool_result?.toolInvocationId).toBe("actual_invocation");
		expect(item.tool_result?.ok).toBe(false);
	});
});

describe("tool result projection never fails a Turn (2026-10-19)", () => {
	const envelope = (data: Record<string, JsonValue>): JsonValue => ({ kind: "introspection.result", text_format: "yaml", domain: "graph", view: "program", snapshot_event_seq: 1, data,
		output: { max_output_tokens: 10000, selection_complete: true } });
	const native = { toolId: "tool:introspection.graph", toolInvocationId: "inv", toolCallId: "call", ok: true,
		providerMetadata: { provider_call_id: "call", provider_tool_name: "introspection_graph" }, toolArguments: { view: "program" } };
	it("shrinks a depth view one level at a time and otherwise truncates, instead of throwing", () => {
		const leaf = (i: number) => ({ type: "object", entries: Object.fromEntries(Array.from({ length: 12 }, (_, j) => [`k${j}`, `value ${i} ${j} ${"x".repeat(40)}`])) });
		const tree = { type: "object", entries: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}`, leaf(i)])) };
		const data: Record<string, JsonValue> = { program: { available: true, structure: tree as JsonValue, content: { type: "object", chars: 50000, entries: 40 } } };
		const structured = envelope(data);
		const source = { ...native, structured, modelText: JSON.stringify(structured) };
		const item = renderToolResultFollowups([source], 8192)[0]!;
		expect(providerBytes(item)).toBeLessThanOrEqual(8192);
		expect(item.tool_result?.toolInvocationId).toBe("inv");
		const projected = JSON.parse(JSON.stringify(item.tool_result?.structured)) as { data?: { program?: { structure?: { entries?: unknown } } }; model_projection?: unknown };
		// Either the deepest level collapsed into counts, or the generic truncation note is present.
		const collapsed = projected.data?.program?.structure?.entries && Object.values(projected.data.program.structure.entries as Record<string, { entries?: unknown }>).every((node) => typeof node.entries === "number");
		expect(collapsed || JSON.stringify(projected.model_projection).includes("shortened")).toBe(true);
	});
	it("falls back to ordinary truncation with sizes in the note when nothing can be narrowed", () => {
		const structured = envelope({ id: "x".repeat(30000) });
		const source = { ...native, structured, modelText: JSON.stringify(structured) };
		const item = renderToolResultFollowups([source], 8192)[0]!;
		expect(providerBytes(item)).toBeLessThanOrEqual(8192);
		expect(item.tool_result?.modelText).toMatch(/Tool output shortened for model context: tool:introspection\.graph \(inv\) returned \d+ bytes; \d+ shown, \d+ omitted; the model-visible limit is 8192 bytes/);
		expect(item.tool_result?.toolArguments).toEqual({ view: "program" });
	});

	it("sends a Flow variable whole only while it fits the cap, otherwise shortens it and says so", () => {
		const small = { toolId: "tool:flow.variables.get", toolInvocationId: "inv_small", toolCallId: "call_small", ok: true, modelText: "x".repeat(2000), structured: { name: "small", value: "x".repeat(2000) },
			toolArguments: { name: "small" }, providerMetadata: { provider_call_id: "call_small", provider_tool_name: "flow_variables_get" } };
		const wholeItem = renderToolResultFollowups([small], 40_000)[0]!;
		expect(wholeItem.tool_result?.modelText).toBe(small.modelText);
		expect(wholeItem.tool_result?.structured).not.toHaveProperty("model_projection");
		const large = { ...small, toolInvocationId: "inv_large", modelText: "y".repeat(120_000), structured: { name: "large", value: "y".repeat(120_000) } };
		const bounded = renderToolResultFollowups([large], 40_000)[0]!;
		expect(providerBytes(bounded)).toBeLessThanOrEqual(40_000);
		expect(bounded.tool_result?.modelText).toMatch(/Tool output shortened for model context: tool:flow\.variables\.get \(inv_large\) returned 120000 bytes; \d+ shown, \d+ omitted; the model-visible limit is 40000 bytes/);
		expect(JSON.stringify(bounded.tool_result?.structured)).toContain('"omitted":true');
	});
	it("measures the same bytes the OpenAI adapter sends, with the adapter's own native-call rule", () => {
		const metadataOnly = { toolId: "tool:shell.exec", toolInvocationId: "inv_m", ok: true, modelText: "output ".repeat(140), structured: { exit_code: 0, copy: "z".repeat(900) },
			toolArguments: { command: "echo" }, providerMetadata: { provider_call_id: "call_from_metadata", provider_tool_name: "shell_exec" } };
		const item = renderToolResultFollowups([metadataOnly])[0]!;
		const payloads = openAiInputPayloads([item]) as Array<{ type: string; arguments?: string; output?: string }>;
		const sent = payloads.reduce((sum, payload) => sum + Buffer.byteLength(payload.arguments ?? "") + Buffer.byteLength(typeof payload.output === "string" ? payload.output : ""), 0);
		expect(payloads.map((payload) => payload.type)).toEqual(["function_call", "function_call_output"]);
		const measured = toolResultProviderBytes(item.tool_result!, item);
		expect(Math.abs(measured - sent)).toBeLessThanOrEqual(64);
	});

	it("reports kept and omitted source bytes that add up, and marks a structured preview as not source bytes", () => {
		const shell = { toolId: "tool:shell.exec", toolInvocationId: "inv_shell", toolCallId: "call_shell", ok: true, modelText: "line of output\n".repeat(8000), structured: { exit_code: 0 },
			toolArguments: { command: "run" }, providerMetadata: { provider_call_id: "call_shell", provider_tool_name: "shell_exec" } };
		const item = renderToolResultFollowups([shell], 4096)[0]!;
		const reason = /returned (\d+) bytes; (\d+) shown, (\d+) omitted/.exec(item.tool_result?.modelText ?? "");
		expect(reason).not.toBeNull();
		const [, returned, shown, omitted] = reason!.map(Number) as number[];
		expect(returned).toBe(Buffer.byteLength(shell.modelText));
		expect(shown! + omitted!).toBe(returned);
		expect(item.tool_result?.modelText).toContain(`... ${omitted} bytes omitted ...`);
		const structuredOnly = { toolId: "tool:fixture", toolInvocationId: "inv_struct", toolCallId: "call_struct", ok: true, modelText: "", structured: { copy: "s".repeat(100_000) } };
		const previewItem = renderToolResultFollowups([structuredOnly], 8192)[0]!;
		expect(previewItem.tool_result?.modelText).toContain(`returned ${Buffer.byteLength(JSON.stringify(structuredOnly.structured))} bytes; `);
		expect(previewItem.tool_result?.modelText).toMatch(/\d+ bytes of a structured preview shown \(not source bytes\)/);
	});
	it("counts only the bytes the provider receives, so a 30 KB body under a 40 KB cap is sent whole", () => {
		const modelText = "graph · program\n" + "line of program text that the model will read\n".repeat(620);
		const structured = envelope({ program: { available: true, format: "json", value: { copy: "y".repeat(9000) } } });
		const source = { ...native, structured, modelText };
		expect(Buffer.byteLength(modelText)).toBeGreaterThan(28_000);
		const item = renderToolResultFollowups([source], 40_000)[0]!;
		expect(item.tool_result?.modelText).toBe(modelText);
		expect(item.tool_result?.structured).not.toHaveProperty("model_projection");
		expect(toolResultProviderBytes(item.tool_result!, item)).toBeLessThanOrEqual(40_000);
	});
});
