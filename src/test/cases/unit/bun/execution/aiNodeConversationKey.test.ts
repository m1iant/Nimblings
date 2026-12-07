import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

describe("AINode Conversation keys", () => {
	it("runs sequential nodes of the same Teammate in order and preserves both results", async () => {
		// Parallel branches cannot share a Teammate. This case checks conversation continuity, not lane contention.
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start");
		for (const id of ["left", "right"]) graph.aiNode(id, { context_mode: "fresh", initial_prompt: id, teammate_ref: { teammateId: "reviewer" } });
		graph.edge("start_left", "start", "left").edge("left_right", "left", "right").edge("right_join", "right", "join");
		graph.typeScriptNode("join", { code: 'return ctx.handoffText ?? "";' }).end("end").edge("join_end", "join", "end");
		const f = await redesignFixture(graph.build(), async (request) => {
			return request.provenance.graph_node_id === "right" ? "RESULT_left:RESULT_right" : "RESULT_left";
		}, { teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) });
		await f.run();
		expect(f.adapter.requests).toHaveLength(2);
		expect(requestText(f.adapter.requests[1])).toContain("RESULT_left");
		const turns = f.db.sqlite.prepare("SELECT turn_id,conversation_id FROM turns WHERE node_run_id IS NOT NULL ORDER BY turn_ordinal").all() as Array<{ turn_id: string; conversation_id: string }>;
		expect(f.adapter.requests.map((request) => request.provenance.turn_id)).toEqual(turns.map((turn) => turn.turn_id));
		expect(new Set(turns.map((turn) => turn.conversation_id)).size).toBe(1);
		expect(f.db.sqlite.prepare("SELECT text_body FROM node_results result JOIN node_runs node USING(node_run_id) WHERE node.graph_node_id='join'").get()).toEqual({ text_body: "RESULT_left:RESULT_right" });
		await f.services.agentRuntime.stop();
	});
	it("does not create a second anonymous owner for an output Guard repair", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start")
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "Return ship after feedback", output_guard: {
				expression: { kind: "check", checker: { kind: "enum", input: { kind: "control_handoff" }, values: ["ship"] } },
			} }).end("end").edge("start_worker", "start", "worker").edge("worker_end", "worker", "end").build(), (ignoredRequest, ordinal) => ordinal === 1 ? "draft" : "ship");
		await f.run();
		expect(f.adapter.requests).toHaveLength(2);
		expect(f.adapter.requests[0]?.provenance.conversation_id).toBe(f.adapter.requests[1]?.provenance.conversation_id);
		expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM ai_node_owners").get()).toEqual({ count: 1 });
		expect(f.db.sqlite.prepare("SELECT node.attempt,result.json_body FROM node_results result JOIN node_runs node USING(node_run_id)").all()).toEqual([{ attempt: 2, json_body: '{"text":"ship"}' }]);
		await f.services.agentRuntime.stop();
	});
	it.each([false, true])("keeps %s Teammate ownership across nodes and FlowRuns according to its lifetime", async (named) => {
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } }).start("start");
		for (const id of ["first", "second"]) graph.aiNode(id, { context_mode: "fresh", initial_prompt: `Task ${id}`,
			...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) });
		graph.end("end").edge("start_first", "start", "first").edge("first_second", "first", "second").edge("second_end", "second", "end");
		const f = await redesignFixture(graph.build(), (request) => `RESULT_${request.provenance.graph_node_id}`, {
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")),
		});
		const first = await f.run();
		const second = await f.run();
		expect(second).not.toBe(first);
		const owners = f.db.sqlite.prepare("SELECT actor_id,conversation_id FROM turns WHERE node_run_id IS NOT NULL ORDER BY created_at").all() as Array<{ actor_id: string; conversation_id: string }>;
		expect(owners).toHaveLength(4);
		expect(new Set(owners.map((row) => row.actor_id)).size).toBe(named ? 1 : 4);
		expect(new Set(owners.map((row) => row.conversation_id)).size).toBe(named ? 1 : 4);
		expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM ai_node_owners").get()).toEqual({ count: named ? 0 : 4 });
		expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversations WHERE closed_at IS NOT NULL").get()).toEqual({ count: 0 });
		if (named) {
			expect(requestText(f.adapter.requests[1])).toContain("RESULT_first");
			expect(requestText(f.adapter.requests[2])).toContain("RESULT_second");
		}
		expect(f.adapter.requests.flatMap((request) => request.input).some((item) => item.title === "Earlier work by this Teammate")).toBe(false);
		await f.services.agentRuntime.stop();
	});
	it("reuses the anonymous owner on loop reentry while allocating a new Turn and NodeRun", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start")
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "Produce retry then pass" })
			.decisionNode("decision", { code: "return ctx.handoffText ?? ''" }).end("end")
			.edge("start_worker", "start", "worker").edge("worker_decision", "worker", "decision")
			.edge("retry", "decision", "worker", { condition: { kind: "decision_case", value: "retry" } })
			.edge("done", "decision", "end", { condition: { kind: "default" } }).build(), (ignoredRequest, ordinal) => ordinal === 1 ? "retry" : "pass");
		await f.run();
		expect(f.adapter.requests).toHaveLength(2);
		const [first, second] = f.adapter.requests.map((request) => request.provenance);
		expect(second?.conversation_id).toBe(first?.conversation_id);
		expect(second?.turn_id).not.toBe(first?.turn_id);
		expect(second?.node_run_id).not.toBe(first?.node_run_id);
		expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM ai_node_owners").get()).toEqual({ count: 1 });
		await f.services.agentRuntime.stop();
	});
});
