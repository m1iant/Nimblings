import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { testTime } from "../../../../support/common/testTime";

/** Start → one TypeScriptNode → End. */
function oneStep(source: string) {
	return createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: source }).end("end")
		.edge("s", "start", "work").edge("e", "work", "end").build();
}

/** Runs the Graph and returns the failed step's recorded error. */
async function failure(source: string): Promise<{ flow: string | undefined; code: string; message: string }> {
	const f = await redesignFixture(oneStep(source));
	try {
		const started = await f.start();
		const drained = await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		const row = f.db.sqlite.prepare("SELECT error_json FROM node_runs WHERE flow_run_id=? AND graph_node_id='work'").get(started.flowRunId) as { error_json: string };
		const error = JSON.parse(row.error_json) as { message: string; diagnostics: { code: string }[] };
		return { flow: drained.terminalStatus, code: error.diagnostics[0]?.code ?? "", message: error.message };
	} finally {
		await f.services.agentRuntime.stop();
	}
}

describe("TypeScriptNode failures while running", () => {
	it("names the statement that threw and explains a missing value", async () => {
		const result = await failure(`const items = (ctx.handoff as any).items;\nreturn items.join(",");`);
		expect(result.flow).toBe("failed");
		expect(result.code).toBe("TYPESCRIPT_RUNTIME_ERROR");
		expect(result.message).toContain("Cannot read properties of undefined (reading 'items')");
		expect(result.message).toContain("(at: const items = ctx.handoff.items;)");
		expect(result.message).toContain("ctx.handoff is undefined when nothing is handed over");
	});

	it("keeps the author's own error and points at the throw", async () => {
		const result = await failure(`throw new Error("no module left to pick");`);
		expect(result.code).toBe("TYPESCRIPT_RUNTIME_ERROR");
		expect(result.message).toBe(`no module left to pick (at: throw new Error("no module left to pick");)`);
	});

	it("says a step that runs too long was stopped at its limit, and what to do instead", async () => {
		const result = await failure(`let n = 0;\nwhile (true) { n++; }\nreturn String(n);`);
		expect(result.code).toBe("TYPESCRIPT_TIMEOUT");
		expect(result.message).toContain("TypeScriptNode code ran longer than its limit of 10000 ms");
		expect(result.message).toContain("usually a loop that never ends");
		expect(result.message).toContain("leave long work to a ShellNode or an AINode");
	}, testTime(30_000));

	it("says a value used as something it is not has another type, and where the text is", async () => {
		const result = await failure(`const r: any = { text: "a,b", data: null };\nreturn r.split(",").join(";");`);
		expect(result.code).toBe("TYPESCRIPT_RUNTIME_ERROR");
		expect(result.message).toContain("r.split is not a function");
		expect(result.message).toContain("is not of the type the code expects, or the field it reads does not exist");
		expect(result.message).toContain("ctx.handoffText is its text");
		expect(result.message).not.toContain("A value the code reads is missing");
	});

	it("says a DecisionNode that runs too long was stopped at its own limit", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("decide", { code: "let n = 0;\nwhile (true) { n++; }\nreturn 'done';" }).end("end", "Done").end("other", "Other")
			.edge("s", "start", "decide")
			.edge("done", "decide", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
			.edge("else", "decide", "other", { condition: { kind: "default" }, label: "else" }).build();
		const f = await redesignFixture(graph);
		try {
			const started = await f.start();
			await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
			const row = f.db.sqlite.prepare("SELECT error_json FROM node_runs WHERE flow_run_id=? AND graph_node_id='decide'").get(started.flowRunId) as { error_json: string };
			const error = JSON.parse(row.error_json) as { message: string };
			expect(error.message).toContain("DecisionNode code ran longer than its limit of 2000 ms");
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(30_000));

	it("says a value looped over is missing or not a list", async () => {
		const result = await failure(`const o: any = {};\nfor (const x of o.list) {}\nreturn "ok";`);
		expect(result.message).toContain("o.list is not iterable");
		expect(result.message).toContain("is missing or is not a list");
	});
});

