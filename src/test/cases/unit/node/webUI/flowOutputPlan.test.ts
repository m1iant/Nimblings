import { describe, expect, it } from "vitest";
import type { FlowRunOutputPresentationDTO } from "../../../../../server";
import { flowRunOutputBodyPlan, flowRunOutputSummaryTitle } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { markdownPlainFragments } from "../../../../support/e2e/scenarioCurrentPresentation.support";

// The Scenario browser acceptance expects exactly these renderings (scenario-current-presentation.support.ts),
// so the rule is pinned here with every case the acceptance must tell apart.
describe("flowOutputBodyPlan", () => {
	it("renders complete JSON objects and arrays as a document tree with formatted source", () => {
		expect(flowRunOutputBodyPlan('{"status":"passed","exit":0}', true)).toEqual({
			kind: "tree", value: { status: "passed", exit: 0 }, code: JSON.stringify({ status: "passed", exit: 0 }, null, 2),
		});
		expect(flowRunOutputBodyPlan("[1, 2]", false)).toEqual({ kind: "tree", value: [1, 2], code: "[\n  1,\n  2\n]" });
		expect(flowRunOutputBodyPlan("{}", false)).toEqual({ kind: "tree", value: {}, code: "{}" });
		expect(flowRunOutputBodyPlan("[]", true)).toEqual({ kind: "tree", value: [], code: "[]" });
	});
	it("treats a JSON string whose content is JSON as the inner document", () => {
		const text = JSON.stringify('{"answer":42}');
		expect(flowRunOutputBodyPlan(text, true)).toEqual({ kind: "tree", value: { answer: 42 }, code: JSON.stringify('{"answer":42}', null, 2) });
	});
	it("renders JSON scalars as source, and incomplete JSON as source", () => {
		expect(flowRunOutputBodyPlan("42", true)).toEqual({ kind: "source", code: "42" });
		expect(flowRunOutputBodyPlan('"Done."', true)).toEqual({ kind: "source", code: '"Done."' });
		expect(flowRunOutputBodyPlan('{"report":{"a":1}}', true, true)).toEqual({ kind: "source", code: JSON.stringify({ report: { a: 1 } }, null, 2) });
	});
	it("keeps prose, short text, tables and non-JSON brace text as Markdown", () => {
		expect(flowRunOutputBodyPlan("Done.", false)).toEqual({ kind: "markdown", text: "Done." });
		expect(flowRunOutputBodyPlan("| a | b |\n|---|---|\n| 1 | 2 |", false)).toEqual({ kind: "markdown", text: "| a | b |\n|---|---|\n| 1 | 2 |" });
		expect(flowRunOutputBodyPlan("{not json", false)).toEqual({ kind: "markdown", text: "{not json" });
		// A JSON scalar in a text-kind output is prose, not a JSON document.
		expect(flowRunOutputBodyPlan("42", false)).toEqual({ kind: "markdown", text: "42" });
	});
});

function output(label: string, text: string): FlowRunOutputPresentationDTO {
	return { output_emission_id: `${label}-${text.length}`, graph_node_id: "finish", label, value_kind: "text", text, truncated: false, artifacts: [] } as FlowRunOutputPresentationDTO;
}

describe("flowOutputSummaryTitle", () => {
	it("keeps a single output's label and numbers several outputs", () => {
		expect(flowRunOutputSummaryTitle([output("Result", "x")], 0)).toBe("Result");
		const two = [output("Build", "built"), output("Verify", "verified")];
		expect(flowRunOutputSummaryTitle(two, 0)).toBe("1. Build");
		expect(flowRunOutputSummaryTitle(two, 1)).toBe("2. Verify");
	});
	it("tells same-label outputs apart by a line of their own text", () => {
		const same = [output("Result", "# Report\nShared line\nOnly in first"), output("Result", "# Report\nShared line\nOnly in second")];
		expect(flowRunOutputSummaryTitle(same, 0)).toBe("1. Only in first");
		expect(flowRunOutputSummaryTitle(same, 1)).toBe("2. Only in second");
		const json = [output("Result", '{"status":"passed"}'), output("Result", '{"status":"failed"}')];
		expect(flowRunOutputSummaryTitle(json, 0)).toBe('1. { status: "passed" }');
		expect(flowRunOutputSummaryTitle(json, 1)).toBe('2. { status: "failed" }');
	});
});

describe("markdownPlainFragments (Scenario acceptance)", () => {
	it("keeps inline and fenced code verbatim and strips prose markers", () => {
		expect(markdownPlainFragments("- build: `bun build src/app.ts && node x.mjs` — STATIC_ASSETS_OK files=4."))
			.toEqual(["build:", "bun build src/app.ts && node x.mjs", "— STATIC_ASSETS_OK files=4."]);
		expect(markdownPlainFragments("## Title\n\n**Bold** and _soft_ snake_case_word [link](https://x.test) `code`\n```text\nraw  line\n```"))
			.toEqual(["Title", "Bold and soft snake_case_word link", "code", "raw  line"]);
	});
	it("expects a fenced JSON document as the tree the page renders", () => {
		const text = 'Result:\n```json\n{"stage":"joined","pending":[1,2],"reviews":{"a":1},"n":3,"ok":true,"none":null}\n```';
		expect(markdownPlainFragments(text)).toEqual([
			"Result:", "{6 keys}",
			"stage:", "joined", "pending:", "[2 items]", "reviews:", "{1 key}", "n:", "3", "ok:", "true", "none:", "null",
		]);
	});
	it("treats short text and tables as ordinary cases", () => {
		expect(markdownPlainFragments("Done.")).toEqual(["Done."]);
		expect(markdownPlainFragments("| a | b |\n|---|---|\n| 1 | 2 |")).toEqual(["a", "b", "1", "2"]);
	});
});
