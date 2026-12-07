import { describe, expect, it } from "vitest";
import { runnableNodesFromRuns } from "../../../../../execution/flowRuns/flowFrontier";
import { graphFlowShape } from "../../../../../graph";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";

/** A branch's first step: it hands on its share of the fork's result (a string here). */
const take = { code: `return typeof ctx.handoff === "string" ? ctx.handoff : JSON.stringify(ctx.handoff);` };

/** fork → each owner takes its share → one Decision per owner → work or skip → each owner's done marker → join by Data edges. */
function ownerJoinGraph(workA: boolean, workB: boolean, joinListedEarly = false) {
	return joinFirst(joinListedEarly, createGraphFixtureBuilder().start("start")
		.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
		.typeScriptNode("takeA", take).typeScriptNode("takeB", take)
		.decisionNode("decA", { code: `return "${workA ? "work" : "skip"}";` })
		.typeScriptNode("workA", { code: `return "worked A";` })
		.typeScriptNode("doneA", { code: `return "A:" + (ctx.handoffText ?? "");` })
		.decisionNode("decB", { code: `return "${workB ? "work" : "skip"}";` })
		.typeScriptNode("workB", { code: `return "worked B";` })
		.typeScriptNode("doneB", { code: `return "B:" + (ctx.handoffText ?? "");` })
		.typeScriptNode("join", { code: `return [String(ctx.inputs.a?.text ?? "MISSING_A"), String(ctx.inputs.b?.text ?? "MISSING_B")].join("|");` })
		.end("end")
		.edge("s", "start", "fork")
		.edge("fa", "fork", "takeA").edge("ta", "takeA", "decA").edge("fb", "fork", "takeB").edge("tb", "takeB", "decB")
		.edge("aw", "decA", "workA", { condition: { kind: "decision_case", value: "work" }, label: "work" })
		.edge("as", "decA", "doneA", { condition: { kind: "decision_case", value: "skip" }, label: "skip" })
		.edge("awd", "workA", "doneA")
		.edge("bw", "decB", "workB", { condition: { kind: "decision_case", value: "work" }, label: "work" })
		.edge("bs", "decB", "doneB", { condition: { kind: "decision_case", value: "skip" }, label: "skip" })
		.edge("bwd", "workB", "doneB")
		.edge("ja", "doneA", "join", { input_name: "a" })
		.edge("jb", "doneB", "join", { input_name: "b" })
		.edge("e", "join", "end")
		.build());
}

/** Optionally list the join before owner B's Decision: the join still waits for both owners. */
function joinFirst<T extends { nodes: { graph_node_id: string }[] }>(early: boolean, draft: T): T {
	if (!early) return draft;
	const join = draft.nodes.find((node) => node.graph_node_id === "join");
	if (!join) throw new Error("Missing join");
	draft.nodes = draft.nodes.filter((node) => node !== join);
	draft.nodes.splice(draft.nodes.findIndex((node) => node.graph_node_id === "decB"), 0, join);
	return draft;
}

const cases = [[true, true], [true, false], [false, true], [false, false]] as const;

async function expectJoinWaits(a: boolean, b: boolean, joinListedEarly: boolean) {
		const f = await redesignFixture(ownerJoinGraph(a, b, joinListedEarly));
		try {
			const flowRunId = await f.run();
			const order = (f.db.sqlite.prepare("SELECT graph_node_id FROM node_runs WHERE flow_run_id=? ORDER BY rowid").all(flowRunId) as { graph_node_id: string }[]).map((row) => row.graph_node_id);
			const join = f.db.sqlite.prepare("SELECT r.text_body, r.json_body FROM node_results r JOIN node_runs n ON n.node_run_id=r.node_run_id WHERE n.graph_node_id='join' AND n.flow_run_id=?").all(flowRunId);
			expect(JSON.stringify(join)).not.toContain("MISSING");
			// The join runs once, after both owners' done markers, whichever owner finished first.
			expect(order.filter((id) => id === "join")).toHaveLength(1);
			expect(order.indexOf("join")).toBeGreaterThan(Math.max(order.indexOf("doneA"), order.indexOf("doneB")));
		} finally {
			await f.services.agentRuntime.stop();
		}
}

describe("join after per-owner Decisions", () => {
	it.each(cases)("waits for both owners when nodes are listed in run order (A works %s, B works %s)", (a, b) => expectJoinWaits(a, b, false));
	// A branch whose Decision has not chosen yet still counts as coming, wherever the join is listed.
	it.each(cases)("waits for both owners when the join is listed first (A works %s, B works %s)", (a, b) => expectJoinWaits(a, b, true));
});

/** The same owner join inside a loop: round 1 A works and B skips, round 2 the reverse; the join must see both every round. */
function loopedOwnerJoinGraph(joinListedEarly = false) {
	return joinFirst(joinListedEarly, createGraphFixtureBuilder({ contract: { variables: [{ name: "round", type: "number", initial: 0 }], teammate_refs: [] } }).start("start")
		.typeScriptNode("fork", { code: `const r = (ctx.variables.get("round") ?? 0) + 1; ctx.variables.set("round", r); return JSON.stringify({ a: "round " + r, b: "round " + r });`, reads_variables: ["round"], writes_variables: ["round"] })
		.typeScriptNode("takeA", take).typeScriptNode("takeB", take)
		.decisionNode("decA", { code: `return (ctx.variables.get("round") ?? 1) === 1 ? "work" : "skip";`, reads_variables: ["round"] } as never)
		.typeScriptNode("workA", { code: `return "worked A";` })
		.typeScriptNode("doneA", { code: `return "A" + String(ctx.variables.get("round")) + ":" + (ctx.handoffText ?? "");`, reads_variables: ["round"] })
		.decisionNode("decB", { code: `return (ctx.variables.get("round") ?? 1) === 2 ? "work" : "skip";`, reads_variables: ["round"] } as never)
		.typeScriptNode("workB", { code: `return "worked B";` })
		.typeScriptNode("doneB", { code: `return "B" + String(ctx.variables.get("round")) + ":" + (ctx.handoffText ?? "");`, reads_variables: ["round"] })
		.typeScriptNode("join", { code: `return String(ctx.inputs.a?.text ?? "MISSING_A") + "|" + String(ctx.inputs.b?.text ?? "MISSING_B");` })
		.decisionNode("again", { code: `return (ctx.variables.get("round") ?? 0) < 2 ? "more" : "done";`, reads_variables: ["round"] } as never)
		.end("end")
		.edge("s", "start", "fork")
		.edge("fa", "fork", "takeA").edge("ta", "takeA", "decA").edge("fb", "fork", "takeB").edge("tb", "takeB", "decB")
		.edge("aw", "decA", "workA", { condition: { kind: "decision_case", value: "work" }, label: "work" })
		.edge("as", "decA", "doneA", { condition: { kind: "decision_case", value: "skip" }, label: "skip" })
		.edge("awd", "workA", "doneA")
		.edge("bw", "decB", "workB", { condition: { kind: "decision_case", value: "work" }, label: "work" })
		.edge("bs", "decB", "doneB", { condition: { kind: "decision_case", value: "skip" }, label: "skip" })
		.edge("bwd", "workB", "doneB")
		.edge("ja", "doneA", "join", { input_name: "a" })
		.edge("jb", "doneB", "join", { input_name: "b" })
		.edge("j", "join", "again")
		.edge("more", "again", "fork", { condition: { kind: "decision_case", value: "more" }, label: "more" })
		.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
		.build());
}

async function expectRoundJoins(joinListedEarly: boolean) {
		const f = await redesignFixture(loopedOwnerJoinGraph(joinListedEarly));
		try {
			const flowRunId = await f.run();
			const order = (f.db.sqlite.prepare("SELECT graph_node_id FROM node_runs WHERE flow_run_id=? ORDER BY rowid").all(flowRunId) as { graph_node_id: string }[]).map((row) => row.graph_node_id);
			const joins = f.db.sqlite.prepare("SELECT r.text_body FROM node_results r JOIN node_runs n ON n.node_run_id=r.node_run_id WHERE n.graph_node_id='join' AND n.flow_run_id=? ORDER BY n.rowid").all(flowRunId) as { text_body: string }[];
			// A skipped owner's Decision passes its share of the fork's result on; each round joins that round's two results.
			expect(joins.map((row) => row.text_body)).toEqual(["A1:worked A|B1:round 1", "A2:round 2|B2:worked B"]);
			expect(order.filter((id) => id === "join")).toHaveLength(2);
		} finally {
			await f.services.agentRuntime.stop();
		}
}

describe("looped join after per-owner Decisions", () => {
	it("joins this round's results of both owners in every round", () => expectRoundJoins(false));
	// Listed first, the join still pairs only this round's results, never one owner's older result.
	it("joins this round's results when the join is listed first", () => expectRoundJoins(true));
});

/** A join whose second branch reaches its Decision only after a slower AINode: the order a plan or contract loop has. */
function slowBranchJoinGraph() {
	return createGraphFixtureBuilder().start("start")
		.typeScriptNode("fork", { code: `return JSON.stringify({ design: "go", contract: "go" });` })
		.aiNode("design", { context_mode: "fresh", initial_prompt: "Write the design." })
		.aiNode("contract", { context_mode: "fresh", initial_prompt: "Write the contract." })
		.decisionNode("accepted", { code: `return "pass";` })
		.typeScriptNode("ready", { code: `return "contract accepted";` })
		.typeScriptNode("join", { code: `return String(ctx.inputs.design?.text ?? "MISSING_DESIGN") + "|" + String(ctx.inputs.contract?.text ?? "MISSING_CONTRACT");` })
		.end("end")
		.edge("s", "start", "fork").edge("sd", "fork", "design").edge("sc", "fork", "contract")
		.edge("ca", "contract", "accepted")
		.edge("ap", "accepted", "ready", { condition: { kind: "decision_case", value: "pass" }, label: "pass" })
		.edge("jd", "design", "join", { input_name: "design" })
		.edge("jc", "ready", "join", { input_name: "contract" })
		.edge("e", "join", "end")
		.build();
}

/** Owners as AINodes in a loop, listed in run order with every Decision and message before the work. */
function askingOwnerLoopGraph() {
	return createGraphFixtureBuilder({ contract: { variables: [{ name: "round", type: "number", initial: 0 }], teammate_refs: [] } }).start("start")
		.typeScriptNode("fork", { code: `const r = (ctx.variables.get("round") ?? 0) + 1; ctx.variables.set("round", r); return JSON.stringify({ a: "round " + r, b: "round " + r });`, reads_variables: ["round"], writes_variables: ["round"] })
		.typeScriptNode("takeA", take).typeScriptNode("takeB", take)
		.decisionNode("decA", { code: `return "work";` })
		.decisionNode("decB", { code: `return (ctx.variables.get("round") ?? 1) === 1 ? "work" : "skip";`, reads_variables: ["round"] } as never)
		.typeScriptNode("messageA", { code: `return "Owner A, work on round " + String(ctx.variables.get("round")) + ".";`, reads_variables: ["round"] })
		.typeScriptNode("messageB", { code: `return "Owner B, work on round " + String(ctx.variables.get("round")) + ".";`, reads_variables: ["round"] })
		.aiNode("workA", { context_mode: "fresh", initial_prompt: "Do owner A's work." })
		.aiNode("workB", { context_mode: "fresh", initial_prompt: "Do owner B's work." })
		.typeScriptNode("doneA", { code: `return "A" + String(ctx.variables.get("round")) + ":" + (ctx.handoffText ?? "");`, reads_variables: ["round"] })
		.typeScriptNode("doneB", { code: `return "B" + String(ctx.variables.get("round")) + ":" + (ctx.handoffText ?? "");`, reads_variables: ["round"] })
		.typeScriptNode("join", { code: `return String(ctx.inputs.a?.text ?? "MISSING_A") + "|" + String(ctx.inputs.b?.text ?? "MISSING_B");` })
		.decisionNode("again", { code: `return (ctx.variables.get("round") ?? 0) < 2 ? "more" : "done";`, reads_variables: ["round"] } as never)
		.end("end")
		.edge("s", "start", "fork")
		.edge("fa", "fork", "takeA").edge("ta", "takeA", "decA").edge("fb", "fork", "takeB").edge("tb", "takeB", "decB")
		.edge("aw", "decA", "messageA", { condition: { kind: "decision_case", value: "work" }, label: "work" })
		.edge("bw", "decB", "messageB", { condition: { kind: "decision_case", value: "work" }, label: "work" })
		.edge("bs", "decB", "doneB", { condition: { kind: "decision_case", value: "skip" }, label: "skip" })
		.edge("ma", "messageA", "workA", { input_name: "message" })
		.edge("mb", "messageB", "workB", { input_name: "message" })
		.edge("awd", "workA", "doneA")
		.edge("bwd", "workB", "doneB")
		.edge("ja", "doneA", "join", { input_name: "a" })
		.edge("jb", "doneB", "join", { input_name: "b" })
		.edge("j", "join", "again")
		.edge("more", "again", "fork", { condition: { kind: "decision_case", value: "more" }, label: "more" })
		.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
		.build();
}

function joinTexts(f: Awaited<ReturnType<typeof redesignFixture>>, flowRunId: string) {
	return (f.db.sqlite.prepare("SELECT r.text_body FROM node_results r JOIN node_runs n ON n.node_run_id=r.node_run_id WHERE n.graph_node_id='join' AND n.flow_run_id=? ORDER BY n.rowid").all(flowRunId) as { text_body: string }[]).map((row) => row.text_body);
}

describe("join while a branch is slower or waits for the user", () => {
	it("waits for a slower branch whose Decision runs after the faster branch finished", async () => {
		const f = await redesignFixture(slowBranchJoinGraph(), async (request) => {
			if (!requestText(request).includes("Write the contract.")) return "design v1";
			await new Promise((resolve) => setTimeout(resolve, 300));
			return "contract v1";
		});
		try {
			expect(joinTexts(f, await f.run())).toEqual(["design v1|contract accepted"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	// While one branch waits for the user, the other branches go on, but a join whose input lies behind the waiting
	// branch's Decision (first round) or behind its waiting AINode (later rounds) waits for that branch.
	it("does not join while the contract branch waits for the user before its Decision", async () => {
		const f = await redesignFixture(slowBranchJoinGraph(), (request) =>
			requestText(request).includes("Write the contract.") ? { plain_text: "Which API style do you want?" } : "design v1");
		try {
			const started = await f.start();
			await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
			expect(joinTexts(f, started.flowRunId)).toEqual([]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("does not join a later round while one owner waits for the user", async () => {
		const f = await redesignFixture(askingOwnerLoopGraph(), (request) => {
			const text = requestText(request);
			if (text.includes("Owner A, work on round 2.")) return { plain_text: "Owner A needs a decision before finishing round 2." };
			return text.includes("Owner A") ? "worked A" : "worked B";
		});
		try {
			const started = await f.start();
			await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
			expect(joinTexts(f, started.flowRunId)).toEqual(["A1:worked A|B1:worked B"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});

/** Two branches in parallel, each with its own review loop: A needs a second round, B passes at once. */
function parallelReviewLoopGraph() {
	return createGraphFixtureBuilder({ contract: { variables: [{ name: "roundA", type: "number", initial: 0 }], teammate_refs: [] } }).start("start")
		.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
		.typeScriptNode("messageA", { code: `const r = (ctx.variables.get("roundA") ?? 0) + 1; ctx.variables.set("roundA", r); return "Owner A, round " + r + ".";`, reads_variables: ["roundA"], writes_variables: ["roundA"] })
		.aiNode("workA", { context_mode: "fresh", initial_prompt: "Do owner A's work." })
		.decisionNode("reviewA", { code: `return (ctx.variables.get("roundA") ?? 0) < 2 ? "revise" : "pass";`, reads_variables: ["roundA"] } as never)
		.typeScriptNode("doneA", { code: `return "A:" + (ctx.handoffText ?? "");` })
		.typeScriptNode("messageB", { code: `return "Owner B, round 1.";` })
		.aiNode("workB", { context_mode: "fresh", initial_prompt: "Do owner B's work." })
		.decisionNode("reviewB", { code: `return "pass";` })
		.typeScriptNode("doneB", { code: `return "B:" + (ctx.handoffText ?? "");` })
		.typeScriptNode("join", { code: `return String(ctx.inputs.a?.text ?? "MISSING_A") + "|" + String(ctx.inputs.b?.text ?? "MISSING_B");` })
		.end("end")
		.edge("s", "start", "fork")
		.edge("fa", "fork", "messageA").edge("ma", "messageA", "workA", { input_name: "message" })
		.edge("wa", "workA", "reviewA")
		.edge("ra", "reviewA", "messageA", { condition: { kind: "decision_case", value: "revise" }, label: "revise" })
		.edge("pa", "reviewA", "doneA", { condition: { kind: "decision_case", value: "pass" }, label: "pass" })
		.edge("fb", "fork", "messageB").edge("mb", "messageB", "workB", { input_name: "message" })
		.edge("wb", "workB", "reviewB")
		.edge("pb", "reviewB", "doneB", { condition: { kind: "decision_case", value: "pass" }, label: "pass" })
		.edge("ja", "doneA", "join", { input_name: "a" })
		.edge("jb", "doneB", "join", { input_name: "b" })
		.edge("e", "join", "end")
		.build();
}

describe("parallel branches with their own review loops", () => {
	it("joins once, after the branch that needed a second round finished it", async () => {
		const f = await redesignFixture(parallelReviewLoopGraph(), (request) => {
			const text = requestText(request);
			if (text.includes("Owner A, round 2.")) return "A second draft";
			return text.includes("Owner A") ? "A first draft" : "B draft";
		});
		try {
			expect(joinTexts(f, await f.run())).toEqual(["A:A second draft|B:B draft"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});

describe("a Graph saved before the block structure was checked", () => {
	it("rejects an invalid structure without falling back to an earlier join rule", () => {
		// A second root feeds a join inside a loop: it never runs again, so the new rule would wait forever.
		const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });
		const ts = { code: `return "ok";` };
		const graph = createGraphFixtureBuilder().start("start").typeScriptNode("r", ts).typeScriptNode("h", ts).typeScriptNode("fork", ts)
			.typeScriptNode("a", ts).typeScriptNode("b", ts).typeScriptNode("j", ts).decisionNode("d", { code: `return "done";` }).end("end")
			.edge("s", "start", "h").edge("hf", "h", "fork").edge("fa", "fork", "a").edge("fb", "fork", "b")
			.edge("aj", "a", "j", { input_name: named("a").input_name }).edge("bj", "b", "j", { input_name: named("b").input_name }).edge("rj", "r", "j", { input_name: named("r").input_name })
			.edge("jd", "j", "d").edge("again", "d", "h", { condition: { kind: "decision_case", value: "again" }, label: "again" })
			.edge("done", "d", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
			.build();
		let seq = 0;
		const run = (id: string, attempt = 1, json?: unknown) => ({ node_run_id: `r_${id}_${attempt}`, flow_run_id: "f", graph_node_id: id, attempt, status: "succeeded",
			ready_event_seq: ++seq, terminal_event_seq: ++seq, value_kind: json ? "json" : "text", json_body: json ? JSON.stringify(json) : null });
		const runs = [run("start"), run("r"), run("h"), run("fork"), run("a"), run("b"), run("j"), run("d", 1, { selected_edge_id: "again" }),
			run("h", 2), run("fork", 2), run("a", 2), run("b", 2)];
		expect(graphFlowShape(graph as never).diagnostics.map((item) => item.code)).toContain("GRAPH_FLOW_UNREACHABLE");
		expect(() => runnableNodesFromRuns(graph as never, runs as never)).toThrow("graph_execution_plan_invalid");
	});
});
