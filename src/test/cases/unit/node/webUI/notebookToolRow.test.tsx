import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { ConversationItemDTO, OperationDTO } from "../../../../../server";
import { qk } from "../../../../../webUI/data/queryKeys";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { NotebookFamilyTarget } from "../../../../../webUI/operations/notebookToolTarget";

const at = "2026-10-30T00:00:00.000Z";

function operation(id: string, toolId: string, extra: Partial<OperationDTO> = {}): OperationDTO {
	return {
		view_boundary: { kind: "current_latest" }, operation_id: id, operation_kind: "tool", tool_id: toolId,
		operation_status: "finished", outcome: "success", title: "Tool call", summary: "Tool call completed successfully.",
		target_ref: { kind: "operation", session_id: "session_nb", operation_id: id }, provenance_refs: [],
		created_at: at, started_at: at, updated_at: "2026-10-30T00:00:02.000Z", terminal_at: "2026-10-30T00:00:02.000Z",
		...extra,
	};
}

function callItem(id: string, toolId: string): ConversationItemDTO {
	return {
		item_id: `item_${id}`, conversation_id: "conversation_nb", item_ordinal: 1, item_kind: "tool_call",
		body: { kind: "none" }, artifact_refs: [], created_at: at,
		tool: {
			tool_invocation_id: id, tool_id: toolId, operation_status: "finished", outcome: "success",
			operation_ref: { kind: "operation", session_id: "session_nb", operation_id: id }, detail_availability: "available",
		},
	};
}

function render(id: string, toolId: string, extra: Partial<OperationDTO> = {}): string {
	return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
		createElement(ConversationToolInvocationRow, {
			sessionId: "session_nb", sourceItem: callItem(id, toolId), operation: operation(id, toolId, extra), openTab: () => undefined,
		})));
}

describe("Tool row skeleton shared by Classic and Notebook", () => {
	it.each([[0, "0 teammates"], [1, "1 teammate"], [4, "4 teammates"]] as const)("names the %i listed Teammates", (count, label) => {
		const html = renderToStaticMarkup(createElement(NotebookFamilyTarget, {
			label: { family: "Teammate", verb: "List" },
			toolId: "tool:teammate.list",
			target: { count },
		}));
		expect(html).toContain(`>${label}</span>`);
	});

	it("names the tool once and marks a target that only repeats the name", () => {
		const html = render("op_grep", "tool:search.grep", { compact_target: "needle in src/" });
		expect(html.match(/class="tool-kind"/g)).toHaveLength(1);
		expect(html).toContain('<span class="tool-primary">needle in src/</span>');
		expect(html).not.toContain("data-repeats-tool-name");
		// Open detail keeps its accessible name and gains the shared link-style class.
		expect(html).toMatch(/<button type="button" class="text-button tool-open-detail">Open detail<\/button>/);
		expect(html).toMatch(/aria-label="Expand [^"]+"/);
		expect(html).toContain('data-tool-invocation-id="op_grep"');

		// No target and nothing else to say: Classic names the tool once, in its kind column (B4).
		const bare = render("op_bare", "tool:search.grep", { summary: "Search completed successfully." });
		const kind = /<span class="tool-kind">([^<]+)<\/span>/.exec(bare)?.[1];
		expect(kind).toBeTruthy();
		expect(bare).not.toContain(`<span class="tool-primary">${kind}</span>`);
	});

	it("gives Create Graph its Open detail link class", () => {
		const html = render("op_graph", "tool:graph.create", { compact_target: "Release plan" });
		expect(html).toContain('<span class="tool-kind">Create Graph</span>');
		expect(html).toContain('class="text-button tool-open-detail"');
	});

	it("marks MCP and Skill tool rows with distinct source badges and separates MCP server and tool names", () => {
		const mcpHtml = render("op_mcp", "mcp:sample.search_docs");
		expect(mcpHtml).toContain('data-tool-source="mcp"');
		expect(mcpHtml).toContain("MCP</span>");
		expect(mcpHtml).toContain('<span class="tool-mcp-server">sample</span>');
		expect(mcpHtml).toContain('<span class="tool-primary tool-mcp-name">search_docs</span>');
		expect(mcpHtml).not.toContain("Sample Search Docs");

		const nbMcpHtml = renderToStaticMarkup(createElement(NotebookFamilyTarget, {
			label: { family: "MCP", verb: "search_docs", mcpServer: "sample", mcpTool: "search_docs" },
			toolId: "mcp:sample.search_docs",
		}));
		expect(nbMcpHtml).toContain('<span class="tool-mcp-server">sample</span>');
		expect(nbMcpHtml).toContain('<span class="tool-object-name tool-mcp-name">search_docs</span>');

		const skillHtml = render("op_skill", "tool:skill.load", { compact_target: "docs-mcp" });
		expect(skillHtml).toContain('data-tool-source="skill"');
		expect(skillHtml).toContain("Skill Load</span>");
		expect(skillHtml).toContain('<span class="tool-primary">docs-mcp</span>');
	});

	it("scopes every Notebook tool rule to the Notebook theme", () => {
		const css = readFileSync(new URL("../../../../../webUI/conversations/theme-notebook-tools.css", import.meta.url), "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "");
		const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)]
			.map((match) => match[1]?.trim() ?? "")
			.filter((selector) => selector && !selector.startsWith("@media"));
		expect(selectors.length).toBeGreaterThan(20);
		for (const selector of selectors) {
			for (const part of selector.replace(/^@media[^{]*\{/, "").split(/,(?![^(]*\))/)) {
				expect(part.trim().startsWith(':root[data-theme="notebook"]'), part).toBe(true);
			}
		}
		expect(css).not.toContain("!important");
	});
});


describe("Shell Stop target", () => {
	it.each(["inline", "detail"])("names the command from the exact process reference (%s)", mode => {
		const client = new QueryClient();
		client.setQueryData(qk.processes("session_nb", 0), { status: "ok", session_id: "session_nb", processes: [
			{ process_ref: "other-process", command: "wrong command" },
			{ process_ref: "wordcount-process", command: "sh scripts/wordcount.sh" },
		], agents: [], running_count: 0, ended_total: 2, latest_event_seq: 10 });
		const source = callItem("op_stop", "tool:shell.stop");
		if (mode === "inline") source.tool!.detail = { kind: "json", value: { process_ref: "wordcount-process" }, omitted: false, omitted_chars: 0, omitted_records: 0 };
		else client.setQueryData(qk.operation("session_nb", "op_stop"), { status: "ok", view: { kind: "tool", input_value: { arguments_json: { process_ref: "wordcount-process" } } } });
		const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ConversationToolInvocationRow, {
			sessionId: "session_nb", sourceItem: source, operation: operation("op_stop", "tool:shell.stop"),
		})));
		expect(html).toContain("sh scripts/wordcount.sh");
		expect(html).not.toContain("wrong command");
		expect(html).not.toContain("wordcount-process");
	});
});
