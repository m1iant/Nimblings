import { describe, expect, it } from "vitest";
import { compileGraph } from "../../../../../graph";
import { createGraphFixtureBuilder } from "../../../../support";

const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };
type Producer = "ShellNode" | "ToolNode" | "AINode" | "InputNode" | "TypeScriptNode";

function routedInput(kind: Producer, decisions: number, loop = false, normalize = false) {
	const graph = createGraphFixtureBuilder().start("start");
	if (kind === "ShellNode") graph.shellNode("producer", { command: "echo result", nonzero_exit: "result" });
	else if (kind === "ToolNode") graph.toolNode("producer", { tool_name: "tool:test.echo" });
	else if (kind === "AINode") graph.aiNode("producer", { context_mode: "fresh", initial_prompt: "Produce the message" });
	else if (kind === "InputNode") graph.inputNode("producer", { prompt: "What should be reviewed?" });
	else graph.typeScriptNode("producer", { code: 'return "Review this change";' });
	graph.aiNode("reader", { context_mode: "fresh", initial_prompt: "Review or repair the supplied work" }).end("end");
	graph.edge("entry", "start", loop ? "reader" : "producer");
	for (let i = 1; i <= decisions; i++) {
		graph.decisionNode(`route_${i}`, { code: 'return "review";' });
		graph.edge(`into_route_${i}`, i === 1 ? "producer" : `route_${i - 1}`, `route_${i}`,
			i === 1 ? {} : { condition: { kind: "default" } });
	}
	graph.edge("message", `route_${decisions}`, normalize ? "message" : "reader", { condition: { kind: "decision_case", value: "review" } });
	graph.edge("done", `route_${decisions}`, "end", { condition: { kind: "default" } });
	if (normalize) {
		graph.typeScriptNode("message", { code: 'return "Review the command output: " + ctx.handoffText;' });
		graph.edge("normalized", "message", "reader");
	}
	graph.edge("after_reader", "reader", loop ? "producer" : "end");
	return graph.build();
}

const invalidRoutes = (["ShellNode", "ToolNode"] as const).flatMap(kind => [
	{ kind, decisions: 1, loop: false },
	{ kind, decisions: 2, loop: false },
	{ kind, decisions: 1, loop: true },
]);

describe("AINode input provenance through Decision nodes", () => {
	it.each(invalidRoutes)("rejects $kind through $decisions Decision(s), loop=$loop, at the AI entry edge", async ({ kind, decisions, loop }) => {
		const result = await compileGraph({ draft: routedInput(kind, decisions, loop), actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		expect(result.diagnostics, JSON.stringify(result.diagnostics)).toContainEqual(expect.objectContaining({
			code: "GRAPH_AI_NODE_INPUT_INVALID",
			ref: { edge_id: "message" },
			details: expect.objectContaining({ producer_node_id: "producer", producer_kind: kind,
				decision_node_ids: Array.from({ length: decisions }, (_, i) => `route_${i + 1}`) }),
		}));
	});

	it.each((["AINode", "InputNode", "TypeScriptNode"] as const).flatMap(kind => [1, 2].map(decisions => ({ kind, decisions }))))(
		"accepts $kind text through $decisions Decision(s)", async ({ kind, decisions }) => {
			const result = await compileGraph({ draft: routedInput(kind, decisions), actor, projectRoot: process.cwd() });
			expect(result.diagnostics, JSON.stringify(result.diagnostics)).toEqual([]);
			expect(result.ok).toBe(true);
		},
	);

	it.each([false, true])("accepts an explicit TS message after a Shell result is routed, loop=%s", async loop => {
		const result = await compileGraph({ draft: routedInput("ShellNode", 2, loop, true), actor, projectRoot: process.cwd() });
		expect(result.diagnostics, JSON.stringify(result.diagnostics)).toEqual([]);
		expect(result.ok).toBe(true);
	});

	it("accepts a Decision without an upstream result as no AI message", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("route", { code: 'return "work";' })
			.aiNode("reader", { context_mode: "fresh", initial_prompt: "Do the fixed task" }).end("end")
			.edge("entry", "start", "route")
			.edge("message", "route", "reader", { condition: { kind: "default" } })
			.edge("done", "reader", "end").build();
		const result = await compileGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.diagnostics, JSON.stringify(result.diagnostics)).toEqual([]);
		expect(result.ok).toBe(true);
	});

	it("checks both mutually exclusive producers of a Decision, even if one already produces text", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.decisionNode("choose", { code: 'return "text";' })
			.typeScriptNode("text", { code: 'return "ready";' })
			.shellNode("object", { command: "echo ready" })
			.decisionNode("route", { code: 'return "review";' })
			.aiNode("reader", { context_mode: "fresh", initial_prompt: "Review the result" }).end("end")
			.edge("entry", "start", "choose")
			.edge("text_branch", "choose", "text", { condition: { kind: "decision_case", value: "text" } })
			.edge("object_branch", "choose", "object", { condition: { kind: "default" } })
			.edge("text_result", "text", "route").edge("object_result", "object", "route")
			.edge("message", "route", "reader", { condition: { kind: "default" } })
			.edge("done", "reader", "end").build();
		const result = await compileGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toEqual([expect.objectContaining({
			code: "GRAPH_AI_NODE_INPUT_INVALID", ref: { edge_id: "message" },
			details: expect.objectContaining({ producer_node_id: "object", decision_node_ids: ["route"] }),
		})]);
	});

	it("terminates provenance traversal across a Decision-only cycle and still finds its object entry", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.shellNode("object", { command: "echo ready" })
			.decisionNode("head", { code: 'return "again";' })
			.decisionNode("back", { code: 'return "again";' })
			.aiNode("reader", { context_mode: "fresh", initial_prompt: "Review the result" }).end("end")
			.edge("entry", "start", "object").edge("into_loop", "object", "head")
			.edge("again", "head", "back", { condition: { kind: "decision_case", value: "again" } })
			.edge("message", "head", "reader", { condition: { kind: "default" } })
			.edge("backedge", "back", "head", { condition: { kind: "default" } })
			.edge("done", "reader", "end").build();
		const result = await compileGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.ok).toBe(false);
		expect(result.diagnostics).toEqual([expect.objectContaining({
			code: "GRAPH_AI_NODE_INPUT_INVALID", ref: { edge_id: "message" },
			details: expect.objectContaining({ producer_node_id: "object", decision_node_ids: ["head"] }),
		})]);
	});

	it("does not trace through an OutputNode, which publishes no downstream result", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.shellNode("object", { command: "echo ready" }).outputNode("output")
			.decisionNode("route", { code: 'return "work";' })
			.aiNode("reader", { context_mode: "fresh", initial_prompt: "Do the fixed task" }).end("end")
			.edge("entry", "start", "object").edge("display", "object", "output").edge("after_output", "output", "route")
			.edge("message", "route", "reader", { condition: { kind: "default" } })
			.edge("done", "reader", "end").build();
		const result = await compileGraph({ draft: graph, actor, projectRoot: process.cwd() });
		expect(result.diagnostics, JSON.stringify(result.diagnostics)).toEqual([]);
		expect(result.ok).toBe(true);
	});
});
