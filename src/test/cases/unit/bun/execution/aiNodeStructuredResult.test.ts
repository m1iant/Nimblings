import { describe, expect, it } from "vitest";
import type { JsonValue } from "../../../../../core";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";

describe("AINode structured results", () => {
	it.each(["control", "data"] as const)("publishes text plus data as JSON and exposes the raw value to TypeScript via %s", async (edge) => {
		const expected = { text: "Human report", data: { count: 7, ok: false } };
		const value = edge === "control" ? "ctx.handoff" : "ctx.inputs.report?.value";
		const text = edge === "control" ? "ctx.handoffText" : "ctx.inputs.report?.text";
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("writer", { context_mode: "fresh", initial_prompt: "Write a structured report." })
			.typeScriptNode("inspect", { code: `return JSON.stringify({value: ${value}, text: ${text}});` }).end("end")
			.edge("start_writer", "start", "writer").edge("inspect_end", "inspect", "end");
		if (edge === "control") graph.edge("report", "writer", "inspect");
		else graph.edge("report", "writer", "inspect", { input_name: "report" });
		const f = await redesignFixture(graph.build(), () => ({ tool_call_id: "report", tool_id: "tool:ai_node.complete", arguments_json: expected }));
		await f.run();
		const rows = f.db.sqlite.prepare("SELECT node.graph_node_id,result.value_kind,result.text_body,result.json_body FROM node_results result JOIN node_runs node USING(node_run_id) ORDER BY node.graph_node_id").all() as Array<{ graph_node_id: string; value_kind: string; text_body: string | null; json_body: string | null }>;
		expect(rows.find((row) => row.graph_node_id === "writer")).toMatchObject({ value_kind: "json", text_body: null });
		expect(JSON.parse(rows.find((row) => row.graph_node_id === "writer")?.json_body ?? "null")).toEqual(expected);
		expect(JSON.parse(rows.find((row) => row.graph_node_id === "inspect")?.text_body ?? "null")).toEqual({ value: expected, text: expected.text });
		await f.services.agentRuntime.stop();
	});
	it("gives the downstream AINode only the text, not the data, and stores a text-only completion as JSON too", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start")
			.aiNode("writer", { context_mode: "fresh", initial_prompt: "Write report" })
			.aiNode("reader", { context_mode: "fresh", initial_prompt: "Review report" }).end("end")
			.edge("start_writer", "start", "writer")
			.edge("report", "writer", "reader", { input_name: "report" })
			.edge("reader_end", "reader", "end").build(), (request) => request.provenance.graph_node_id === "writer"
				? { tool_call_id: "report", tool_id: "tool:ai_node.complete", arguments_json: { text: "PUBLIC_REPORT", data: { detail: "STRUCTURED_DETAIL_942" } } }
				: "reviewed");
		await f.run();
		const reader = f.adapter.requests.find((request) => request.provenance.graph_node_id === "reader");
		expect(requestText(reader)).toContain("PUBLIC_REPORT");
		expect(requestText(reader)).not.toContain("STRUCTURED_DETAIL_942");
		expect(f.db.sqlite.prepare("SELECT result.value_kind,result.json_body FROM node_results result JOIN node_runs node USING(node_run_id) WHERE node.graph_node_id='reader'").get())
			.toEqual({ value_kind: "json", json_body: '{"text":"reviewed"}' });
		await f.services.agentRuntime.stop();
	});
	it("returns a data_schema violation to the same Turn for correction before publication", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start")
			.aiNode("writer", { context_mode: "fresh", initial_prompt: "Report count", data_schema: { type: "object", required: ["count"], properties: { count: { type: "number" } }, additionalProperties: false } })
			.end("end").edge("start_writer", "start", "writer").edge("writer_end", "writer", "end").build(), (ignoredRequest, ordinal) => ({
			tool_call_id: `report_${ordinal}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "report", data: { count: ordinal === 1 ? "bad" : 3 } },
		}));
		await f.run();
		expect(f.adapter.requests).toHaveLength(2);
		expect(f.adapter.requests[0]?.provenance.turn_id).toBe(f.adapter.requests[1]?.provenance.turn_id);
		expect(requestText(f.adapter.requests[1])).toContain("count");
		expect(f.adapter.requests[1]?.input.some((item) => item.tool_result?.ok === false)).toBe(true);
		expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results").get()).toEqual({ count: 1 });
		const published = f.db.sqlite.prepare("SELECT json_body FROM node_results").get() as { json_body: string };
		expect(JSON.parse(published.json_body)).toEqual({ text: "report", data: { count: 3 } });
		await f.services.agentRuntime.stop();
	});
	it("returns a completion without data to the same Turn when the node declares a data_schema", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start")
			.aiNode("decider", { context_mode: "fresh", initial_prompt: "Decide.", data_schema: { type: "object", required: ["action"], properties: { action: { type: "string", enum: ["continue", "stop"] } }, additionalProperties: false } })
			.end("end").edge("start_decider", "start", "decider").edge("decider_end", "decider", "end").build(), (ignoredRequest, ordinal) => ({
			tool_call_id: `decide_${ordinal}`, tool_id: "tool:ai_node.complete", arguments_json: (ordinal === 1 ? { text: "continue" } : { text: "continue", data: { action: "continue" } }) as JsonValue,
		}));
		try {
			await f.run();
			expect(f.adapter.requests).toHaveLength(2);
			expect(f.adapter.requests[0]?.provenance.turn_id).toBe(f.adapter.requests[1]?.provenance.turn_id);
			const refused = f.adapter.requests[1]?.input.find((item) => item.tool_result?.toolCallId === "decide_1")?.tool_result;
			expect(refused?.ok).toBe(false);
			expect(JSON.stringify(refused)).toContain("tool:ai_node.complete needs data: this node declares a data schema");
			const published = f.db.sqlite.prepare("SELECT json_body FROM node_results").all() as Array<{ json_body: string }>;
			expect(published.map((row) => JSON.parse(row.json_body))).toEqual([{ text: "continue", data: { action: "continue" } }]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});
