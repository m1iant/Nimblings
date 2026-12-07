import { describe, expect, it } from "vitest";
import { compileGraph } from "../../../../../graph";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { resolveAINodeOwnerInTx } from "../../../../../storage/flowRuns/aiNodeConversationOwner";

/** build → worker (message "VISIT_MESSAGE_<n>") → again, looping until n reaches `visits`. */
function visitLoop(options: { scope?: "run" | "visit"; visits?: number; gate?: boolean } = {}) {
	const visits = options.visits ?? 2;
	return createGraphFixtureBuilder({
		contract: {
			variables: [{ name: "n", type: "number", initial: 0 }, { name: "gate", type: "string", initial: "closed" }],
			teammate_refs: [],
		},
	}).start("start")
		.typeScriptNode("build", {
			code: `const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); return "VISIT_MESSAGE_" + n;`,
			reads_variables: ["n"], writes_variables: ["n"],
		})
		.aiNode("worker", { context_mode: "fresh", initial_prompt: "Answer the visit message.", ...(options.scope ? { conversation_scope: options.scope } : {}) })
		.typeScriptNode("check", {
			code: options.gate
				? `if (ctx.variables.get("n") === 2 && ctx.variables.get("gate") === "closed") throw new Error("blocked at 2"); return "checked";`
				: `return "checked";`,
			reads_variables: ["n", "gate"],
		})
		.decisionNode("again", { code: `return (ctx.variables.get("n") ?? 0) < ${visits} ? "more" : "done";`, reads_variables: ["n"] } as never)
		.end("end")
		.edge("s", "start", "build").edge("msg", "build", "worker", { input_name: "message" })
		.edge("w", "worker", "check").edge("c", "check", "again")
		.edge("more", "again", "build", { condition: { kind: "decision_case", value: "more" }, label: "more" })
		.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
		.build();
}

const CAPTAIN_ACTOR = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };

type Fixture = Awaited<ReturnType<typeof redesignFixture>>;

function workerTurns(f: Fixture) {
	return f.db.sqlite.prepare(`
		SELECT node.node_run_id, node.flow_run_id, turn.conversation_id, turn.actor_id, turn.parent_turn_id
		FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id
		WHERE node.graph_node_id='worker' ORDER BY turn.created_at, turn.turn_id
	`).all() as Array<{ node_run_id: string; flow_run_id: string; conversation_id: string; actor_id: string | null; parent_turn_id: string | null }>;
}

function owners(f: Fixture) {
	return f.db.sqlite.prepare("SELECT flow_run_id, graph_node_id, node_run_id, conversation_id FROM ai_node_owners ORDER BY created_at, conversation_id")
		.all() as Array<{ flow_run_id: string; graph_node_id: string; node_run_id: string | null; conversation_id: string }>;
}

describe("AINode conversation_scope", () => {
	it("refuses visit together with teammate_ref and says how to fix it", async () => {
		const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
			.aiNode("review", { context_mode: "fresh", initial_prompt: "Review.", conversation_scope: "visit", teammate_ref: { teammateId: "reviewer" } })
			.end("end").edge("s", "start", "review").edge("e", "review", "end").build();
		const compiled = await compileGraph({ draft, actor: CAPTAIN_ACTOR, projectRoot: process.cwd() }, {
			teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } },
		});
		const diagnostic = compiled.diagnostics.find((item) => item.code === "GRAPH_AI_NODE_CONVERSATION_SCOPE_INVALID");
		expect(compiled.ok).toBe(false);
		expect(diagnostic).toMatchObject({ severity: "error", path: "$.nodes[1].config.conversation_scope", ref: { graph_node_id: "review", teammate_id: "reviewer" } });
		expect(diagnostic?.message).toContain("AINode review");
		expect(diagnostic?.message).toContain("remove teammate_ref");
		expect(diagnostic?.message).toContain("remove conversation_scope");
	});

	it("keeps one Conversation for every visit by default", async () => {
		const f = await redesignFixture(visitLoop(), (ignoredRequest, ordinal) => `answer ${ordinal}`);
		try {
			await f.run();
			const turns = workerTurns(f);
			expect(turns).toHaveLength(2);
			expect(new Set(turns.map((turn) => turn.conversation_id)).size).toBe(1);
			expect(requestText(f.adapter.requests[1])).toContain("VISIT_MESSAGE_1");
			expect(owners(f)).toEqual([expect.objectContaining({ graph_node_id: "worker", node_run_id: null })]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("gives each visit its own Conversation, kept through that visit's tool calls", async () => {
		// Each visit lists the variables first, then completes: two requests per visit.
		const f = await redesignFixture(visitLoop({ scope: "visit" }), (request, ordinal) =>
			request.input.some((item) => item.tool_result?.toolCallId?.startsWith("list_"))
				? `answer ${ordinal}`
				: { tool_call_id: `list_${ordinal}`, tool_id: "tool:flow.variables.list", arguments_json: {} });
		try {
			await f.run();
			const requests = f.adapter.requests.map((request) => request.provenance);
			expect(requests).toHaveLength(4);
			expect(requests[1]?.conversation_id).toBe(requests[0]?.conversation_id);
			expect(requests[3]?.conversation_id).toBe(requests[2]?.conversation_id);
			expect(requests[2]?.conversation_id).not.toBe(requests[0]?.conversation_id);
			expect(requests[2]?.node_run_id).not.toBe(requests[0]?.node_run_id);
			// The second visit sees its own message and none of the first visit.
			const second = requestText(f.adapter.requests[2]);
			expect(second).toContain("VISIT_MESSAGE_2");
			expect(second).not.toContain("VISIT_MESSAGE_1");
			expect(second).not.toContain("answer 2");
			expect(f.adapter.requests[2]?.input.some((item) => item.tool_result?.toolCallId === "list_1")).toBe(false);
			// Each visit has its own Actor and owner row naming its NodeRun.
			const turns = workerTurns(f);
			expect(new Set(turns.map((turn) => turn.actor_id)).size).toBe(2);
			expect(owners(f).map((owner) => [owner.node_run_id, owner.conversation_id]))
				.toEqual(turns.map((turn) => [turn.node_run_id, turn.conversation_id]));
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("finds the same visit owner again for the same NodeRun, as a resumed Turn does, and a new one for the next", async () => {
		const f = await redesignFixture(visitLoop({ scope: "visit" }), (ignoredRequest, ordinal) => `answer ${ordinal}`);
		try {
			await f.run();
			const [first, second] = workerTurns(f);
			const resolve = (nodeRunId: string, suffix: string) => f.db.transactionImmediate!((tx) => resolveAINodeOwnerInTx(tx, {
				flow_run_id: first!.flow_run_id, graph_node_id: "worker", node_run_id: nodeRunId,
				parent_actor_id: "actor_captain", actor_id: `actor_again_${suffix}`, conversation_id: `conversation_again_${suffix}`,
				created_at: "2026-10-29T00:00:00.000Z",
			}));
			expect(resolve(first!.node_run_id, "a").conversationId).toBe(first!.conversation_id);
			expect(resolve(second!.node_run_id, "b").conversationId).toBe(second!.conversation_id);
			expect(owners(f)).toHaveLength(2);
			// A visit owner must name a NodeRun of the same Run and node.
			expect(() => f.db.sqlite.prepare(`INSERT INTO ai_node_owners (flow_run_id, graph_node_id, node_run_id, actor_id, conversation_id, created_at)
				VALUES (?, 'build', ?, NULL, 'conversation_captain', 'x')`).run(first!.flow_run_id, first!.node_run_id)).toThrow("AINode visit owner must name a NodeRun");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("repairs a visit rejected by its output Guard in a new Conversation that opens with the visit's message", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start")
			.typeScriptNode("build", { code: `return "VISIT_MESSAGE_1";` })
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "Return ship.", conversation_scope: "visit", output_guard: {
				expression: { kind: "check", checker: { kind: "enum", input: { kind: "control_handoff" }, values: ["ship"] } },
			} }).end("end")
			.edge("s", "start", "build").edge("msg", "build", "worker", { input_name: "message" })
			.edge("e", "worker", "end").build(), (ignoredRequest, ordinal) => ordinal === 1 ? "draft" : "ship");
		try {
			await f.run();
			expect(f.adapter.requests).toHaveLength(2);
			const [first, repair] = f.adapter.requests;
			expect(repair?.provenance.conversation_id).not.toBe(first?.provenance.conversation_id);
			expect(repair?.provenance.node_run_id).not.toBe(first?.provenance.node_run_id);
			expect(repair?.input.some((item) => item.tool_result?.toolCallId === "complete_1")).toBe(false);
			const text = requestText(repair);
			expect(text).toContain("VISIT_MESSAGE_1");
			expect(text).toContain("output_guard");
			const turns = workerTurns(f);
			expect(turns.map((turn) => turn.parent_turn_id)).toEqual([null, null]);
			expect(owners(f).map((owner) => owner.node_run_id)).toEqual(turns.map((turn) => turn.node_run_id));
			expect(f.db.sqlite.prepare("SELECT node.attempt, result.json_body FROM node_results result JOIN node_runs node USING(node_run_id) WHERE node.graph_node_id='worker'").all())
				.toEqual([{ attempt: 2, json_body: '{"text":"ship"}' }]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("does not carry a visit Conversation into a continued Run", async () => {
		const f = await redesignFixture(visitLoop({ scope: "visit", visits: 3, gate: true }), (ignoredRequest, ordinal) => `answer ${ordinal}`);
		try {
			const started = await f.start();
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId })).terminalStatus).toBe("failed");
			const failedCheck = (f.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='check' AND status='failed'")
				.get(started.flowRunId) as { node_run_id: string }).node_run_id;
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_visit", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: failedCheck, initialVariables: { gate: "open" },
			});
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus).toBe("succeeded");
			await f.services.agentRuntime.waitForIdle();
			const turns = workerTurns(f);
			expect(turns.map((turn) => turn.flow_run_id)).toEqual([started.flowRunId, started.flowRunId, continued.flowRunId]);
			expect(new Set(turns.map((turn) => turn.conversation_id)).size).toBe(3);
			const third = requestText(f.adapter.requests[2]);
			expect(third).toContain("VISIT_MESSAGE_3");
			expect(third).not.toContain("VISIT_MESSAGE_2");
			expect(owners(f).map((owner) => owner.node_run_id)).toEqual(turns.map((turn) => turn.node_run_id));
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});
