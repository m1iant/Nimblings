import { describe, expect, it } from "vitest";
import { submitCommand } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { admitSteer, steerGate } from "../../../../support/fixtures/steerRuntime.support";
import { testTime } from "../../../../support/common/testTime";

describe("Teammate chat while its AINode is paused", () => {
	it.each([false, true])("pauses the %s named Teammate, runs direct chat and publishes once after Continue", async (named) => {
		const original = steerGate();
		const finishChat = steerGate();
		const draft = createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } })
			.start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "Original node task",
				...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) }).end("end")
			.edge("start_worker", "start", "worker").edge("worker_end", "worker", "end").build();
		const f = await redesignFixture(draft, async (request, ordinal) => {
			if (ordinal === 1) { await original.promise; return { tool_call_id: "list_before_pause", tool_id: "tool:flow.variables.list", arguments_json: {} }; }
			if (!request.provenance.node_run_id) { await finishChat.promise; return "CHAT_REPLY_918"; }
			expect(requestText(request)).toContain("CHAT_REPLY_918");
			return "resumed node result";
		}, { teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) });
		const started = await f.start();
		const running = f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		try {
			await expect.poll(() => f.adapter.requests.length, { message: "original node ModelCall starts" }).toBe(1);
			const first = f.adapter.requests[0]?.provenance;
			if (!first?.conversation_id || !first.turn_id || !first.node_run_id) throw new Error("Missing node Turn provenance");
			await f.services.executionControlService.pauseFlowRun({ flowRunId: started.flowRunId,
				clientCommandId: "pause_conversation", requestedBy: { actorId: "actor_captain" } });
			original.release();
			const state = () => f.db.sqlite.prepare("SELECT flow.status AS flow_status,node.status AS node_status,turn.status AS turn_status FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id WHERE turn.turn_id=?").get(first.turn_id!);
			await expect.poll(state, { message: "the successful call reaches the Flow Pause boundary" }).toEqual({ flow_status: "paused", node_status: "paused", turn_status: "paused" });
			expect(f.db.sqlite.prepare("SELECT event_type FROM events WHERE subject_id=? AND event_type='node_run.paused'").all(first.node_run_id)).toEqual([{ event_type: "node_run.paused" }]);
			expect(f.db.sqlite.prepare("SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=?").all(first.turn_id)).toEqual([{ outcome: "success" }]);
			expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results").get()).toEqual({ count: 0 });
			const sent = submitCommand(f.db, { command_type: "ainode.send_message", conversation_id: first.conversation_id,
				client_command_id: "direct_chat", input: { text: "CHAT_REQUEST_517" } });
			expect(sent.kind, JSON.stringify(sent)).toBe("accepted");
			const direct = f.services.agentRuntime.drainReadyTurns();
			await expect.poll(() => f.adapter.requests.length, { message: "direct chat starts while node is paused", timeout: testTime(1500) }).toBe(2);
			// Chat lists the Teammate's node tools too (one tool list for the conversation); a call here is refused.
			expect(f.adapter.requests[1]?.tools?.some((tool) => tool.id.startsWith("tool:flow.variables."))).toBe(true);
			await f.services.executionControlService.resumeFlowRun({ flowRunId: started.flowRunId, clientCommandId: "continue_node", requestedBy: { actorId: "actor_captain" } });
			expect(f.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(first.turn_id)).toEqual({ status: "queued" });
			finishChat.release();
			await direct;
			await f.services.agentRuntime.waitForIdle();
			await expect.poll(() => ({ state: state(), failures: f.db.sqlite.prepare("SELECT error_json FROM node_runs WHERE status='failed'").all() }), { message: "chat completion wakes the original node without another command", timeout: testTime(2000) }).toEqual({ state: { flow_status: "succeeded", node_status: "succeeded", turn_status: "completed" }, failures: [] });
			expect(f.adapter.requests).toHaveLength(3);
			expect(f.adapter.requests.at(-1)?.provenance.turn_id).toBe(first.turn_id);
			expect(f.db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").all(first.node_run_id)).toEqual([{ json_body: '{"text":"resumed node result"}' }]);
			expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='node_result.published' AND subject_id IN (SELECT node_result_id FROM node_results WHERE node_run_id=?)").get(first.node_run_id)).toEqual({ count: 1 });
		} finally {
			original.release(); finishChat.release();
			const flowRun = f.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string };
			if (!["succeeded", "failed", "cancelled", "interrupted"].includes(flowRun.status)) {
				await f.services.executionControlService.cancelFlowRun({ flowRunId: started.flowRunId, clientCommandId: "cleanup_paused_test", requestedBy: { actorId: "actor_captain" } });
			}
			await running;
			await f.services.agentRuntime.stop();
		}
	});

	it("keeps Guides on the resumed node Turn after Flow Pause, finished chat and Continue", async () => {
		const held = [steerGate(), steerGate(), steerGate()];
		const count = (text: string, mark: string) => text.split(mark).length - 1;
		const draft = createGraphFixtureBuilder().start("start")
			.typeScriptNode("producer", { code: `return "NODE_INPUT_833"` })
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "Original node task" }).end("end")
			.edge("start_producer", "start", "producer").edge("input", "producer", "worker", { input_name: "message" })
			.edge("worker_end", "worker", "end").build();
		let db!: Awaited<ReturnType<typeof redesignFixture>>["db"];
		const f = await redesignFixture(draft, async (request, ordinal) => {
			const text = requestText(request);
			if (!request.provenance.node_run_id) return "CHAT_REPLY_918";
			if (ordinal === 1) {
				admitSteer(db, request.provenance.turn_id as string, "guide_first", "GUIDE_FIRST_210");
				return { tool_call_id: "list_1", tool_id: "tool:flow.variables.list", arguments_json: {} };
			}
			if (ordinal === 2) { await held[0]?.promise; return { tool_call_id: "list_2", tool_id: "tool:flow.variables.list", arguments_json: {} }; }
			// The rebuilt history after Continue holds the node input, both Guides and the chat exactly once.
			for (const mark of ["NODE_INPUT_833", "GUIDE_FIRST_210", "CHAT_REQUEST_517", "CHAT_REPLY_918"]) expect(count(text, mark), mark).toBe(1);
			if (ordinal === 4) { await held[1]?.promise; return { tool_call_id: "list_4", tool_id: "tool:flow.variables.list", arguments_json: {} }; }
			expect(count(text, "GUIDE_SECOND_377")).toBe(1);
			if (ordinal === 5) { await held[2]?.promise; return { tool_call_id: "list_5", tool_id: "tool:flow.variables.list", arguments_json: {} }; }
			return "resumed node result";
		});
		db = f.db;
		const started = await f.start();
		const runners = [f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId })];
		const state = (turnId: string) => f.db.sqlite.prepare("SELECT flow.status AS flow_status,node.status AS node_status,turn.status AS turn_status FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id WHERE turn.turn_id=?").get(turnId);
		const paused = { flow_status: "paused", node_status: "paused", turn_status: "paused" };
		try {
			await expect.poll(() => f.adapter.requests.length, { message: "the Guide-driven second node call starts" }).toBe(2);
			const node = f.adapter.requests[0]?.provenance;
			if (!node?.conversation_id || !node.turn_id || !node.node_run_id) throw new Error("Missing node Turn provenance");
			const pause = (clientCommandId: string) => f.services.executionControlService.pauseFlowRun({ flowRunId: started.flowRunId,
				clientCommandId, requestedBy: { actorId: "actor_captain" } });
			expect(await pause("pause_first")).toMatchObject({ status: "completed" });
			held[0]?.release();
			await expect.poll(() => state(node.turn_id as string)).toEqual(paused);
			const sent = submitCommand(f.db, { command_type: "ainode.send_message", conversation_id: node.conversation_id,
				client_command_id: "direct_chat", input: { text: "CHAT_REQUEST_517" } });
			expect(sent.kind, JSON.stringify(sent)).toBe("accepted");
			await f.services.agentRuntime.drainReadyTurns();
			await f.services.agentRuntime.waitForIdle();
			expect(f.db.sqlite.prepare("SELECT status, node_run_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal").all(node.conversation_id))
				.toEqual([{ status: "paused", node_run_id: node.node_run_id }, { status: "completed", node_run_id: null }]);
			await f.services.executionControlService.resumeFlowRun({ flowRunId: started.flowRunId, clientCommandId: "continue_first", requestedBy: { actorId: "actor_captain" } });
			runners.push(f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId }));
			await expect.poll(() => f.adapter.requests.length, { message: "the resumed node call starts after the finished chat" }).toBe(4);
			expect(f.adapter.requests[3]?.provenance.turn_id).toBe(node.turn_id);
			// The resumed Turn is older than the finished chat Turn, yet it is the Conversation's working Turn.
			admitSteer(f.db, node.turn_id, "guide_second", "GUIDE_SECOND_377");
			held[1]?.release();
			await expect.poll(() => f.adapter.requests.length, { message: "the second Guide reaches the next node call" }).toBe(5);
			expect(await pause("pause_second")).toMatchObject({ status: "completed" });
			held[2]?.release();
			await expect.poll(() => state(node.turn_id as string)).toEqual(paused);
			await f.services.executionControlService.resumeFlowRun({ flowRunId: started.flowRunId, clientCommandId: "continue_second", requestedBy: { actorId: "actor_captain" } });
			runners.push(f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId }));
			await expect.poll(() => state(node.turn_id as string), { timeout: testTime(2000) }).toEqual({ flow_status: "succeeded", node_status: "succeeded", turn_status: "completed" });
			expect(f.adapter.requests).toHaveLength(6);
			expect(f.db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").all(node.node_run_id)).toEqual([{ json_body: '{"text":"resumed node result"}' }]);
		} finally {
			for (const gate of held) gate.release();
			const flowRun = f.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId) as { status: string };
			if (!["succeeded", "failed", "cancelled", "interrupted"].includes(flowRun.status)) {
				await f.services.executionControlService.cancelFlowRun({ flowRunId: started.flowRunId, clientCommandId: "cleanup_resumed_test", requestedBy: { actorId: "actor_captain" } });
			}
			await Promise.allSettled(runners);
			await f.services.agentRuntime.stop();
		}
	});
});
