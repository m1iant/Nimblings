import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import type { ModelToolCall } from "../../../../../model";
import { createForegroundRealShellToolHandlers } from "../../../../../tools";
import { joinArrivals, readJoinArrivals } from "../../../../../execution";
import { testTime } from "../../../../support/common/testTime";

const named = (inputName: string) => ({ mode: "node_result" as const, input_name: inputName });
const decisionCase = (value: string) => ({ kind: "decision_case" as const, value });
/** The join's view of every branch: status, text and error. */
const collect = {
	code: `return JSON.stringify(Object.fromEntries(Object.entries(ctx.inputs).sort(([a], [b]) => a.localeCompare(b)).map(([name, input]) => [name, { status: input.status, text: input.text, error: input.error?.message ?? null }])));`,
};

type Fixture = Awaited<ReturnType<typeof redesignFixture>>;

function rows<T>(f: Fixture, sql: string, ...params: unknown[]): T[] {
	return f.db.sqlite.prepare(sql).all(...(params as never[])) as T[];
}

function nodeRuns(f: Fixture, flowRunId: string, graphNodeId: string) {
	return rows<{ status: string; started_at: string | null; terminal_at: string | null; error_json: string | null }>(
		f,
		"SELECT status, started_at, terminal_at, error_json FROM node_runs WHERE flow_run_id=? AND graph_node_id=? ORDER BY attempt",
		flowRunId,
		graphNodeId,
	);
}

function results(f: Fixture, flowRunId: string, graphNodeId: string): string[] {
	return rows<{ text_body: string | null; json_body: string | null }>(
		f,
		"SELECT r.text_body, r.json_body FROM node_results r JOIN node_runs n ON n.node_run_id=r.node_run_id WHERE n.flow_run_id=? AND n.graph_node_id=? ORDER BY n.attempt",
		flowRunId,
		graphNodeId,
	).map((row) => row.text_body ?? row.json_body ?? "");
}

async function settle(f: Fixture): Promise<{ flowRunId: string; status: string | undefined }> {
	const started = await f.start();
	const drained = await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
	await f.services.agentRuntime.waitForIdle();
	return { flowRunId: started.flowRunId, status: drained.terminalStatus };
}

/** fork → one TypeScriptNode per branch → join. */
function echoBranches(forkSource: string) {
	const builder = createGraphFixtureBuilder().start("start").typeScriptNode("fork", { code: forkSource });
	for (const name of ["a", "b", "c"]) {
		builder
			.typeScriptNode(`take_${name}`, { code: `return JSON.stringify({ share: ctx.handoff, text: ctx.handoffText });` })
			.edge(`f_${name}`, "fork", `take_${name}`)
			.edge(`j_${name}`, `take_${name}`, "join", { input_name: named(name).input_name });
	}
	return builder.typeScriptNode("join", collect).end("end").edge("s", "start", "fork").edge("e", "join", "end").build();
}

describe("Parallel branches", () => {
	it("hands every branch its share of the fork's result and leaves out a branch without one", async () => {
		const f = await redesignFixture(echoBranches(`return JSON.stringify({ a: "task A", b: { id: 2, title: "B" }, c: null });`));
		try {
			const flowRunId = await f.run();
			expect(JSON.parse(results(f, flowRunId, "take_a")[0] ?? "")).toEqual({ share: "task A", text: "task A" });
			expect(JSON.parse(results(f, flowRunId, "take_b")[0] ?? "")).toEqual({ share: { id: 2, title: "B" }, text: `{"id":2,"title":"B"}` });
			expect(nodeRuns(f, flowRunId, "take_c")).toEqual([]);
			const joined = JSON.parse(results(f, flowRunId, "join")[0] ?? "");
			expect(joined.a.status).toBe("succeeded");
			expect(joined.b.status).toBe("succeeded");
			expect(joined.c).toEqual({ status: "skipped", text: "", error: null });
			// The fork's result is stored as the shares it returned.
			expect(rows(f, "SELECT r.value_kind, r.json_body FROM node_results r JOIN node_runs n ON n.node_run_id=r.node_run_id WHERE n.graph_node_id='fork'"))
				.toEqual([{ value_kind: "json", json_body: JSON.stringify({ a: "task A", b: { id: 2, title: "B" }, c: null }) }]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("stops at the fork when it does not return an object of shares by branch name", async () => {
		for (const [source, expected] of [
			[`return "go";`, "It returned text that is not JSON."],
			[`return JSON.stringify(["a", "b", "c"]);`, "It returned an array."],
			[`return JSON.stringify({ a: 1, d: 2 });`, "entries for branches that do not exist: d"],
		] as const) {
			const f = await redesignFixture(echoBranches(source));
			try {
				const { flowRunId: flowRunId, status } = await settle(f);
				expect(status).toBe("failed");
				const [fork] = nodeRuns(f, flowRunId, "fork");
				expect(fork?.status).toBe("failed");
				expect(fork?.error_json).toContain("PARALLEL_FORK_RESULT_INVALID");
				expect(fork?.error_json).toContain(expected);
				expect(nodeRuns(f, flowRunId, "take_a")).toEqual([]);
			} finally {
				await f.services.agentRuntime.stop();
			}
		}
	});

	it("ends only the failed branch: the others finish and the join reads the failure", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
			.typeScriptNode("ok_a", { code: `return "A ok";` })
			.typeScriptNode("bad_b", { code: `throw new Error("disk full");` })
			.typeScriptNode("after_b", { code: `return "never";` })
			.typeScriptNode("join", collect)
			.end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "ok_a").edge("fb", "fork", "bad_b").edge("bb", "bad_b", "after_b")
			.edge("ja", "ok_a", "join", { input_name: named("a").input_name }).edge("jb", "after_b", "join", { input_name: named("b").input_name })
			.edge("e", "join", "end")
			.build();
		const f = await redesignFixture(graph);
		try {
			const flowRunId = await f.run();
			const joined = JSON.parse(results(f, flowRunId, "join")[0] ?? "");
			expect(joined.a).toEqual({ status: "succeeded", text: "A ok", error: null });
			expect(joined.b.status).toBe("failed");
			expect(joined.b.error).toContain("disk full");
			expect(nodeRuns(f, flowRunId, "after_b")).toEqual([]);
			expect(nodeRuns(f, flowRunId, "bad_b").map((run) => run.status)).toEqual(["failed"]);
			// Once the join has run the marks are gone: the join itself shows where the Run is.
			expect(readJoinArrivals(f.db, flowRunId, graph)).toEqual([]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("lets each branch go on as soon as its own step finishes, without waiting for a slower branch", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
			.aiNode("slow_a", { context_mode: "fresh", initial_prompt: "Slow work." })
			.typeScriptNode("done_a", { code: `return "A:" + ctx.handoffText;` })
			.aiNode("fast_b1", { context_mode: "fresh", initial_prompt: "Quick work." })
			.typeScriptNode("mid_b", { code: `return "next";` })
			.aiNode("fast_b2", { context_mode: "fresh", initial_prompt: "More quick work." })
			.typeScriptNode("done_b", { code: `return "B:" + ctx.handoffText;` })
			.typeScriptNode("join", collect)
			.end("end")
			.edge("s", "start", "fork")
			.edge("fa", "fork", "slow_a").edge("ad", "slow_a", "done_a")
			.edge("fb", "fork", "fast_b1").edge("b1m", "fast_b1", "mid_b")
			.edge("mb2", "mid_b", "fast_b2", { input_name: named("message").input_name }).edge("b2d", "fast_b2", "done_b")
			.edge("ja", "done_a", "join", { input_name: named("a").input_name }).edge("jb", "done_b", "join", { input_name: named("b").input_name })
			.edge("e", "join", "end")
			.build();
		let f!: Fixture;
		let gateTimedOut = false;
		let arrivalsWhileAWorks: ReturnType<typeof readJoinArrivals> | undefined;
		const b2Done = () => (f.db.sqlite.prepare("SELECT 1 FROM node_runs WHERE graph_node_id='done_b' AND status='succeeded'").get() ?? null) !== null;
		f = await redesignFixture(graph, async (request) => {
			const node = request.provenance.graph_node_id ?? "";
			if (node === "slow_a") {
				// Branch A's step finishes only after branch B has gone two steps further on its own.
				const deadline = Date.now() + 4000;
				while (!b2Done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
				gateTimedOut = !b2Done();
				const running = f.db.sqlite.prepare("SELECT flow_run_id FROM node_runs WHERE graph_node_id='slow_a'").get() as { flow_run_id: string };
				arrivalsWhileAWorks = readJoinArrivals(f.db, running.flow_run_id, graph);
			}
			return `${node} done`;
		});
		try {
			const flowRunId = await f.run();
			expect(gateTimedOut).toBe(false);
			const finished = (node: string) => nodeRuns(f, flowRunId, node)[0]?.terminal_at ?? "";
			expect(finished("fast_b2") < finished("slow_a")).toBe(true);
			// Branch B waited at the join's door while A still worked; A is not marked before it delivers.
			expect(arrivalsWhileAWorks).toEqual([{ edge_id: "jb", join_node_id: "join", outcome: "succeeded" }]);
			expect(JSON.parse(results(f, flowRunId, "join")[0] ?? "").a.text).toBe("A:slow_a done");
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(15_000));

	it("runs ShellNodes of different branches at the same time", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
			.shellNode("sleep_a", { command: "sleep 1 && echo a" })
			.shellNode("sleep_b", { command: "sleep 1 && echo b" })
			.typeScriptNode("join", collect)
			.end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "sleep_a").edge("fb", "fork", "sleep_b")
			.edge("ja", "sleep_a", "join", { input_name: named("a").input_name }).edge("jb", "sleep_b", "join", { input_name: named("b").input_name })
			.edge("e", "join", "end")
			.build();
		const f = await redesignFixture(graph, undefined, { extraHandlers: createForegroundRealShellToolHandlers() });
		try {
			const flowRunId = await f.run();
			const [a] = nodeRuns(f, flowRunId, "sleep_a");
			const [b] = nodeRuns(f, flowRunId, "sleep_b");
			// Each sleeps a second; run together, each starts before the other ends.
			expect((a?.started_at ?? "") < (b?.terminal_at ?? "") && (b?.started_at ?? "") < (a?.terminal_at ?? "")).toBe(true);
			const joined = JSON.parse(results(f, flowRunId, "join")[0] ?? "");
			expect([joined.a.status, joined.b.status]).toEqual(["succeeded", "succeeded"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(15_000));

	it("runs one TypeScriptNode at a time, so branches keep their own keys of one variable", async () => {
		const names = ["a", "b", "c", "d", "e", "f"];
		const builder = createGraphFixtureBuilder({ contract: { variables: [{ name: "counts", type: "json", initial: {} }], teammate_refs: [] } })
			.start("start")
			.typeScriptNode("fork", { code: `return JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, name])));` })
			.edge("s", "start", "fork");
		for (const name of names) {
			builder
				.typeScriptNode(`count_${name}`, {
					code: `const counts: Record<string, number> = { ...((ctx.variables.get("counts") ?? {}) as Record<string, number>) }; counts[${JSON.stringify(name)}] = (counts[${JSON.stringify(name)}] ?? 0) + 1; ctx.variables.set("counts", counts); return String(counts[${JSON.stringify(name)}]);`,
					reads_variables: ["counts"],
					writes_variables: ["counts"],
				})
				.decisionNode(`check_${name}`, { code: `return Number(ctx.handoffText) < 5 ? "again" : "done";` })
				.typeScriptNode(`done_${name}`, { code: `return ctx.handoffText ?? "";` })
				.edge(`f_${name}`, "fork", `count_${name}`)
				.edge(`c_${name}`, `count_${name}`, `check_${name}`)
				.edge(`again_${name}`, `check_${name}`, `count_${name}`, { condition: decisionCase("again"), label: "again" })
				.edge(`ok_${name}`, `check_${name}`, `done_${name}`, { condition: decisionCase("done"), label: "done" })
				.edge(`j_${name}`, `done_${name}`, "join", { input_name: named(name).input_name });
		}
		const graph = builder.typeScriptNode("join", collect).end("end").edge("e", "join", "end").build();
		const f = await redesignFixture(graph);
		try {
			const flowRunId = await f.run();
			const stored = rows<{ value_json: string }>(f, "SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='counts'", flowRunId)[0];
			expect(JSON.parse(stored?.value_json ?? "{}")).toEqual(Object.fromEntries(names.map((name) => [name, 5])));
			const typeScript = rows<{ started_at: string; terminal_at: string }>(
				f,
				`SELECT started_at, terminal_at FROM node_runs WHERE flow_run_id=? AND (graph_node_id LIKE 'count_%' OR graph_node_id LIKE 'done_%' OR graph_node_id IN ('fork','join')) ORDER BY started_at, terminal_at`,
				flowRunId,
			);
			expect(typeScript).toHaveLength(2 + names.length * 6);
			for (const [at, run] of typeScript.entries()) {
				if (at > 0) expect(run.started_at >= (typeScript[at - 1]?.terminal_at ?? "")).toBe(true);
			}
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(30_000));

	it("runs a long list in batches by looping around the parallel part", async () => {
		const items = ["i1", "i2", "i3", "i4", "i5", "i6", "i7"];
		const builder = createGraphFixtureBuilder({ contract: { variables: [
			{ name: "items", type: "json", initial: items },
			{ name: "offset", type: "number", initial: 0 },
			{ name: "done", type: "json", initial: [] },
		], teammate_refs: [] } })
			.start("start")
			.typeScriptNode("fork", {
				code: `const items = (ctx.variables.get("items") ?? []) as string[]; const offset = ctx.variables.get("offset") ?? 0; ctx.variables.set("offset", offset + 3); return JSON.stringify({ a: items[offset] ?? null, b: items[offset + 1] ?? null, c: items[offset + 2] ?? null });`,
				reads_variables: ["items", "offset"],
				writes_variables: ["offset"],
			})
			.edge("s", "start", "fork");
		for (const name of ["a", "b", "c"]) {
			builder
				.typeScriptNode(`work_${name}`, { code: `return "did " + ctx.handoff;` })
				.edge(`f_${name}`, "fork", `work_${name}`)
				.edge(`j_${name}`, `work_${name}`, "join", { input_name: named(name).input_name });
		}
		const graph = builder
			.typeScriptNode("join", {
				code: `const done = [...((ctx.variables.get("done") ?? []) as string[])]; for (const name of ["a", "b", "c"]) if (ctx.inputs[name]?.status === "succeeded") done.push(ctx.inputs[name].text); ctx.variables.set("done", done); return ["a", "b", "c"].map((name) => ctx.inputs[name]?.status).join(",");`,
				reads_variables: ["done"],
				writes_variables: ["done"],
			})
			.decisionNode("more", { code: `return (ctx.variables.get("offset") ?? 0) < ((ctx.variables.get("items") ?? []) as string[]).length ? "more" : "over";`, reads_variables: ["offset", "items"] } as never)
			.end("end")
			.edge("jm", "join", "more")
			.edge("again", "more", "fork", { condition: decisionCase("more"), label: "more" })
			.edge("over", "more", "end", { condition: decisionCase("over"), label: "over" })
			.build();
		const f = await redesignFixture(graph);
		try {
			const flowRunId = await f.run();
			expect(results(f, flowRunId, "join")).toEqual([
				"succeeded,succeeded,succeeded",
				"succeeded,succeeded,succeeded",
				"succeeded,skipped,skipped",
			]);
			const done = rows<{ value_json: string }>(f, "SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='done'", flowRunId)[0];
			expect(JSON.parse(done?.value_json ?? "[]")).toEqual(items.map((item) => `did ${item}`));
			expect(["work_a", "work_b", "work_c"].map((node) => nodeRuns(f, flowRunId, node).length)).toEqual([3, 2, 2]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(30_000));
});

describe("Spawning from a Graph AINode", () => {
	it("keeps the spawn tool for an AINode that may only spawn Nimblings, and refuses a Teammate task from it", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("lead", { context_mode: "fresh", initial_prompt: "Lead the work." })
			.end("end").edge("s", "start", "lead").edge("e", "lead", "end")
			.build();
		const lead = graph.nodes.find((node) => node.graph_node_id === "lead");
		if (!lead) throw new Error("Missing lead");
		lead.ability_request = { id: "nimbling_only", agents: { agentKinds: { allow: ["nimbling"] } } };
		const f = await redesignFixture(graph, (ignoredRequest, ordinal) => ordinal === 1
			? { tool_call_id: "spawn_reviewer", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Review the work.", target: { kind: "teammate", teammate_id: "reviewer" } } }
			: "done");
		try {
			await f.run();
			const spawn = f.adapter.requests[0]?.tools?.find((tool) => tool.id === "tool:agent.spawn");
			expect(spawn).toBeDefined();
			// The schema is the default one whatever the node allows (no requested_kind any more); the call is refused.
			expect(JSON.stringify(spawn?.input_schema)).toContain('"teammate"');
			expect(JSON.stringify(spawn?.input_schema)).not.toContain("requested_kind");
			const answered = requestText(f.adapter.requests[1]);
			expect(answered).toContain("may only spawn Nimblings");
			expect(rows(f, "SELECT 1 FROM agent_spawns")).toEqual([]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});

/** fork → a: one AINode, b: one AINode → join. */
function twoAiBranches() {
	return createGraphFixtureBuilder().start("start")
		.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
		.aiNode("work_a", { context_mode: "fresh", initial_prompt: "Work A." })
		.aiNode("work_b", { context_mode: "fresh", initial_prompt: "Work B." })
		.typeScriptNode("join", collect)
		.end("end")
		.edge("s", "start", "fork").edge("fa", "fork", "work_a").edge("fb", "fork", "work_b")
		.edge("ja", "work_a", "join", { input_name: named("a").input_name }).edge("jb", "work_b", "join", { input_name: named("b").input_name })
		.edge("e", "join", "end")
		.build();
}

async function until(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function nodeStatus(f: Fixture, graphNodeId: string): string | undefined {
	return (f.db.sqlite.prepare("SELECT status FROM node_runs WHERE graph_node_id=? ORDER BY attempt DESC LIMIT 1").get(graphNodeId) as { status: string } | undefined)?.status;
}

describe("A failure inside a parallel branch", () => {
	for (const [label, failA] of [
		["calls ai_node.fail", { tool_call_id: "fail_a", tool_id: "tool:ai_node.fail", arguments_json: { reason: "The source file is missing." } }],
		["hits a provider error", "throw"],
	] as const) {
		it(`ends only that branch when its AINode ${label}, while the other branch's AINode keeps running`, async () => {
			let f!: Fixture;
			f = await redesignFixture(twoAiBranches(), async (request) => {
				const node = request.provenance.graph_node_id ?? "";
				if (node === "work_b") {
					// Branch B is still working when branch A fails.
					await until(() => nodeStatus(f, "work_a") === "failed", "work_a to fail");
					return "B done";
				}
				if (failA === "throw") throw new Error("provider down");
				return failA;
			});
			try {
				const { flowRunId: flowRunId, status } = await settle(f);
				expect(status).toBe("succeeded");
				const joined = JSON.parse(results(f, flowRunId, "join")[0] ?? "");
				expect(joined.a.status).toBe("failed");
				expect(joined.b).toEqual({ status: "succeeded", text: "B done", error: null });
				expect(nodeRuns(f, flowRunId, "work_b").map((run) => run.status)).toEqual(["succeeded"]);
				if (failA !== "throw") expect(joined.a.error).toContain("The source file is missing.");
			} finally {
				await f.services.agentRuntime.stop();
			}
		}, testTime(15_000));
	}

	it("runs a branch again in the next round after it failed in the previous one", async () => {
		const items = ["i1", "i2", "i3", "i4", "i5"];
		const builder = createGraphFixtureBuilder({ contract: { variables: [
			{ name: "items", type: "json", initial: items },
			{ name: "offset", type: "number", initial: 0 },
			{ name: "done", type: "json", initial: [] },
		], teammate_refs: [] } })
			.start("start")
			.typeScriptNode("fork", {
				code: `const items = (ctx.variables.get("items") ?? []) as string[]; const offset = ctx.variables.get("offset") ?? 0; ctx.variables.set("offset", offset + 2); return JSON.stringify({ a: items[offset] ?? null, b: items[offset + 1] ?? null });`,
				reads_variables: ["items", "offset"],
				writes_variables: ["offset"],
			})
			.typeScriptNode("work_a", { code: `return "did " + ctx.handoff;` })
			.typeScriptNode("work_b", { code: `if (ctx.handoff === "i2") throw new Error("cannot do i2"); return "did " + ctx.handoff;` })
			.edge("s", "start", "fork").edge("fa", "fork", "work_a").edge("fb", "fork", "work_b")
			.edge("ja", "work_a", "join", { input_name: named("a").input_name }).edge("jb", "work_b", "join", { input_name: named("b").input_name });
		const graph = builder
			.typeScriptNode("join", {
				code: `const done = [...((ctx.variables.get("done") ?? []) as string[])]; for (const name of ["a", "b"]) if (ctx.inputs[name]?.status === "succeeded") done.push(ctx.inputs[name].text); ctx.variables.set("done", done); return ["a", "b"].map((name) => ctx.inputs[name]?.status).join(",");`,
				reads_variables: ["done"],
				writes_variables: ["done"],
			})
			.decisionNode("more", { code: `return (ctx.variables.get("offset") ?? 0) < ((ctx.variables.get("items") ?? []) as string[]).length ? "more" : "over";`, reads_variables: ["offset", "items"] } as never)
			.end("end")
			.edge("jm", "join", "more")
			.edge("again", "more", "fork", { condition: decisionCase("more"), label: "more" })
			.edge("over", "more", "end", { condition: decisionCase("over"), label: "over" })
			.build();
		const f = await redesignFixture(graph);
		try {
			const flowRunId = await f.run();
			expect(results(f, flowRunId, "join")).toEqual(["succeeded,failed", "succeeded,succeeded", "succeeded,skipped"]);
			const done = rows<{ value_json: string }>(f, "SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='done'", flowRunId)[0];
			expect(JSON.parse(done?.value_json ?? "[]")).toEqual(["did i1", "did i3", "did i4", "did i5"]);
			expect(nodeRuns(f, flowRunId, "work_b").map((run) => run.status)).toEqual(["failed", "succeeded"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(30_000));

	it("goes on after the join when the fork leaves every branch out", async () => {
		const f = await redesignFixture(echoBranches(`return JSON.stringify({ a: null, b: null, c: null });`));
		try {
			const flowRunId = await f.run();
			const joined = JSON.parse(results(f, flowRunId, "join")[0] ?? "");
			expect([joined.a.status, joined.b.status, joined.c.status]).toEqual(["skipped", "skipped", "skipped"]);
			expect(nodeRuns(f, flowRunId, "end").map((run) => run.status)).toEqual(["succeeded"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});

describe("Pausing and stopping while branches run", () => {
	const control = { requestedBy: { actorId: "actor_captain" } };

	it("pauses once both running branches settle and finishes after resume", async () => {
		let release!: () => void;
		const released = new Promise<void>((resolve) => { release = resolve; });
		const f = await redesignFixture(twoAiBranches(), async (request) => {
			await released;
			return `${request.provenance.graph_node_id} done`;
		});
		try {
			const started = await f.start();
			const kicked = f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			await until(() => nodeStatus(f, "work_a") === "running" && nodeStatus(f, "work_b") === "running", "both branches running");
			await f.services.executionControlService.pauseFlowRun({ flowRunId: started.flowRunId, clientCommandId: "pause_branches", ...control });
			release();
			// The kick that started the run stays with it through the pause, as for any paused Flow.
			await until(() => (f.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string }).status === "paused", "the Flow to pause");
			expect(nodeRuns(f, started.flowRunId, "join")).toEqual([]);
			await f.services.executionControlService.resumeFlowRun({ flowRunId: started.flowRunId, clientCommandId: "resume_branches", ...control });
			await kicked;
			const drained = await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
			expect(drained.terminalStatus).toBe("succeeded");
			const joined = JSON.parse(results(f, started.flowRunId, "join")[0] ?? "");
			expect([joined.a.status, joined.b.status]).toEqual(["succeeded", "succeeded"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(15_000));

	it("stops every running branch", async () => {
		const f = await redesignFixture(twoAiBranches(), async () => {
			await new Promise((resolve) => setTimeout(resolve, 20_000));
			return "late";
		});
		try {
			const started = await f.start();
			const kicked = f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			await until(() => nodeStatus(f, "work_a") === "running" && nodeStatus(f, "work_b") === "running", "both branches running");
			await f.services.executionControlService.cancelFlowRun({ flowRunId: started.flowRunId, clientCommandId: "stop_branches", ...control });
			await kicked;
			expect(f.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "cancelled" });
			expect(["work_a", "work_b"].map((node) => ["cancelled", "interrupted", "failed"].includes(nodeStatus(f, node) ?? ""))).toEqual([true, true]);
			expect(nodeRuns(f, started.flowRunId, "join")).toEqual([]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(15_000));
});

describe("Invalid execution structures", () => {
	it("rejects an unstructured fork instead of applying an older runtime contract", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("a", { code: 'return "a";' }).typeScriptNode("b", { code: 'return "b";' })
			.typeScriptNode("join", { code: 'return "joined";' }).end("end")
			.edge("sa", "start", "a").edge("sb", "start", "b")
			.edge("aj", "a", "join").edge("bj", "b", "join").edge("je", "join", "end").build();
		const { graphExecutionPlan } = await import("../../../../../graph");
		expect(() => graphExecutionPlan(graph)).toThrow("graph_execution_plan_invalid");
	});
});

describe("Spawning a Teammate through target from an AINode limited to Nimblings", () => {
	it("is refused with a correctable error", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("lead", { context_mode: "fresh", initial_prompt: "Lead the work." })
			.end("end").edge("s", "start", "lead").edge("e", "lead", "end")
			.build();
		const lead = graph.nodes.find((node) => node.graph_node_id === "lead");
		if (!lead) throw new Error("Missing lead");
		lead.ability_request = { id: "nimbling_only", agents: { agentKinds: { allow: ["nimbling"] } } };
		const f = await redesignFixture(graph, (ignoredRequest, ordinal) => ordinal === 1
			? { tool_call_id: "spawn_through_target", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Review the work.", target: { kind: "teammate", teammate_id: "reviewer" } } }
			: "done");
		try {
			await f.run();
			const spawn = f.adapter.requests[0]?.tools?.find((tool) => tool.id === "tool:agent.spawn");
			// The default schema is listed; the node's limit applies when the call is made.
			expect(JSON.stringify(spawn?.input_schema)).toContain('"teammate"');
			expect(requestText(f.adapter.requests[1])).toContain("Spawning Teammate reviewer is not allowed here");
			expect(rows(f, "SELECT 1 FROM agent_spawns")).toEqual([]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});

describe("A Guard on the join that sends a repair back into a branch", () => {
	/** fork → a: one AINode, b: one TypeScriptNode → join, whose input Guard accepts only "ship" from a. */
	function guardedJoin() {
		return createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: `return JSON.stringify({ a: "go", b: "go" });` })
			.aiNode("write_a", { context_mode: "fresh", initial_prompt: "Say ship or draft." })
			.typeScriptNode("work_b", { code: `return "B done";` })
			.typeScriptNode("join", {
				...collect,
				input_guard: { expression: { kind: "check", checker: { kind: "enum", input: { kind: "data_input", source_node_id: "write_a" }, values: ["ship"] } } },
			})
			.end("end")
			.edge("s", "start", "fork").edge("fa", "fork", "write_a").edge("fb", "fork", "work_b")
			.edge("ja", "write_a", "join", { input_name: named("a").input_name }).edge("jb", "work_b", "join", { input_name: named("b").input_name })
			.edge("e", "join", "end")
			.build();
	}

	it("runs the join again with the repaired result", async () => {
		const f = await redesignFixture(guardedJoin(), (ignoredRequest, ordinal) => (ordinal === 1 ? "draft" : "ship"));
		try {
			const flowRunId = await f.run();
			const joined = JSON.parse(results(f, flowRunId, "join").at(-1) ?? "");
			expect(joined.a).toEqual({ status: "succeeded", text: "ship", error: null });
			expect(nodeRuns(f, flowRunId, "join").map((run) => run.status)).toEqual(["failed", "succeeded"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("ends the run at the join when the repair itself fails", async () => {
		const f = await redesignFixture(guardedJoin(), (ignoredRequest, ordinal) => (ordinal === 1
			? "draft"
			: { tool_call_id: "give_up", tool_id: "tool:ai_node.fail", arguments_json: { reason: "Cannot ship." } }));
		try {
			const { flowRunId: flowRunId, status } = await settle(f);
			expect(status).toBe("failed");
			expect(nodeRuns(f, flowRunId, "join").map((run) => run.status)).toEqual(["failed"]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});

describe("Several spawns in one response from an AINode limited to Nimblings", () => {
	it("refuses the whole batch when one of them reaches a Teammate", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("lead", { context_mode: "fresh", initial_prompt: "Lead the work." })
			.end("end").edge("s", "start", "lead").edge("e", "lead", "end")
			.build();
		const lead = graph.nodes.find((node) => node.graph_node_id === "lead");
		if (!lead) throw new Error("Missing lead");
		lead.ability_request = { id: "nimbling_only", agents: { agentKinds: { allow: ["nimbling"] } } };
		const batch: ModelToolCall[] = [
			{ tool_call_id: "spawn_nimbling", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Check A." } },
			{ tool_call_id: "spawn_teammate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Check B.", target: { kind: "teammate", teammate_id: "reviewer" } } },
		];
		const f = await redesignFixture(graph, (ignoredRequest, ordinal) => (ordinal === 1 ? batch : "done"));
		try {
			await f.run();
			expect(requestText(f.adapter.requests[1])).toContain("Spawning Teammate reviewer is not allowed here");
			expect(rows(f, "SELECT 1 FROM agent_spawns")).toEqual([]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});

describe("Arrival marks at a join (canvas)", () => {
	// fork → a1 (branch a) and b1 (branch b) → join; facts are the latest attempt per node.
	const section = {
		forkId: "fork", joinId: "join",
		branches: [
			{ name: "a", entryEdgeId: "fa", entryNodeId: "a1", exitEdgeId: "ja", exitNodeId: "a1", nodeIds: new Set(["a1"]) },
			{ name: "b", entryEdgeId: "fb", entryNodeId: "b1", exitEdgeId: "jb", exitNodeId: "b1", nodeIds: new Set(["b1"]) },
		],
	};
	const fact = (graphNodeId: string, status: string, ready: number, terminal: number | null, jsonBody: string | null = null) => ({
		node_run_id: `run_${graphNodeId}_${ready}`, flow_run_id: "flow", graph_node_id: graphNodeId, attempt: ready, status,
		ready_event_seq: ready, terminal_event_seq: terminal, value_kind: jsonBody ? "json" : "text", json_body: jsonBody,
	});
	const shares = JSON.stringify({ a: "go", b: "go" });
	const arrivals = (...facts: ReturnType<typeof fact>[]) =>
		joinArrivals([section], new Map(facts.map((item) => [item.graph_node_id, item])), () => false);

	it("marks a failed branch in red but does not mark a cancelled or interrupted one as arrived", () => {
		expect(arrivals(fact("fork", "succeeded", 1, 2, shares), fact("a1", "succeeded", 3, 4), fact("b1", "failed", 3, 5)))
			.toEqual([
				{ edge_id: "ja", join_node_id: "join", outcome: "succeeded" },
				{ edge_id: "jb", join_node_id: "join", outcome: "failed" },
			]);
		for (const stopped of ["cancelled", "interrupted"])
			expect(arrivals(fact("fork", "succeeded", 1, 2, shares), fact("a1", "succeeded", 3, 4), fact("b1", stopped, 3, 5)))
				.toEqual([{ edge_id: "ja", join_node_id: "join", outcome: "succeeded" }]);
	});

	it("drops the marks once the join has started", () => {
		expect(arrivals(fact("fork", "succeeded", 1, 2, shares), fact("a1", "succeeded", 3, 4), fact("b1", "failed", 3, 5), fact("join", "running", 6, null)))
			.toEqual([]);
	});

	it("shows nothing from the last round once the fork's next round has started", () => {
		// Round 1 delivered both branches and the join ran; the fork now runs again for round 2.
		expect(arrivals(fact("fork", "running", 10, null), fact("a1", "succeeded", 3, 4), fact("b1", "succeeded", 3, 5), fact("join", "succeeded", 6, 7)))
			.toEqual([]);
		// Round 2 handed out its shares and nothing has delivered yet.
		expect(arrivals(fact("fork", "succeeded", 10, 11, shares), fact("a1", "succeeded", 3, 4), fact("b1", "succeeded", 3, 5), fact("join", "succeeded", 6, 7)))
			.toEqual([]);
	});
});

