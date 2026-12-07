import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	type DraftGraph,
	type GraphDiagnosticCode,
	parallelStructure,
	graphExecutionPlan,
	validateDraftGraph,
} from "../../../../../graph/index";

const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };
const ts = (source = `return "ok";`) => ({ code: source });
const message = { mode: "node_result" as const, input_name: "message" };
const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });
const decisionCase = (value: string) => ({ kind: "decision_case" as const, value });
const write = (initialPrompt: string, teammateId?: string) => ({
	context_mode: "fresh" as const,
	initial_prompt: initialPrompt,
	...(teammateId ? { teammate_ref: { teammateId: teammateId } } : {}),
});

function codes(draft: DraftGraph): GraphDiagnosticCode[] {
	return parallelStructure(draft).diagnostics.map((item) => item.code);
}

function diagnostic(draft: DraftGraph, code: GraphDiagnosticCode) {
	const found = parallelStructure(draft).diagnostics.find((item) => item.code === code);
	if (!found) throw new Error(`Missing ${code}: ${JSON.stringify(codes(draft))}`);
	return found;
}

/** fork → three branches (message → writer → collect) → join. */
function threeBranches(options: { teammates?: [string?, string?, string?] } = {}) {
	const builder = createGraphFixtureBuilder().start("start").typeScriptNode("fork", ts());
	for (const [at, name] of ["a", "b", "c"].entries()) {
		builder
			.typeScriptNode(`message_${name}`, ts())
			.aiNode(`write_${name}`, write(`Write ${name}.`, options.teammates?.[at]))
			.typeScriptNode(`collect_${name}`, ts())
			.edge(`f_${name}`, "fork", `message_${name}`)
			.edge(`m_${name}`, `message_${name}`, `write_${name}`, { input_name: message.input_name })
			.edge(`w_${name}`, `write_${name}`, `collect_${name}`)
			.edge(`j_${name}`, `collect_${name}`, "join", { input_name: named(name).input_name });
	}
	return builder.typeScriptNode("join", ts()).end("end").edge("s", "start", "fork").edge("e", "join", "end").build();
}

/** Each branch writes, is reviewed and either revises (back to its message) or hands its result on; batches loop around the whole section. */
function reviewLoopsInBatches() {
	const builder = createGraphFixtureBuilder().start("start")
		.typeScriptNode("next_batch", ts()).typeScriptNode("fork", ts())
		.edge("s", "start", "next_batch").edge("nb", "next_batch", "fork");
	for (const name of ["a", "b"]) {
		builder
			.typeScriptNode(`message_${name}`, ts())
			.aiNode(`write_${name}`, write(`Write ${name}.`))
			.decisionNode(`review_${name}`, { code: `return "pass";` })
			.typeScriptNode(`stopped_${name}`, ts())
			.typeScriptNode(`done_${name}`, ts())
			.edge(`f_${name}`, "fork", `message_${name}`)
			.edge(`m_${name}`, `message_${name}`, `write_${name}`, { input_name: message.input_name })
			.edge(`w_${name}`, `write_${name}`, `review_${name}`)
			.edge(`revise_${name}`, `review_${name}`, `message_${name}`, { condition: decisionCase("revise"), label: "revise" })
			.edge(`stop_${name}`, `review_${name}`, `stopped_${name}`, { condition: decisionCase("stop"), label: "stop" })
			.edge(`sd_${name}`, `stopped_${name}`, `done_${name}`)
			.edge(`pass_${name}`, `review_${name}`, `done_${name}`, { condition: decisionCase("pass"), label: "pass" })
			.edge(`j_${name}`, `done_${name}`, "join", { input_name: named(name).input_name });
	}
	return builder
		.typeScriptNode("join", ts()).decisionNode("more", { code: `return "done";` }).end("end")
		.edge("jm", "join", "more")
		.edge("again", "more", "next_batch", { condition: decisionCase("again"), label: "again" })
		.edge("done", "more", "end", { condition: decisionCase("done"), label: "done" })
		.build();
}

describe("Parallel sections", () => {
	it.each([false, true])("keeps an AND join before a later named XOR merge (named parallel inputs: %s)", async (namedInputs) => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts('return {a: "a", b: "b"};'))
			.typeScriptNode("a", ts()).typeScriptNode("b", ts()).typeScriptNode("join", ts())
			.decisionNode("choose", { code: 'return "left";' })
			.typeScriptNode("left", ts()).typeScriptNode("right", ts()).typeScriptNode("merge", ts()).end("end")
			.edge("sf", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("aj", "a", "join", namedInputs ? { input_name: "a" } : {})
			.edge("bj", "b", "join", namedInputs ? { input_name: "b" } : {})
			.edge("jc", "join", "choose")
			.edge("cl", "choose", "left", { condition: decisionCase("left") })
			.edge("cr", "choose", "right", { condition: decisionCase("right") })
			.edge("lm", "left", "merge", { input_name: "left_value" })
			.edge("rm", "right", "merge", { input_name: "right_value" }).edge("me", "merge", "end").build();
		expect(await reported(graph)).toEqual([]);
		const plan = graphExecutionPlan(graph);
		expect(plan.sections.byFork.get("fork")?.joinId).toBe("join");
		expect(plan.nodes.get("join")?.receive).toBe("and");
		expect(plan.nodes.get("merge")?.receive).toBe("xor");
		const unnamed = { ...graph, edges: graph.edges.map(({ input_name: ignoredName, ...edge }) => edge) };
		expect(await reported(unnamed)).toEqual([]);
		expect(graphExecutionPlan(unnamed).sections.byFork.get("fork")?.joinId).toBe("join");
	});

	it("finds the branches between a TypeScriptNode fork and the TypeScriptNode where they end", async () => {
		const graph = threeBranches();
		const structure = parallelStructure(graph);
		expect(structure.diagnostics).toEqual([]);
		expect(structure.sections).toHaveLength(1);
		const [section] = structure.sections;
		expect(section?.forkId).toBe("fork");
		expect(section?.joinId).toBe("join");
		expect(section?.branches.map((branch) => [branch.name, branch.entryNodeId, branch.exitNodeId, [...branch.nodeIds].sort()])).toEqual([
			["a", "message_a", "collect_a", ["collect_a", "message_a", "write_a"]],
			["b", "message_b", "collect_b", ["collect_b", "message_b", "write_b"]],
			["c", "message_c", "collect_c", ["collect_c", "message_c", "write_c"]],
		]);
		const result = await validateDraftGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
	});

	it("accepts review loops and DecisionNodes inside branches, and a loop around the section for batches", async () => {
		const graph = reviewLoopsInBatches();
		expect(codes(graph)).toEqual([]);
		expect(parallelStructure(graph).sections[0]?.branches.map((branch) => branch.name)).toEqual(["a", "b"]);
		const result = await validateDraftGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.diagnostics.filter((item) => item.severity === "error")).toEqual([]);
	});

	it("accepts different Teammates in different branches", () => {
		expect(codes(threeBranches({ teammates: ["writer_a", "writer_b"] }))).toEqual([]);
	});

	it("rejects branches that start from the StartNode, an AINode or a ShellNode", async () => {
		const fromStart = createGraphFixtureBuilder().start("start")
			.shellNode("a", { command: "echo a" }).shellNode("b", { command: "echo b" }).typeScriptNode("join", ts()).end("end")
			.edge("sa", "start", "a").edge("sb", "start", "b")
			.edge("ja", "a", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name }).edge("e", "join", "end")
			.build();
		expect(diagnostic(fromStart, "GRAPH_PARALLEL_FORK_KIND").message).toContain("put a TypeScriptNode after start");
		expect(parallelStructure(fromStart).sections).toEqual([]);
		const result = await validateDraftGraph({ draft: fromStart, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		expect(result.diagnostics.map((item) => item.code)).toContain("GRAPH_PARALLEL_FORK_KIND");

		for (const kind of ["AINode", "ShellNode"] as const) {
			const builder = createGraphFixtureBuilder().start("start");
			if (kind === "AINode") builder.aiNode("fork", write("Capture."));
			else builder.shellNode("fork", { command: "echo go" });
			const graph = builder
				.typeScriptNode("a", ts()).typeScriptNode("b", ts()).typeScriptNode("join", ts()).end("end")
				.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
				.edge("ja", "a", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name }).edge("e", "join", "end")
				.build();
			expect(diagnostic(graph, "GRAPH_PARALLEL_FORK_KIND").ref).toEqual({ graph_node_id: "fork" });
		}
	});

	it("rejects branches that end at a node other than a TypeScriptNode or go to an EndNode", () => {
		const atAINode = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a", ts()).typeScriptNode("b", ts()).aiNode("join", write("Combine.")).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("ja", "a", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name }).edge("e", "join", "end")
			.build();
		expect(diagnostic(atAINode, "GRAPH_PARALLEL_JOIN_KIND").ref).toEqual({ graph_node_id: "join" });

		const atEnd = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a", ts()).typeScriptNode("b", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("ea", "a", "end").edge("eb", "b", "end")
			.build();
		expect(parallelStructure(atEnd).diagnostics.map((item) => [item.code, item.ref])).toEqual([
			["GRAPH_PARALLEL_BRANCH_END", { edge_id: "ea" }],
			["GRAPH_PARALLEL_BRANCH_END", { edge_id: "eb" }],
		]);

		const twoEnds = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a", ts()).typeScriptNode("b", ts()).end("done", "Done").end("stopped", "Stopped")
			.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("ea", "a", "done").edge("eb", "b", "stopped")
			.build();
		expect(codes(twoEnds)).toEqual(["GRAPH_PARALLEL_BRANCH_END", "GRAPH_PARALLEL_BRANCH_END"]);
	});

	it("rejects a branch that jumps out, is entered from outside, goes back to the fork or ends the run", () => {
		const base = () => createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a1", ts()).decisionNode("ad", { code: `return "ok";` }).typeScriptNode("a2", ts())
			.typeScriptNode("b1", ts()).typeScriptNode("join", ts()).typeScriptNode("after", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a1").edge("fb", "fork", "b1")
			.edge("a1d", "a1", "ad").edge("ok", "ad", "a2", { condition: decisionCase("ok"), label: "ok" })
			.edge("ja", "a2", "join", { input_name: named("a").input_name }).edge("jb", "b1", "join", { input_name: named("b").input_name })
			.edge("ja2", "join", "after").edge("e", "after", "end");

		const jumpsOut = base().edge("out", "ad", "after", { condition: decisionCase("skip"), label: "skip" }).build();
		expect(diagnostic(jumpsOut, "GRAPH_PARALLEL_BRANCH_SHARED").ref).toEqual({ graph_node_id: "join" });

		const endsRun = base().edge("quit", "ad", "end", { condition: decisionCase("quit"), label: "quit" }).build();
		expect(diagnostic(endsRun, "GRAPH_PARALLEL_BRANCH_END").ref).toEqual({ edge_id: "quit" });

		const backToFork = base().edge("redo", "ad", "fork", { condition: decisionCase("redo"), label: "redo" }).build();
		expect(diagnostic(backToFork, "GRAPH_PARALLEL_BRANCH_LEAVES").message).toContain("back to fork");

		const entered = createGraphFixtureBuilder().start("start")
			.typeScriptNode("prepare", ts()).typeScriptNode("fork", ts()).typeScriptNode("a1", ts()).typeScriptNode("a2", ts())
			.typeScriptNode("b1", ts()).typeScriptNode("join", ts()).decisionNode("more", { code: `return "done";` }).end("end")
			.edge("s", "start", "prepare").edge("pf", "prepare", "fork")
			.edge("fa", "fork", "a1").edge("fb", "fork", "b1").edge("a12", "a1", "a2")
			.edge("ja", "a2", "join", { input_name: named("a").input_name }).edge("jb", "b1", "join", { input_name: named("b").input_name })
			.edge("jm", "join", "more")
			.edge("into", "more", "a2", { condition: decisionCase("retry_a"), label: "retry_a" })
			.edge("done", "more", "end", { condition: decisionCase("done"), label: "done" })
			.build();
		expect(diagnostic(entered, "GRAPH_PARALLEL_BRANCH_ENTERED").ref).toEqual({ edge_id: "into" });
	});

	it("rejects a node two branches share, a nested fork, a branch starting at a DecisionNode or going straight to the join", () => {
		const shared = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a", ts()).typeScriptNode("b", ts()).typeScriptNode("common", ts())
			.typeScriptNode("tail", ts()).typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("ac", "a", "common").edge("bc", "b", "common").edge("ct", "common", "tail")
			.edge("ja", "tail", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name })
			.edge("e", "join", "end")
			.build();
		expect(codes(shared)).toContain("GRAPH_PARALLEL_BRANCH_SHARED");

		const nested = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("inner", ts()).typeScriptNode("x", ts()).typeScriptNode("y", ts())
			.typeScriptNode("inner_join", ts()).typeScriptNode("b", ts()).typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "inner").edge("fb", "fork", "b")
			.edge("ix", "inner", "x").edge("iy", "inner", "y")
			.edge("xj", "x", "inner_join", { input_name: named("x").input_name }).edge("yj", "y", "inner_join", { input_name: named("y").input_name })
			.edge("ja", "inner_join", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name })
			.edge("e", "join", "end")
			.build();
		expect(diagnostic(nested, "GRAPH_PARALLEL_BRANCH_NESTED").ref).toEqual({ graph_node_id: "inner" });

		const decisionFirst = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).decisionNode("choose", { code: `return "x";` }).typeScriptNode("x", ts())
			.typeScriptNode("b", ts()).typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "choose").edge("fb", "fork", "b")
			.edge("cx", "choose", "x", { condition: decisionCase("x"), label: "x" })
			.edge("ja", "x", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name })
			.edge("e", "join", "end")
			.build();
		expect(diagnostic(decisionFirst, "GRAPH_PARALLEL_BRANCH_START").ref).toEqual({ graph_node_id: "choose" });

		const straight = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a", ts()).typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fj", "fork", "join", { input_name: named("direct").input_name })
			.edge("ja", "a", "join", { input_name: named("a").input_name }).edge("e", "join", "end")
			.build();
		expect(diagnostic(straight, "GRAPH_PARALLEL_BRANCH_START").ref).toEqual({ edge_id: "fj" });
	});

	it("rejects two exits from one branch and accepts an input named by its source", () => {
		const twoExits = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a1", ts()).typeScriptNode("a2", ts()).typeScriptNode("b", ts())
			.typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a1").edge("fb", "fork", "b").edge("a12", "a1", "a2")
			.edge("ja1", "a1", "join", { input_name: named("a_first").input_name }).edge("ja2", "a2", "join", { input_name: named("a_second").input_name })
			.edge("jb", "b", "join", { input_name: named("b").input_name }).edge("e", "join", "end")
			.build();
		expect(diagnostic(twoExits, "GRAPH_PARALLEL_BRANCH_EXIT").ref).toEqual({ graph_node_id: "a1" });

		const controlExit = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("a", ts()).typeScriptNode("b", ts()).typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("ja", "a", "join").edge("jb", "b", "join", { input_name: named("b").input_name }).edge("e", "join", "end")
			.build();
		expect(codes(controlExit)).toEqual([]);
		expect(parallelStructure(controlExit).sections[0]?.branches.map(branch => branch.name)).toEqual(["a", "b"]);
	});

	it("rejects one Teammate in two branches", () => {
		const found = diagnostic(threeBranches({ teammates: ["writer", undefined, "writer"] }), "GRAPH_PARALLEL_TEAMMATE_SHARED");
		expect(found.ref).toEqual({ teammate_id: "writer" });
		expect(found.details).toEqual({ nodes: ["write_a", "write_c"] });
	});
});

/** fork → branches → join → end, with the edges each case adds. */
const section = () => createGraphFixtureBuilder().start("start").typeScriptNode("fork", ts()).typeScriptNode("join", ts()).end("end")
	.edge("s", "start", "fork").edge("e", "join", "end");

async function reported(draft: DraftGraph) {
	const result = await validateDraftGraph({ draft, actor, projectRoot: process.cwd() });
	return result.diagnostics.filter((item) => item.severity === "error");
}

describe("A misdrawn parallel section", () => {
	it("first names a branch with two ways into the join, without calling its step a nested fork", async () => {
		const found = await reported(section()
			.typeScriptNode("a1", ts()).typeScriptNode("a2", ts()).typeScriptNode("b1", ts())
			.edge("fa", "fork", "a1").edge("fb", "fork", "b1").edge("a12", "a1", "a2")
			.edge("ja1", "a1", "join", { input_name: named("a").input_name }).edge("ja2", "a2", "join", { input_name: named("a2").input_name }).edge("jb", "b1", "join", { input_name: named("b").input_name }).build());
		expect(found[0]?.code).toBe("GRAPH_PARALLEL_BRANCH_EXIT");
		expect(found[0]?.message).toContain("reaches join by 2 edges (ja1, ja2)");
		expect(found.map((item) => item.code)).not.toContain("GRAPH_PARALLEL_BRANCH_NESTED");
		expect(found.map(item => item.code)).not.toContain("GRAPH_MIXED_OUTGOING_EDGE_KIND");
	});

	it("names the edges that bring each branch into a shared node, and nothing about \"0 edges\"", async () => {
		const found = await reported(section()
			.typeScriptNode("a", ts()).typeScriptNode("b", ts()).typeScriptNode("common", ts())
			.edge("fa", "fork", "a").edge("fb", "fork", "b").edge("ac", "a", "common").edge("bc", "b", "common")
			.edge("jb", "b", "join", { input_name: named("b").input_name }).edge("jc", "common", "join", { input_name: named("a").input_name }).build());
		expect(found[0]?.code).toBe("GRAPH_PARALLEL_BRANCH_SHARED");
		expect(found[0]?.message).toContain("the branch starting at a by ac; the branch starting at b by bc");
		expect(found[0]?.details).toMatchObject({ edges_by_branch: { a: ["ac"], b: ["bc"] } });
		expect(found.map((item) => item.code)).not.toContain("GRAPH_PARALLEL_BRANCH_NESTED");
		expect(found.some((item) => item.message.includes("by 0 edges"))).toBe(false);
		expect(found.map(item => item.code)).not.toContain("GRAPH_CONTROL_FAN_IN_AMBIGUOUS");
	});

	it("points at an edge copied from one branch into another", async () => {
		const found = await reported(section()
			.typeScriptNode("a1", ts()).typeScriptNode("a2", ts()).typeScriptNode("b1", ts()).typeScriptNode("b2", ts())
			.edge("fa", "fork", "a1").edge("fb", "fork", "b1").edge("a12", "a1", "a2").edge("b12", "b1", "b2").edge("oops", "b1", "a2")
			.edge("ja", "a2", "join", { input_name: named("a").input_name }).edge("jb", "b2", "join", { input_name: named("b").input_name }).build());
		expect(found.map((item) => item.code)).toEqual(["GRAPH_PARALLEL_BRANCH_SHARED"]);
		expect(found[0]?.message).toContain("the branch starting at b1 by oops");
	});

	it("puts a branch that jumps back to the fork before the loop error it causes", async () => {
		const found = await reported(section()
			.typeScriptNode("a1", ts()).typeScriptNode("b1", ts()).decisionNode("check", { code: 'return "done";' }).typeScriptNode("b2", ts())
			.edge("fa", "fork", "a1").edge("fb", "fork", "b1").edge("bc", "b1", "check")
			.edge("redo", "check", "fork", { condition: decisionCase("redo"), label: "redo" }).edge("ok", "check", "b2", { condition: decisionCase("done"), label: "done" })
			.edge("ja", "a1", "join", { input_name: named("a").input_name }).edge("jb", "b2", "join", { input_name: named("b").input_name }).build());
		expect(found.map((item) => item.code)).toEqual(["GRAPH_PARALLEL_BRANCH_LEAVES", "GRAPH_LOOP_EXIT_INVALID"]);
		expect(found[0]?.message).toContain("Edge redo goes from check");
		expect(found[1]?.message).toContain("probably follows from GRAPH_PARALLEL_BRANCH_LEAVES at edge redo");
	});

	it("reports a step after Start that goes nowhere as a dead end, not as branches meeting at the next step", async () => {
		const found = await reported(createGraphFixtureBuilder().start("start").typeScriptNode("work", ts()).typeScriptNode("stuck", ts()).end("end")
			.edge("s1", "start", "work").edge("s2", "start", "stuck").edge("we", "work", "end").build());
		expect(found.map((item) => item.code)).toEqual(["GRAPH_FLOW_DEAD_END", "GRAPH_PARALLEL_FORK_KIND"]);
	});

	it("rejects a branch that ends the run before the other branches meet", () => {
		const draft = section()
			.typeScriptNode("a", ts()).typeScriptNode("b", ts()).typeScriptNode("c", ts())
			.edge("fa", "fork", "a").edge("fb", "fork", "b").edge("fc", "fork", "c")
			.edge("ja", "a", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name }).edge("ce", "c", "end").build();
		const found = diagnostic(draft, "GRAPH_PARALLEL_BRANCH_END");
		expect(found.ref).toEqual({ edge_id: "ce" });
		expect(found.message).toContain("to EndNode end");
	});

	it("reports branches that never meet, and a join fed from outside the branches", () => {
		const neverMeet = createGraphFixtureBuilder().start("start").typeScriptNode("fork", ts())
			.typeScriptNode("a", ts()).typeScriptNode("a2", ts()).typeScriptNode("b", ts()).typeScriptNode("b2", ts()).end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("aa", "a", "a2").edge("aa2", "a2", "a").edge("bb", "b", "b2").edge("bb2", "b2", "b").build();
		expect(diagnostic(neverMeet, "GRAPH_PARALLEL_NO_JOIN").ref).toEqual({ graph_node_id: "fork" });

		const sideInput = createGraphFixtureBuilder().start("start").decisionNode("pick", { code: 'return "par";' })
			.typeScriptNode("fork", ts()).typeScriptNode("side", ts())
			.typeScriptNode("a", ts()).typeScriptNode("b", ts()).typeScriptNode("join", ts()).end("end")
			.edge("s", "start", "pick")
			.edge("p1", "pick", "fork", { condition: decisionCase("par"), label: "par" }).edge("p2", "pick", "side", { condition: decisionCase("side"), label: "side" })
			.edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("ja", "a", "join", { input_name: named("a").input_name }).edge("jb", "b", "join", { input_name: named("b").input_name }).edge("sj", "side", "join", { input_name: named("side").input_name })
			.edge("e", "join", "end").build();
		expect(diagnostic(sideInput, "GRAPH_PARALLEL_JOIN_INPUT").ref).toEqual({ edge_id: "sj" });
	});
});

describe("A parallel section inside a loop", () => {
	it("lets two Decisions, before and after it, send their stops to one asking step", async () => {
		// research lanes → gate (blocked → ask) → write → audit gate (gaps → back to the fork, ask, pass).
		const draft = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", ts()).typeScriptNode("lane_a", ts()).typeScriptNode("lane_b", ts()).typeScriptNode("join", ts())
			.decisionNode("gate", { code: 'return "write";' }).aiNode("write", write("Write the report."))
			.decisionNode("audit", { code: 'return "pass";' }).typeScriptNode("stop", ts()).aiNode("ask", write("Ask the user."))
			.end("done", "Done").end("stopped", "Stopped")
			.edge("s", "start", "fork").edge("fa", "fork", "lane_a").edge("fb", "fork", "lane_b")
			.edge("ja", "lane_a", "join", { input_name: named("a").input_name }).edge("jb", "lane_b", "join", { input_name: named("b").input_name })
			.edge("jg", "join", "gate")
			.edge("blocked", "gate", "stop", { condition: decisionCase("blocked"), label: "stop" }).edge("go", "gate", "write", { condition: decisionCase("write"), label: "write" })
			.edge("wa", "write", "audit")
			.edge("gaps", "audit", "fork", { condition: decisionCase("gaps"), label: "gaps" }).edge("pass", "audit", "done", { condition: decisionCase("pass"), label: "pass" })
			.edge("give_up", "audit", "stop", { condition: decisionCase("ask"), label: "ask" })
			.edge("sa", "stop", "ask", { input_name: message.input_name }).edge("ae", "ask", "stopped").build();
		expect(await reported(draft)).toEqual([]);
	});
});

