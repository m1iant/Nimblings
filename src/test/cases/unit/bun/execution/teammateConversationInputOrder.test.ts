import { describe, expect, it } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import { type AdapterStreamInput, type ModelRequest, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	ensureTeammateConversation,
	ensureCaptainActorConversation,
	readCommandQueueStateSync,
	readCommandByClientIdSync,
	readQueueManagementEffectSync,
	submitCommand,
	submitQueueManagementCommand,
} from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";

class ChatAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(private readonly first: Promise<void>) {
		super({ id: "teammate-input-order" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		if (this.requests.length === 1) await this.first;
		yield { kind: "text_delta", text: `reply ${this.requests.length}` };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

describe("Teammate Conversation input order", () => {
	it("answers sidebar chat and AINode-page messages in acceptance order, behind a Hold", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db);
		const gate = steerGate();
		const adapter = new ChatAdapter(gate.promise);
		const services = createAINodeExecutionServices({
			db, adapter, model: { provider_id: adapter.id, model_id: "test" },
			ids: createDeterministicIdSource("teammate-input-order"),
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")),
		});
		const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer" });
		const scope = `conversation:${conversationId}`;
		const sidebar = (id: string) => submitAgentDirectMessage({ db, conversationId, clientCommandId: id, text: id });
		const page = (id: string) => submitCommand(db, { client_command_id: id, command_type: "ainode.send_message", conversation_id: conversationId, input: { text: id } });
		const queue = (type: "queue.hold" | "queue.release") => submitQueueManagementCommand(db, { command_type: type, client_command_id: type,
			queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq });
		const turnInputs = () => (db.sqlite.prepare(`SELECT input.text_body, turn_row.status FROM turns turn_row
			JOIN conversation_items input ON input.item_id=turn_row.input_item_id WHERE turn_row.conversation_id=? ORDER BY turn_row.turn_ordinal`)
			.all(conversationId) as Array<{ text_body: string; status: string }>);
		try {
			expect(sidebar("CHAT_0")).toMatchObject({ queued: false });
			const first = services.agentRuntime.drainReadyTurns();
			await expect.poll(() => adapter.requests.length, { message: "the first chat reply is running" }).toBe(1);
			// While the Teammate is busy, the two entries alternate.
			expect(page("PAGE_A")).toMatchObject({ kind: "accepted", command: { status: "queued" } });
			expect(sidebar("CHAT_B")).toMatchObject({ queued: true });
			expect(page("PAGE_C")).toMatchObject({ kind: "accepted", command: { status: "queued" } });
			expect(sidebar("CHAT_D")).toMatchObject({ queued: true });
			expect(queue("queue.hold").kind).toBe("accepted");
			gate.release();
			await first;
			await services.agentRuntime.waitForIdle();
			await services.agentRuntime.drainReadyTurns();
			// The held head blocks the sidebar messages accepted after it too.
			expect(turnInputs()).toEqual([{ text_body: "CHAT_0", status: "completed" }]);
			expect(adapter.requests).toHaveLength(1);
			expect(queue("queue.release").kind).toBe("accepted");
			for (let round = 0; round < 8 && adapter.requests.length < 5; round += 1) {
				await services.agentRuntime.drainReadyTurns();
				await services.agentRuntime.waitForIdle();
			}
			expect(turnInputs()).toEqual(["CHAT_0", "PAGE_A", "CHAT_B", "PAGE_C", "CHAT_D"].map((textBody) => ({ text_body: textBody, status: "completed" })));
			expect(adapter.requests.map((request) => request.provenance.turn_id)).toEqual(
				(db.sqlite.prepare("SELECT turn_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal").all(conversationId) as Array<{ turn_id: string }>).map((row) => row.turn_id));
		} finally {
			gate.release();
			await services.agentRuntime.stop();
		}
	});

	it.each([
		{ edit: false, expected: ["CHAT_0", "PAGE_3", "PAGE_1", "CHAT_2"] },
		{ edit: true, expected: ["CHAT_0", "PAGE_3", "PAGE_1_EDITED", "CHAT_2"] },
	])("keeps one order after Move (edit=$edit) reorders the queued AINode-page messages around a sidebar message", async ({ edit, expected }) => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db);
		const gate = steerGate();
		const adapter = new ChatAdapter(gate.promise);
		const services = createAINodeExecutionServices({
			db, adapter, model: { provider_id: adapter.id, model_id: "test" },
			ids: createDeterministicIdSource("teammate-input-reorder"),
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")),
		});
		const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer" });
		const scope = `conversation:${conversationId}`;
		const page = (id: string) => submitCommand(db, { client_command_id: id, command_type: "ainode.send_message", conversation_id: conversationId, input: { text: id } });
		const manage = (id: string, request: Record<string, unknown>) => {
			const result = submitQueueManagementCommand(db, { ...request, client_command_id: id, queue_scope: scope,
				expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq } as Parameters<typeof submitQueueManagementCommand>[1]);
			if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
			return result.command;
		};
		try {
			expect(submitAgentDirectMessage({ db, conversationId, clientCommandId: "CHAT_0", text: "CHAT_0" })).toMatchObject({ queued: false });
			const first = services.agentRuntime.drainReadyTurns();
			await expect.poll(() => adapter.requests.length).toBe(1);
			const c1 = page("PAGE_1");
			expect(submitAgentDirectMessage({ db, conversationId, clientCommandId: "CHAT_2", text: "CHAT_2" })).toMatchObject({ queued: true });
			const c2 = page("PAGE_3");
			if (c1.kind !== "accepted" || c2.kind !== "accepted") throw new Error("page messages were not accepted");
			manage("move_page_3", { command_type: "queue.item.move", target_command_id: c2.command.command_id, before_command_id: c1.command.command_id });
			let page1Command = c1.command.command_id;
			if (edit) {
				const edited = manage("edit_page_1", { command_type: "queue.item.edit", target_command_id: c1.command.command_id, input_content: { parts: [{ type: "text", text: "PAGE_1_EDITED" }] } });
				const effect = readQueueManagementEffectSync(db, edited.command_id)?.effect;
				expect(effect).toMatchObject({ event_type: "queue.item.edited", old_command_id: c1.command.command_id, effective_position: 2 });
				if (effect?.event_type !== "queue.item.edited") throw new Error("Missing Edit replacement");
				page1Command = effect.replacement_command_id;
			}
			// Sidebar and node-page messages are all commands now. Move changes their shared
			// queue order; Edit's replacement keeps the edited message's position.
			expect(readCommandQueueStateSync(db, scope).ordered_command_ids).toEqual([
				c2.command.command_id, page1Command, readCommandByClientIdSync(db, "CHAT_2")!.command_id,
			]);
			gate.release();
			await first;
			for (let round = 0; round < 8 && adapter.requests.length < 4; round += 1) {
				await services.agentRuntime.drainReadyTurns();
				await services.agentRuntime.waitForIdle();
			}
			// Execution follows exactly the public queue order checked before dispatch.
			expect(db.sqlite.prepare(`SELECT input.text_body, input.json_body, turn_row.status FROM turns turn_row
				JOIN conversation_items input ON input.item_id=turn_row.input_item_id WHERE turn_row.conversation_id=? ORDER BY turn_row.turn_ordinal`)
				.all(conversationId).map((row) => {
					const typed = row as { text_body: string | null; json_body: string | null; status: string };
					return [typed.text_body ?? JSON.parse(typed.json_body ?? "null")?.parts?.[0]?.text, typed.status];
				})).toEqual(expected.map((text) => [text, "completed"]));
			expect(readCommandQueueStateSync(db, scope).pending_count).toBe(0);
		} finally {
			gate.release();
			await services.agentRuntime.stop();
		}
	});
});
