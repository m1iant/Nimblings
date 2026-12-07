import { describe, expect, it } from "vitest";
import { parseToolTarget } from "../../../../../server/conversations/conversationPages";

type Item = Parameters<typeof parseToolTarget>[0];

function item(kind: "tool_call" | "tool_result", toolId: string, body: unknown): Item {
	return {
		item_kind: kind,
		tool: { tool_invocation_id: "tool_invocation_1", tool_id: toolId, operation_status: "finished", outcome: "success" },
		json_body: body,
	} as Item;
}

const result = (structured: Record<string, unknown>) => ({ ok: true, payload: { structured } });

describe("tool target for the compact row", () => {
	it("names the Teammate a Teammate tool acted on, from its result or its call", () => {
		expect(parseToolTarget(item("tool_result", "tool:teammate.update", result({ teammate_id: "travel-validator", updated: true }))))
			.toEqual({ teammate_id: "travel-validator" });
		expect(parseToolTarget(item("tool_call", "tool:teammate.update", { arguments_json: { id: "travel-planner", patch: {} } })))
			.toEqual({ teammate_id: "travel-planner" });
		expect(parseToolTarget(item("tool_result", "tool:teammate.list", result({ teammates: [], total_count: 4, truncated: false }))))
			.toEqual({ count: 4 });
	});

	it.each(["create", "update", "restore"])("names the Graph and the revision %s produced", action => {
		expect(parseToolTarget(item("tool_result", `tool:graph.${action}`, result({ graph_id: "graph_1", name: "Travel plan", revision_ordinal: 2 }))))
			.toEqual({ graph_name: "Travel plan", graph_revision: 2 });
	});

	it("reads the exact revision an inspect returned", () => {
		expect(parseToolTarget(item("tool_result", "tool:graph.inspect", result({ revision: 3 })))).toEqual({ graph_revision: 3 });
		// Nested revisions are not read: the page reads only scalar result fields.
		expect(parseToolTarget(item("tool_result", "tool:graph.inspect", result({ selected_version: { revision_ordinal: 5 } })))).toBeUndefined();
	});

	it("says nothing it cannot read from the result", () => {
		expect(parseToolTarget(item("tool_call", "tool:graph.create", { arguments_json: { revision: {} } }))).toBeUndefined();
		expect(parseToolTarget(item("tool_result", "tool:graph.update", { ok: false, error: { message: "invalid" } }))).toBeUndefined();
		expect(parseToolTarget(item("tool_result", "tool:shell.exec", result({ teammate_id: "x" })))).toBeUndefined();
		expect(parseToolTarget(item("tool_result", "tool:teammate.update", result({ teammate_id: "  " })))).toBeUndefined();
	});
});
