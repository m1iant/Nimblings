import { describe, expect, it } from "vitest";
import { AI_NODE_NO_MESSAGE_TEXT } from "../../../../../prompts";
import { submitCommand, type SessionDbHandle } from "../../../../../storage";
import type { ModelRequest } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";

function graph(named: boolean) {
	return createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } }).start("start")
		.aiNode("worker", { context_mode: "fresh", initial_prompt: "Original node assignment", ...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) })
		.end("end").edge("start_worker", "start", "worker").edge("worker_end", "worker", "end").build();
}
function currentInput(db: SessionDbHandle, request: ModelRequest): string {
	return (db.sqlite.prepare("SELECT item.text_body FROM turns turn JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?")
		.get(request.provenance.turn_id!) as { text_body: string }).text_body;
}
function send(db: SessionDbHandle, conversationId: string, command: string, text: string, itemId?: string) {
	return submitCommand(db, { command_type: "ainode.send_message", conversation_id: conversationId, client_command_id: command, input: { text },
		...(itemId ? { server_ids: { command_id: `command_${command}`, input_item_id: itemId } } : {}) });
}

describe("normalized AINode Conversation FIFO", () => {
	it.each([false, true])("publishes the %s named node result before running accepted direct-chat Turns in FIFO order", async (named) => {
		const gate = steerGate();
		const order: string[] = [];
		let active = 0;
		let peak = 0;
		let db!: SessionDbHandle;
		const f = await redesignFixture(graph(named), async (request) => {
			peak = Math.max(peak, ++active);
			const input = currentInput(db, request);
			order.push(input);
			if (request.provenance.node_run_id) await gate.promise;
			else {
				// A queued user message cannot delay publication or become another result for this node.
				expect(db.sqlite.prepare("SELECT json_body FROM node_results").all()).toEqual([{ json_body: '{"text":"NODE_RESULT"}' }]);
				// Chat lists the Teammate's node tools too (the same list in every Turn); calling them here is refused.
				expect(request.tools?.some((tool) => tool.id.startsWith("tool:flow.variables."))).toBe(true);
			}
			active--;
			return request.provenance.node_run_id ? "NODE_RESULT" : `Answer to ${input}`;
		}, { teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) });
		db = f.db;
		const started = await f.start();
		const running = f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		try {
			await expect.poll(() => f.adapter.requests.length).toBe(1);
			const conversation = f.adapter.requests[0]!.provenance.conversation_id!;
			for (const [index, text] of ["First question", "Second question", "Third question"].entries()) {
				const accepted = send(db, conversation, `question_${index}`, text);
				expect(accepted.kind).toBe("accepted");
				expect(send(db, conversation, `question_${index}`, text).kind).toBe("idempotent");
				expect(send(db, conversation, `question_${index}`, "Changed payload").kind).toBe("conflict");
			}
			expect(f.adapter.requests).toHaveLength(1);
			gate.release();
			expect((await running).result).toMatchObject({ kind: "terminal", status: "succeeded" });
			await f.services.agentRuntime.drainReadyTurns();
			await f.services.agentRuntime.waitForIdle();
			expect(peak).toBe(1);
			expect(order, JSON.stringify(db.sqlite.prepare("SELECT client_command_id,status,failure_code FROM commands ORDER BY client_command_id").all())).toEqual([AI_NODE_NO_MESSAGE_TEXT, "First question", "Second question", "Third question"]);
			const turns = db.sqlite.prepare("SELECT turn_id,node_run_id,status,conversation_id FROM turns ORDER BY turn_ordinal").all() as Array<{ turn_id: string; node_run_id: string | null; status: string; conversation_id: string }>;
			expect(turns.map((turn) => turn.status)).toEqual(["completed", "completed", "completed", "completed"]);
			expect(turns.filter((turn) => turn.node_run_id)).toHaveLength(1);
			expect(new Set(turns.map((turn) => turn.conversation_id))).toEqual(new Set([conversation]));
			expect(f.adapter.requests.map((request) => request.provenance.turn_id)).toEqual(turns.map((turn) => turn.turn_id));
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results").get()).toEqual({ count: 1 });
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		} finally { gate.release(); await running; await f.services.agentRuntime.stop(); }
	});

	it("orders actual direct-chat history by accepted Item ordinal despite reverse lexical IDs", async () => {
		let db!: SessionDbHandle;
		const f = await redesignFixture(graph(true), (request) => request.provenance.node_run_id ? "NODE_RESULT" : `Reply: ${currentInput(db, request)}`,
			{ teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) });
		db = f.db;
		await f.run();
		const conversation = f.adapter.requests[0]!.provenance.conversation_id!;
		for (const [id, text] of [["z_first", "First input"], ["m_second", "Second input"], ["a_third", "Third input"]]) {
			expect(send(db, conversation, id!, text!, `item_${id}`).kind).toBe("accepted");
		}
		await f.services.agentRuntime.drainReadyTurns();
		await f.services.agentRuntime.waitForIdle();
		expect(f.adapter.requests).toHaveLength(4);
		const inputIds = new Set((db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE conversation_id=? AND item_kind='user_input'").all(conversation) as Array<{ item_id: string }>).map((item) => item.item_id));
		const history = f.adapter.requests.at(-1)!.input.filter((item) => item.layer === "owning_actor_history" && inputIds.has(item.provenance?.ref ?? "")).map((item) => item.text);
		expect(history).toEqual([AI_NODE_NO_MESSAGE_TEXT, "First input", "Second input", "Third input"]);
		expect(f.adapter.requests.at(-1)!.input.find((item) => item.layer === "node_tasks")?.text).toContain("Original node assignment");
		expect(f.adapter.requests.at(-1)!.input.some((item) => item.title === "Earlier work by this Teammate")).toBe(false);
		expect(db.sqlite.prepare("SELECT json_body FROM node_results").all()).toEqual([{ json_body: '{"text":"NODE_RESULT"}' }]);
		await f.services.agentRuntime.stop();
	});

	it("keeps the named Teammate available for a new direct chat after its Flow is stopped", async () => {
		const gate = steerGate();
		const f = await redesignFixture(graph(true), async (request) => {
			if (request.provenance.node_run_id) { await gate.promise; return "Obsolete node result"; }
			return "Direct reply after Stop";
		}, { teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) });
		const started = await f.start();
		const running = f.services.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		try {
			await expect.poll(() => f.adapter.requests.length).toBe(1);
			const conversation = f.adapter.requests[0]!.provenance.conversation_id!;
			await f.services.executionControlService.cancelFlowRun({ flowRunId: started.flowRunId, clientCommandId: "stop", requestedBy: { actorId: "actor_captain" } });
			gate.release();
			expect((await running).result).toMatchObject({ kind: "terminal", status: "cancelled" });
			expect(send(f.db, conversation, "after_stop", "Independent follow-up").kind).toBe("accepted");
			await f.services.agentRuntime.drainReadyTurns();
			await f.services.agentRuntime.waitForIdle();
			expect(f.adapter.requests).toHaveLength(2);
			expect(f.adapter.requests[1]!.provenance.node_run_id).toBeUndefined();
			expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results").get()).toEqual({ count: 0 });
			expect(f.db.sqlite.prepare("SELECT closed_at FROM conversations WHERE conversation_id=?").get(conversation)).toEqual({ closed_at: null });
		} finally { gate.release(); await running; await f.services.agentRuntime.stop(); }
	});
});
