import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationItemDTO, OperationDTO } from "../../../../../server";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";

const appearance = vi.hoisted(() => ({ theme: "classic" }));
vi.mock("../../../../../webUI/components/theme", () => ({ useTheme: () => appearance }));
afterEach(() => { appearance.theme = "classic"; });

const at = "2026-11-02T00:00:00.000Z";

function render(toolId: string, phase = "terminal"): string {
	const tool: NonNullable<ConversationItemDTO["tool"]> = {
		tool_invocation_id: "op_attention", tool_id: toolId, operation_status: "finished", outcome: "success",
		operation_ref: { kind: "operation", session_id: "session_merge", operation_id: "op_attention" },
		detail_availability: "available",
	};
	const source: ConversationItemDTO = {
		item_id: "item_call", conversation_id: "conversation_captain", item_ordinal: 1, item_kind: "tool_call",
		body: { kind: "none" }, artifact_refs: [], created_at: at, tool,
	};
	const result: ConversationItemDTO = {
		...source, item_id: "item_result", item_ordinal: 2, item_kind: "tool_result",
		tool: { ...tool, graph_run: {
			graph_id: "graph_merge", flow_run_id: "flow_merge", graph_version_id: "version_merge",
			status: "failed", execution_phase: phase, attention: [{
				event_seq: 10, kind: "node_failed", graph_node_id: "verify_1", node_label: "Verify exports",
				node_run_id: "node_run_verify", detail: "An export check needs repair.",
			}],
		} },
	};
	const operation: OperationDTO = {
		view_boundary: { kind: "current_latest" }, operation_id: "op_attention", operation_kind: "tool", tool_id: toolId,
		operation_status: "finished", outcome: "success", title: "Graph call", summary: "FlowRun ended",
		compact_target: "Export plan", target_ref: { kind: "operation", session_id: "session_merge", operation_id: "op_attention" },
		provenance_refs: [], created_at: at, started_at: at, updated_at: "2026-11-02T01:02:03.000Z",
		terminal_at: "2026-11-02T01:02:03.000Z",
	};
	return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
		createElement(ConversationToolInvocationRow, {
			sessionId: "session_merge", sourceItem: source, resultItem: result, operation, openTab: () => undefined,
		})));
}

describe("Flow events listed with the end of a graph.run, in the Notebook and the classic view", () => {
	for (const theme of ["classic", "notebook"]) {
		it(`lists the event with its node and opens the FlowRun in ${theme}`, () => {
			appearance.theme = theme;
			const html = render("tool:graph.run");
			expect(html).toContain("Verify exports");
			expect(html).toContain("An export check needs repair.");
			expect(html).toContain("Export plan");
			expect(html).toContain("Open FlowRun");
			expect(html).toContain("1h 2m");
			expect(html).not.toContain("1h 2m 3s");
			if (theme === "notebook") {
				expect(html).toContain('<span class="tool-kind">Graph</span>');
				expect(html).toContain("Run");
			} else {
				expect(html).toContain('<span class="tool-kind">FlowRun</span>');
			}
		});

		it(`no longer has a "returned for attention" phase in ${theme}`, () => {
			appearance.theme = theme;
			const html = render("tool:graph.run", "attention");
			expect(html).not.toContain("data-graph-run-phase");
			expect(html).not.toContain("Returned for attention");
		});
	}
});
