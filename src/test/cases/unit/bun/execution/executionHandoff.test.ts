import { describe, expect, it } from "vitest";
import { readDurableNodeAdmissionTypedViews } from "../../../../../execution/flowRuns/nodes/nodeAdmission";
import type { ModelRequest } from "../../../../../model";
import { graphExecutionPlan, compileGraph, parseGraphPayloadStrict } from "../../../../../graph";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";

const actor = { actor_id: "captain", actor_kind: "captain" as const, captain_capability: true };
const ai = (task: string) => ({ initial_prompt: task, context_mode: "fresh" as const });
const message = (request: ModelRequest) => request.input.filter(item => item.role_hint === "user").at(-1)?.text;

describe("One execution edge, inferred scheduling and automatic messages", () => {
	it("forwards an AI result through a named conditional connection without forwarding the selection record", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("author", ai("Write a report."))
			.decisionNode("route", { code: 'return "review";' })
			.aiNode("reviewer", ai("Review the report."))
			.end("end")
			.edge("s", "start", "author").edge("r", "author", "route")
			.edge("selected", "route", "reviewer", { condition: { kind: "decision_case", value: "review" }, input_name: "report" })
			.edge("e", "reviewer", "end").build();
		const f = await redesignFixture(graph, request => request.provenance.graph_node_id === "author" ? "REPORT_17" : "reviewed");
		try {
			await f.run();
			const request = f.adapter.requests.find(item => item.provenance.graph_node_id === "reviewer")!;
			expect(message(request)).toBe("REPORT_17");
			expect(request.input.find(item => item.layer === "node_tasks")?.text).toContain("Review the report.");
			expect(message(request)).not.toContain("selected_edge_id");
		} finally { await f.services.agentRuntime.stop(); }
	});

	it.each([false, true])("uses only this loop visit's message, including Guard repair=%s", async (guardRepair) => {
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "round", type: "number", initial: 0 }] } })
			.start("start").typeScriptNode("initial", { code: 'return "FIRST_MESSAGE";' })
			.aiNode("work", { ...ai("Repair the project."), incoming_contract: { kind: "enum", values: ["FIRST_MESSAGE", "NEW_FEEDBACK"] },
				...(guardRepair ? { output_guard: { expression: { kind: "check" as const, checker: { kind: "enum" as const, input: { kind: "control_handoff" as const }, values: ["ship"] } } } } : {}) })
			.decisionNode("check", { code: 'return ctx.variables.get("round") === 0 ? "retry" : "done";' })
			.typeScriptNode("feedback", { code: 'ctx.variables.set("round", 1); return "NEW_FEEDBACK";' })
			.end("end")
			.edge("s", "start", "initial").edge("first", "initial", "work").edge("c", "work", "check")
			.edge("retry", "check", "feedback", { condition: { kind: "decision_case", value: "retry" } })
			.edge("back", "feedback", "work").edge("done", "check", "end", { condition: { kind: "default" } }).build();
		const f = await redesignFixture(graph, (ignoredRequest, ordinal) => guardRepair && ordinal === 2 ? "revise" : "ship");
		try {
			await f.run();
			expect(f.adapter.requests.slice(0, 2).map(message)).toEqual(["FIRST_MESSAGE", "NEW_FEEDBACK"]);
			expect(f.adapter.requests).toHaveLength(guardRepair ? 3 : 2);
			if (guardRepair) {
				const repaired = f.adapter.requests[2]!.provenance.node_run_id!;
				expect(readDurableNodeAdmissionTypedViews(f.db, repaired)).toContainEqual(expect.objectContaining({ name: "feedback", value_kind: "enum", value: "NEW_FEEDBACK" }));
			}
			expect(graphExecutionPlan(graph).loopBackEdgeIds.has("back")).toBe(true);
		} finally { await f.services.agentRuntime.stop(); }
	});

	it("infers parallel membership without edge kinds or explicit input names and supplies each AI only its share", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: 'return JSON.stringify({ left: "LEFT_TASK", right: "RIGHT_TASK" });' })
			.aiNode("left", ai("Do the left task.")).aiNode("right", ai("Do the right task."))
			.typeScriptNode("join", { code: 'return ctx.inputs.left.text + "/" + ctx.inputs.right.text;' })
			.end("end").edge("s", "start", "fork").edge("l", "fork", "left").edge("r", "fork", "right")
			.edge("lj", "left", "join").edge("rj", "right", "join").edge("e", "join", "end").build();
		const compiled = await compileGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
		const plan = graphExecutionPlan(compiled.compiled);
		expect(plan.nodes.get("fork")).toMatchObject({ receive: "single", send: "and" });
		expect(plan.nodes.get("left")).toMatchObject({ receive: "single", send: "single" });
		expect(plan.nodes.get("join")).toMatchObject({ receive: "and", send: "single" });
		expect(plan.sections.byFork.get("fork")?.joinId).toBe("join");
		const f = await redesignFixture(graph, request => `done:${message(request)}`);
		try {
			await f.run();
			expect(f.adapter.requests.map(message).sort()).toEqual(["LEFT_TASK", "RIGHT_TASK"]);
		} finally { await f.services.agentRuntime.stop(); }
		// The new contract has no interpreter for older graph payloads.
		expect(parseGraphPayloadStrict({ ...graph, obsoleteFormat: 1 }).ok).toBe(false);
		expect(parseGraphPayloadStrict({ ...graph, edges: graph.edges.map(edge => ({ ...edge, kind: "control" })) }).ok).toBe(false);
	});
});
