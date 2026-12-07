import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	type DraftGraph,
	type GraphDiagnosticCode,
	graphFlowShape,
	graphLoops,
	validateDraftGraph,
} from "../../../../../graph/index";

const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };

async function flowCodes(draft: DraftGraph): Promise<GraphDiagnosticCode[]> {
	const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
	return result.diagnostics.filter((item) => item.severity === "error").map((item) => item.code);
}

async function flowError(draft: DraftGraph, code: GraphDiagnosticCode): Promise<string> {
	const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
	const found = result.diagnostics.find((item) => item.code === code);
	if (!found) throw new Error(`Missing ${code}: ${JSON.stringify(result.diagnostics.map((item) => item.code))}`);
	return found.message;
}

const ts = (source = `return "ok";`) => ({ code: source });
const message = { mode: "node_result" as const, input_name: "message" };
const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });
const decisionCase = (value: string) => ({ kind: "decision_case" as const, value });

/** Two owners in parallel, each with its own review loop back to its message, joined by named Data edges. */
function parallelReviewLoops() {
	return createGraphFixtureBuilder().start("start")
		.typeScriptNode("fork", ts())
		.typeScriptNode("messageA", ts()).aiNode("writeA", { context_mode: "fresh", initial_prompt: "Write A." })
		.decisionNode("reviewA", { code: `return "pass";` }).typeScriptNode("doneA", ts())
		.typeScriptNode("messageB", ts()).aiNode("writeB", { context_mode: "fresh", initial_prompt: "Write B." })
		.decisionNode("reviewB", { code: `return "pass";` }).typeScriptNode("doneB", ts())
		.typeScriptNode("join", ts())
		.end("end")
		.edge("s", "start", "fork")
		.edge("fa", "fork", "messageA").edge("ma", "messageA", "writeA", { input_name: message.input_name })
		.edge("wa", "writeA", "reviewA")
		.edge("ra", "reviewA", "messageA", { condition: decisionCase("revise"), label: "revise" })
		.edge("pa", "reviewA", "doneA", { condition: decisionCase("pass"), label: "pass" })
		.edge("fb", "fork", "messageB").edge("mb", "messageB", "writeB", { input_name: message.input_name })
		.edge("wb", "writeB", "reviewB")
		.edge("rb", "reviewB", "messageB", { condition: decisionCase("revise"), label: "revise" })
		.edge("pb", "reviewB", "doneB", { condition: decisionCase("pass"), label: "pass" })
		.edge("ja", "doneA", "join", { input_name: named("a").input_name }).edge("jb", "doneB", "join", { input_name: named("b").input_name })
		.edge("e", "join", "end")
		.build();
}

describe("Graph block structure", () => {
	it("accepts parallel review loops joined after each loop", async () => {
		const graph = parallelReviewLoops();
		expect(await flowCodes(graph)).toEqual([]);
		const shape = graphFlowShape(graph);
		expect(Object.fromEntries(shape.joinKinds)).toEqual({ join: "and" });
		expect([...shape.loopBackEdgeIds].sort()).toEqual(["ra", "rb"]);
	});

	it("accepts a DecisionNode whose branches merge, inside a loop", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("head", ts()).decisionNode("choose", { code: `return "a";` })
			.typeScriptNode("a", ts()).typeScriptNode("merge", ts()).decisionNode("again", { code: `return "done";` })
			.end("end")
			.edge("s", "start", "head").edge("h", "head", "choose")
			.edge("ca", "choose", "a", { condition: decisionCase("a"), label: "a" }).edge("cb", "choose", "merge", { condition: decisionCase("b"), label: "b" })
			.edge("am", "a", "merge").edge("mg", "merge", "again")
			.edge("more", "again", "head", { condition: decisionCase("more"), label: "more" }).edge("done", "again", "end", { condition: decisionCase("done"), label: "done" })
			.build();
		expect(await flowCodes(graph)).toEqual([]);
		const shape = graphFlowShape(graph);
		expect(Object.fromEntries(shape.joinKinds)).toEqual({ merge: "xor" });
		expect([...shape.loopBackEdgeIds]).toEqual(["more"]);
	});

	it("rejects a node that no edge reaches and a step with no way on", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("work", ts()).typeScriptNode("orphan", ts()).typeScriptNode("stuck", ts()).end("end")
			.edge("s", "start", "work").edge("w", "work", "end").edge("o", "orphan", "end")
			.edge("st", "start", "stuck")
			.build();
		const codes = await flowCodes(graph);
		expect(codes).toContain("GRAPH_FLOW_UNREACHABLE");
		expect(codes).toContain("GRAPH_FLOW_DEAD_END");
	});

	it("rejects a DecisionNode that jumps into the middle of a loop, and says how to restructure it", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("resume", { code: `return "fresh";` })
			.typeScriptNode("prepare", ts()).typeScriptNode("work", ts()).typeScriptNode("ask", ts())
			.decisionNode("check", { code: `return "done";` })
			.end("end")
			.edge("s", "start", "resume")
			.edge("fresh", "resume", "prepare", { condition: decisionCase("fresh"), label: "fresh" })
			.edge("pending", "resume", "ask", { condition: decisionCase("ask"), label: "ask" })
			.edge("pw", "prepare", "work").edge("wc", "work", "check")
			.edge("ca", "check", "ask", { condition: decisionCase("ask"), label: "ask" })
			.edge("ap", "ask", "prepare")
			.edge("cd", "check", "end", { condition: decisionCase("done"), label: "done" })
			.build();
		const text = await flowError(graph, "GRAPH_LOOP_MULTIPLE_ENTRIES");
		expect(text).toContain("prepare (from resume)");
		expect(text).toContain("ask (from resume)");
		expect(text).toContain("make the loop's first node a DecisionNode that chooses the step for this round");
	});

	it("does not list an inner loop's edge back to its first node as a way into the outer loop", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("resume", { code: `return "fresh";` })
			.typeScriptNode("round", ts()).typeScriptNode("attempt", ts()).typeScriptNode("work", ts())
			.decisionNode("check", { code: `return "done";` }).typeScriptNode("advance", ts()).typeScriptNode("ask", ts())
			.end("end")
			.edge("s", "start", "resume")
			.edge("fresh", "resume", "round", { condition: decisionCase("fresh"), label: "fresh" })
			.edge("pending", "resume", "ask", { condition: decisionCase("ask"), label: "ask" })
			.edge("ra", "round", "attempt").edge("aw", "attempt", "work").edge("wc", "work", "check")
			.edge("next", "check", "advance", { condition: decisionCase("next"), label: "next" }).edge("again", "advance", "attempt")
			.edge("ca", "check", "ask", { condition: decisionCase("ask"), label: "ask" }).edge("restart", "ask", "round")
			.edge("cd", "check", "end", { condition: decisionCase("done"), label: "done" })
			.build();
		const result = await validateDraftGraph({ draft: graph, actor, projectRoot: process.cwd() });
		const found = result.diagnostics.find((item) => item.code === "GRAPH_LOOP_MULTIPLE_ENTRIES");
		expect((found?.details as { entries: unknown }).entries).toEqual({ round: ["resume"], ask: ["resume"] });
		expect(found?.message).not.toContain("advance");
		expect(found?.message).toContain("make the loop's first node a DecisionNode that chooses the step for this round");
	});

	it("does not list a node the run never reaches as a way into a loop", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("pick", { code: `return "a";` })
			.typeScriptNode("a", ts()).typeScriptNode("b", ts())
			.decisionNode("again", { code: `return "done";` }).typeScriptNode("stray", ts())
			.end("end")
			.edge("s", "start", "pick")
			.edge("pa", "pick", "a", { condition: decisionCase("a"), label: "a" }).edge("pb", "pick", "b", { condition: decisionCase("b"), label: "b" })
			.edge("ab", "a", "again").edge("ba", "b", "again")
			.edge("toA", "again", "a", { condition: decisionCase("a"), label: "a" }).edge("toB", "again", "b", { condition: decisionCase("b"), label: "b" })
			.edge("done", "again", "end", { condition: decisionCase("done"), label: "done" })
			.edge("za", "stray", "a").edge("ze", "stray", "end")
			.build();
		const result = await validateDraftGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.diagnostics.map((item) => item.code)).toContain("GRAPH_FLOW_UNREACHABLE");
		const found = result.diagnostics.find((item) => item.code === "GRAPH_LOOP_MULTIPLE_ENTRIES");
		expect((found?.details as { entries: unknown }).entries).toEqual({ a: ["pick"], b: ["pick"] });
		expect(found?.message).not.toContain("stray");
		expect(found?.message).toContain("make the loop's first node a DecisionNode that chooses the step for this round");
	});

	it("rejects leaving a loop from a step that is not a DecisionNode", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("head", ts()).typeScriptNode("split", ts()).typeScriptNode("side", ts())
			.decisionNode("again", { code: `return "done";` }).end("end")
			.edge("s", "start", "head").edge("hs", "head", "split")
			.edge("sa", "split", "again").edge("ss", "split", "side")
			.edge("more", "again", "head", { condition: decisionCase("more"), label: "more" }).edge("done", "again", "end", { condition: decisionCase("done"), label: "done" })
			.edge("se", "side", "end")
			.build();
		expect(await flowError(graph, "GRAPH_LOOP_EXIT_INVALID")).toContain("Edge ss leaves the loop that starts at head from split");
	});

	it("rejects a node that merges a DecisionNode's alternatives and joins a parallel branch at once", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("design", ts())
			.decisionNode("review", { code: `return "pass";` }).typeScriptNode("accepted", ts()).typeScriptNode("rejected", ts())
			.typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fd", "fork", "design").edge("fr", "fork", "review")
			.edge("ra", "review", "accepted", { condition: decisionCase("pass"), label: "pass" }).edge("rr", "review", "rejected", { condition: decisionCase("fail"), label: "fail" })
			.edge("jd", "design", "join", { input_name: named("design").input_name }).edge("ja", "accepted", "join", { input_name: named("accepted").input_name })
			.edge("jr", "rejected", "join", { input_name: named("rejected").input_name })
			.edge("e", "join", "end")
			.build();
		const text = await flowError(graph, "GRAPH_JOIN_MIXED");
		expect(text).toContain("from accepted and rejected");
		expect(text).toContain("First merge the alternatives of each DecisionNode into one node");
	});

	it("rejects reaching an EndNode from one parallel branch while the other still runs", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("design", ts())
			.typeScriptNode("contract", ts()).decisionNode("review", { code: `return "pass";` }).typeScriptNode("ready", ts())
			.typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fd", "fork", "design").edge("fc", "fork", "contract")
			.edge("cr", "contract", "review")
			.edge("rp", "review", "ready", { condition: decisionCase("pass"), label: "pass" }).edge("rf", "review", "end", { condition: decisionCase("fail"), label: "fail" })
			.edge("jd", "design", "join", { input_name: named("design").input_name }).edge("jc", "ready", "join", { input_name: named("contract").input_name })
			.edge("e", "join", "end")
			.build();
		const text = await flowError(graph, "GRAPH_FLOW_END_WHILE_RUNNING");
		expect(text).toMatch(/^When review chooses "fail", the run reaches EndNode end while (design|join)/);
		expect(text).toContain("join the parallel branches into one node first");
	});
});

describe("Graph block structure at scale and on earlier Graphs", () => {
	/** Five parallel branches, each ending in a DecisionNode whose two branches merge again before the join. */
	function wideGraph() {
		const graph = createGraphFixtureBuilder().start("start").typeScriptNode("fork", ts()).typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork");
		for (let branch = 0; branch < 5; branch += 1) {
			let previous = "fork";
			for (let step = 0; step < 3; step += 1) {
				graph.typeScriptNode(`p${branch}_${step}`, ts()).edge(`e${branch}_${step}`, previous, `p${branch}_${step}`);
				previous = `p${branch}_${step}`;
			}
			graph.decisionNode(`d${branch}`, { code: `return "a";` }).typeScriptNode(`x${branch}`, ts()).typeScriptNode(`y${branch}`, ts()).typeScriptNode(`m${branch}`, ts())
				.edge(`pd${branch}`, previous, `d${branch}`)
				.edge(`dx${branch}`, `d${branch}`, `x${branch}`, { condition: decisionCase("a"), label: "a" }).edge(`dy${branch}`, `d${branch}`, `y${branch}`, { condition: decisionCase("b"), label: "b" })
				.edge(`xm${branch}`, `x${branch}`, `m${branch}`).edge(`ym${branch}`, `y${branch}`, `m${branch}`)
				.edge(`mj${branch}`, `m${branch}`, "join", { input_name: named(`in${branch}`).input_name });
		}
		return graph.edge("je", "join", "end").build();
	}

	it("tells merges from joins in one order of the parallel steps, however many orders there are", async () => {
		const graph = wideGraph();
		const shape = graphFlowShape(graph);
		expect(Object.fromEntries(shape.joinKinds)).toEqual({ m0: "xor", m1: "xor", m2: "xor", m3: "xor", m4: "xor", join: "and" });
		const result = await validateDraftGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(true);
		// Too many orders to try them all: every DecisionNode outcome was still checked in one order.
		expect(result.diagnostics.map((item) => [item.severity, item.code])).toEqual([["warning", "GRAPH_FLOW_TOO_LARGE"]]);
		expect(result.diagnostics[0]?.message).toContain("every DecisionNode outcome was checked in one order of the parallel steps");
	});

	it("points a parallel branch that feeds the middle of a loop to a join before the loop", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("spec", ts()).typeScriptNode("message", ts())
			.aiNode("write", { context_mode: "fresh", initial_prompt: "Write the section." })
			.decisionNode("review", { code: `return "pass";` }).end("end")
			.edge("s", "start", "fork").edge("fs", "fork", "spec").edge("fm", "fork", "message")
			.edge("sw", "spec", "write", { input_name: named("spec").input_name }).edge("mw", "message", "write", { input_name: named("message").input_name })
			.edge("wr", "write", "review")
			.edge("revise", "review", "message", { condition: decisionCase("revise"), label: "revise" }).edge("pass", "review", "end", { condition: decisionCase("pass"), label: "pass" })
			.build();
		expect(await flowError(graph, "GRAPH_LOOP_MULTIPLE_ENTRIES")).toContain("A parallel branch must not feed a step inside the loop: join it before the loop");
	});
});

describe("Loop names", () => {
	/** A loop of `size` nodes: head, steps and the DecisionNode that repeats it; an inner retry loop on step s1. */
	function loopGraph(size: number, labels: Record<string, string> = {}) {
		const builder = createGraphFixtureBuilder().start("start").typeScriptNode("head", ts()).edge("s", "start", "head");
		let previous = "head";
		for (let step = 1; step <= size - 2; step += 1) {
			builder.typeScriptNode(`s${step}`, ts()).edge(`to_s${step}`, previous, `s${step}`);
			previous = `s${step}`;
		}
		const graph = builder
			.decisionNode("again", { code: `return "done";` }).end("end")
			.edge("to_again", previous, "again")
			.edge("more", "again", "head", { condition: decisionCase("more"), label: "more" })
			.edge("done", "again", "end", { condition: decisionCase("done"), label: "done" })
			.build();
		for (const node of graph.nodes) if (labels[node.graph_node_id]) node.loop_label = labels[node.graph_node_id];
		return graph;
	}

	async function diagnostics(draft: DraftGraph) {
		const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
		return result.diagnostics.map((item) => [item.severity, item.code, item.message] as const);
	}

	it("asks for a loop_label only on a loop of more than 7 nodes, as a hint", async () => {
		expect(await diagnostics(loopGraph(7))).toEqual([]);
		const hint = await diagnostics(loopGraph(8));
		expect(hint.map(([severity, code]) => [severity, code])).toEqual([["warning", "GRAPH_LOOP_LABEL_MISSING"]]);
		expect(hint[0]?.[2]).toContain("The loop that starts at head has 8 nodes");
		expect(await diagnostics(loopGraph(8, { head: "Fix each step" }))).toEqual([]);
	});

	it("rejects a loop_label on a node no loop starts at, and one that is too long, saying where it belongs", async () => {
		const misplaced = await diagnostics(loopGraph(5, { s2: "Review" }));
		expect(misplaced.map(([severity, code]) => [severity, code])).toEqual([["error", "GRAPH_LOOP_LABEL_INVALID"]]);
		expect(misplaced[0]?.[2]).toContain("It is inside the loop that starts at head: put the loop_label on head");
		const outside = await diagnostics(loopGraph(5, { start: "Review" }));
		expect(outside[0]?.[2]).toContain("It is in no loop: remove its loop_label");
		const long = await diagnostics(loopGraph(5, { head: "Review each chapter of this book" }));
		expect(long.map(([severity, code]) => [severity, code])).toEqual([["error", "GRAPH_LOOP_LABEL_INVALID"]]);
		expect(long[0]?.[2]).toContain("is 32 characters long");
		expect(await diagnostics(loopGraph(5, { head: "Review each chapter" }))).toEqual([]);
	});

	it("lists loops outer first with their first node and the loop around them", () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("round", ts()).typeScriptNode("attempt", ts()).decisionNode("check", { code: `return "done";` })
			.decisionNode("next", { code: `return "done";` }).end("end")
			.edge("s", "start", "round").edge("ra", "round", "attempt").edge("ac", "attempt", "check")
			.edge("retry", "check", "attempt", { condition: decisionCase("retry"), label: "retry" })
			.edge("ok", "check", "next", { condition: decisionCase("ok"), label: "ok" })
			.edge("again", "next", "round", { condition: decisionCase("again"), label: "again" })
			.edge("done", "next", "end", { condition: decisionCase("done"), label: "done" })
			.build();
		expect(graphLoops(graph)).toEqual([
			{ firstNodeId: "round", nodeIds: ["round", "attempt", "check", "next"] },
			{ firstNodeId: "attempt", nodeIds: ["attempt", "check"], parent: 0 },
		]);
	});

	it("lists a loop entered at several nodes without a first node", () => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("resume", { code: `return "fresh";` })
			.typeScriptNode("prepare", ts()).typeScriptNode("work", ts()).typeScriptNode("ask", ts())
			.decisionNode("check", { code: `return "done";` }).end("end")
			.edge("s", "start", "resume")
			.edge("fresh", "resume", "prepare", { condition: decisionCase("fresh"), label: "fresh" })
			.edge("pending", "resume", "ask", { condition: decisionCase("ask"), label: "ask" })
			.edge("pw", "prepare", "work").edge("wc", "work", "check")
			.edge("ca", "check", "ask", { condition: decisionCase("ask"), label: "ask" }).edge("ap", "ask", "prepare")
			.edge("cd", "check", "end", { condition: decisionCase("done"), label: "done" })
			.build();
		expect(graphLoops(graph)).toEqual([{ nodeIds: ["prepare", "work", "check", "ask"] }]);
	});
});
