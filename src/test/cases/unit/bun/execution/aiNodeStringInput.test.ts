import { describe, expect, it } from "vitest";
import { compileGraph } from "../../../../../graph";
import type { IncomingResult } from "../../../../../graph";
import { resolveAINodeIncomingText } from "../../../../../execution/flowRuns/nodes/aiNodeIncoming";
import { createGraphFixtureBuilder } from "../../../../support";
import type { SessionDbHandle } from "../../../../../storage";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { admitSteer } from "../../../../support/fixtures/steerRuntime.support";
import { AI_NODE_NO_MESSAGE_TEXT } from "../../../../../prompts";

function incoming(value: IncomingResult["value"], overrides: Partial<IncomingResult> = {}): IncomingResult {
	return { edgeId: "data", sourceNodeId: "producer", sourceNodeKind: "TypeScriptNode", nodeResultId: "producer_result",
		value, resultText: "readable fallback must not supply input", ...overrides };
}

describe("AINode string input", () => {
	it("accepts exactly one nonempty data string, preserves whitespace and ignores empty strings", () => {
		expect(resolveAINodeIncomingText([incoming({ kind: "text", text: "hello" })])).toEqual({ text: "hello", diagnostics: [] });
		expect(resolveAINodeIncomingText([incoming({ kind: "text", text: "" })])).toEqual({ diagnostics: [] });
		expect(resolveAINodeIncomingText([incoming({ kind: "text", text: "" }), incoming({ kind: "text", text: " " })])).toEqual({ text: " ", diagnostics: [] });
	});
	it.each([null, false, 3, [], { text: "not an AINode result" }])("rejects non-string JSON input %j", (value) => {
		expect(resolveAINodeIncomingText([incoming({ kind: "json", value })])).toMatchObject({ diagnostics: [{ code: "ai_node_input_not_string" }] });
	});
	it("rejects artifacts and multiple nonempty strings without concatenating", () => {
		expect(resolveAINodeIncomingText([incoming({ kind: "artifact", artifact_id: "artifact" })]).diagnostics[0]?.code).toBe("ai_node_input_not_string");
		expect(resolveAINodeIncomingText([incoming({ kind: "text", text: "a" }), incoming({ kind: "text", text: "b" }, { edgeId: "other" })])).toMatchObject({ diagnostics: [{ code: "ai_node_input_ambiguous" }] });
	});
	it("hands only an upstream AINode's text, never its data, and accepts an InputNode string answer", () => {
		expect(resolveAINodeIncomingText([incoming({ kind: "json", value: { text: "report", data: { issues: [{ id: "A-1", fix: "add the missing input" }] } } }, { sourceNodeKind: "AINode" })]))
			.toEqual({ text: "report", diagnostics: [] });
		expect(resolveAINodeIncomingText([incoming({ kind: "json", value: { text: "report only" } }, { sourceNodeKind: "AINode" })])).toEqual({ text: "report only", diagnostics: [] });
		expect(resolveAINodeIncomingText([incoming({ kind: "json", value: "answer" }, { sourceNodeKind: "InputNode" })])).toEqual({ text: "answer", diagnostics: [] });
	});
	it.each(["named", "empty", "unnamed"] as const)("persists the actual Turn input for %s without rendering Control or Data content in the handoff layer", async (mode) => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("producer", { code: `return ${JSON.stringify(mode === "empty" ? "" : "UPSTREAM_MESSAGE_319")}` })
			.aiNode("agent", { context_mode: "fresh", initial_prompt: "FIXED_TASK_482" }).end("end")
			.edge("start_producer", "start", "producer").edge("agent_end", "agent", "end");
		if (mode === "unnamed") graph.edge("input", "producer", "agent");
		else graph.edge("input", "producer", "agent", { input_name: "message" });
		const f = await redesignFixture(graph.build());
		await f.run();
		expect(f.db.sqlite.prepare("SELECT input.text_body FROM turns turn JOIN conversation_items input ON input.item_id=turn.input_item_id WHERE turn.node_run_id IS NOT NULL").all())
			.toEqual([{ text_body: mode !== "empty" ? "UPSTREAM_MESSAGE_319" : AI_NODE_NO_MESSAGE_TEXT }]);
		// The fixed task is in the node tasks, once; a visit without a message does not repeat it.
		expect(requestText(f.adapter.requests[0]).split("FIXED_TASK_482")).toHaveLength(2);
		// Nothing besides the Turn input is handed over, so no Incoming Handoff Text block is rendered.
		expect(f.adapter.requests[0]?.input.some((item) => item.title === "Incoming Handoff Text")).toBe(false);
		if (mode === "unnamed") expect(requestText(f.adapter.requests[0])).toContain("UPSTREAM_MESSAGE_319");
		await f.services.agentRuntime.stop();
	});
	it("keeps the data input and a Guide exactly once when a Guide makes the runtime rebuild the history", async () => {
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("producer", { code: `return "UPSTREAM_MESSAGE_319"` })
			.aiNode("agent", { context_mode: "fresh", initial_prompt: "FIXED_TASK_482" }).end("end")
			.edge("start_producer", "start", "producer").edge("input", "producer", "agent", { input_name: "message" })
			.edge("agent_end", "agent", "end");
		let db!: SessionDbHandle;
		const f = await redesignFixture(graph.build(), (request, ordinal) => {
			if (ordinal > 1) return "done";
			admitSteer(db, request.provenance.turn_id as string, "guide_mid_turn", "GUIDE_NOTE_604");
			return { tool_call_id: "list_variables", tool_id: "tool:flow.variables.list", arguments_json: {} };
		});
		db = f.db;
		await f.run();
		expect(f.adapter.requests).toHaveLength(2);
		const rebuilt = requestText(f.adapter.requests[1]);
		expect(rebuilt.split("UPSTREAM_MESSAGE_319").length - 1).toBe(1);
		expect(rebuilt.split("GUIDE_NOTE_604").length - 1).toBe(1);
		await f.services.agentRuntime.stop();
	});
	it("rejects an AINode used as a parallel collector before execution", async () => {
		const graph = createGraphFixtureBuilder().start("start").aiNode("reader", { context_mode: "fresh", initial_prompt: "Read one input" }).end("end");
		for (const id of ["left", "right"]) graph.typeScriptNode(id, { code: `return '${id}';` }).edge(`start_${id}`, "start", id)
			.edge(`${id}_reader`, id, "reader", { input_name: id });
		graph.edge("reader_end", "reader", "end");
        const compiled = await compileGraph({ draft: graph.build(), projectRoot: process.cwd(), actor: { actor_id: "captain", actor_kind: "captain", captain_capability: true } });
        expect(compiled.ok).toBe(false);
        expect(compiled.diagnostics).toContainEqual(expect.objectContaining({ code: "GRAPH_PARALLEL_JOIN_KIND" }));
	});
	it("fails a non-string InputNode answer before dispatching an AINode ModelCall", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start").inputNode("input", { prompt: "Give one string" })
			.aiNode("reader", { context_mode: "fresh", initial_prompt: "Read one input" }).end("end")
			.edge("start_input", "start", "input").edge("input_reader", "input", "reader", { input_name: "message" })
			.edge("reader_end", "reader", "end").build());
		const started = await f.start();
		await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		const input = f.db.sqlite.prepare("SELECT input_request_id FROM input_requests").get() as { input_request_id: string };
		await f.services.executionControlService.answerInputRequest({ inputRequestId: input.input_request_id, answer: { message: "not a string" }, clientCommandId: "object_answer", requestedBy: { actorId: "actor_captain" } });
		expect((await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId })).terminalStatus).toBe("failed");
		const node = f.db.sqlite.prepare("SELECT status,error_json FROM node_runs WHERE graph_node_id='reader'").get() as { status: string; error_json: string };
		expect(node.status).toBe("failed");
		expect(JSON.parse(node.error_json)).toMatchObject({ code: "ai_node_input_invalid" });
		expect(f.adapter.requests).toEqual([]);
		await f.services.agentRuntime.stop();
	});

});
