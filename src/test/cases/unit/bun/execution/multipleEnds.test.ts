import { describe, expect, it } from "vitest";
import { readFlowRunReachedEnd } from "../../../../../server/flowRuns/flowReachedEnd";
import { validateDraftGraph } from "../../../../../graph";
import { flowRunStateLabel } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";

const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };

/** A check whose verdict chooses between a published success and a stop that tells why. */
function outcomeGraph(verdict: "pass" | "fail", labels: { done?: string; failed?: string } = { done: "Done", failed: "Failed" }) {
	return createGraphFixtureBuilder().start("start")
		.typeScriptNode("check", { code: `return "${verdict === "pass" ? "all 12 tests passed" : "3 tests still fail after 4 attempts"}";` })
		.decisionNode("verdict", { code: `return "${verdict}";` })
		.typeScriptNode("report", { code: `return "Published: " + ctx.handoffText;` })
		.outputNode("publish")
		.end("done", labels.done)
		.end("failed", labels.failed)
		.edge("s", "start", "check").edge("cv", "check", "verdict")
		.edge("pass", "verdict", "report", { condition: { kind: "decision_case", value: "pass" }, label: "pass" })
		.edge("rp", "report", "publish").edge("pd", "publish", "done")
		.edge("fail", "verdict", "failed", { condition: { kind: "decision_case", value: "fail" }, label: "fail" })
		.build();
}

describe("several EndNodes", () => {
	it("requires every EndNode of several to carry its own label", async () => {
		const unlabeled = outcomeGraph("pass", { done: "Done", failed: "" });
		unlabeled.nodes = unlabeled.nodes.map((node) => {
			if (node.graph_node_id !== "failed") return node;
			const { label: ignoredLabel, ...rest } = node;
			return rest as typeof node;
		});
		const missing = await validateDraftGraph({ draft: unlabeled, actor, projectRoot: process.cwd() });
		expect(missing.diagnostics.filter((item) => item.code === "GRAPH_END_LABEL_INVALID").map((item) => item.message)).toEqual([
			"EndNode failed has no label. With several EndNodes, each label names the outcome its runs end with, for example Done, Failed or Stopped",
		]);
		const twins = await validateDraftGraph({ draft: outcomeGraph("pass", { done: "End", failed: "end" }), actor, projectRoot: process.cwd() });
		expect(twins.diagnostics.map((item) => item.code)).toEqual(["GRAPH_END_LABEL_INVALID"]);
		const valid = await validateDraftGraph({ draft: outcomeGraph("pass"), actor, projectRoot: process.cwd() });
		expect(valid.diagnostics).toEqual([]);
	});

	it.each([
		["pass", "done", "Done", "publish", "Output", "Published: all 12 tests passed"],
		["fail", "failed", "Failed", "verdict", "Decision", "3 tests still fail after 4 attempts"],
	] as const)("a run whose check says %s succeeds at EndNode %s with the result handed to it", async (verdict, endId, label, fromId, fromLabel, text) => {
		const graph = outcomeGraph(verdict);
		const f = await redesignFixture(graph);
		try {
			const flowRunId = await f.run();
			expect(readFlowRunReachedEnd(f.db, flowRunId, graph)).toEqual({
				graph_node_id: endId, label, of_several: true,
				result: { graph_node_id: fromId, label: fromLabel, text },
			});
			const ended = f.db.sqlite.prepare("SELECT graph_node_id FROM node_runs WHERE flow_run_id=? AND graph_node_id IN ('done','failed')").all(flowRunId);
			expect(ended).toEqual([{ graph_node_id: endId }]);
			expect(flowRunStateLabel({ flow_status: "succeeded", presentation: { reached_end: { graph_node_id: endId, label, of_several: true } } as never }))
				.toBe(`Ended: ${label}`);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("reports the published result when a DecisionNode after the OutputNode chooses the EndNode", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("summary", { code: `return "best 0.7 ms after 3 attempts";` })
			.outputNode("publish")
			.decisionNode("classify", { code: `return "short";` })
			.end("done", "Done").end("short", "Stopped short")
			.edge("s", "start", "summary").edge("sp", "summary", "publish").edge("pc", "publish", "classify")
			.edge("cd", "classify", "done", { condition: { kind: "decision_case", value: "done" }, label: "done" })
			.edge("cs", "classify", "short", { condition: { kind: "decision_case", value: "short" }, label: "short" })
			.build();
		const f = await redesignFixture(graph);
		try {
			const flowRunId = await f.run();
			expect(readFlowRunReachedEnd(f.db, flowRunId, graph)).toEqual({
				graph_node_id: "short", label: "Stopped short", of_several: true,
				result: { graph_node_id: "publish", label: "Output", text: "best 0.7 ms after 3 attempts" },
			});
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("keeps the plain completed label for a Graph with one EndNode", () => {
		expect(flowRunStateLabel({ flow_status: "succeeded", presentation: { reached_end: { graph_node_id: "end", label: "End", of_several: false } } as never }))
			.toBe("Execution completed");
	});
});
