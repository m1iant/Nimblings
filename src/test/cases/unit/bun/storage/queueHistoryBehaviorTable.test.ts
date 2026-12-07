import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { openIdleWorld, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import type { QueueManagementRequest } from "../../../../../core/contracts/queueManagement";

type Action = QueueManagementRequest extends infer R ? R extends QueueManagementRequest
	? Omit<R, "queue_scope" | "expected_snapshot_event_seq" | "client_command_id"> : never : never;
describe("queue history is a durable ordered product state", () => {
	it("accept A/B/C, move C, edit B, cancel A, Hold, reopen and Release", async () => {
		const world = await openIdleWorld(), scope = `conversation:${CAPTAIN_HANDLE.conversationId}`;
		const manage = (id: string, action: Action) => {
			const result = storage.submitQueueManagementCommand(world.db, { ...action, queue_scope: scope, client_command_id: id,
				expected_snapshot_event_seq: storage.readCommandQueueStateSync(world.db, scope).snapshot_event_seq, now: world.tick() });
			if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
			return result.command;
		};
		const ids: Record<string, string> = {}, snapshots: Array<ReturnType<typeof storage.readCommandQueueStateSync>> = [];
		const rows = [
			{ name: "A", order: ["A"], head: "A", pending: 1, held: false },
			{ name: "B", order: ["A", "B"], head: "A", pending: 2, held: false },
			{ name: "C", order: ["A", "B", "C"], head: "A", pending: 3, held: false },
			{ name: "move", order: ["C", "A", "B"], head: "C", pending: 3, held: false },
			{ name: "edit", order: ["C", "A", "B-edited"], head: "C", pending: 3, held: false },
			{ name: "cancel", order: ["C", "B-edited"], head: "C", pending: 2, held: false },
			{ name: "hold", order: ["C", "B-edited"], head: "C", pending: 2, held: true },
			{ name: "reopen", order: ["C", "B-edited"], head: "C", pending: 2, held: true },
			{ name: "release", order: ["C", "B-edited"], head: "C", pending: 2, held: false },
		];
		let hold: { command_id: string; event_seq: number; reason: { kind: "user" } } | undefined;
		for (const row of rows) {
			let command: storage.CommandRecord | undefined;
			switch (row.name) {
				case "A": case "B": case "C": {
					const result = storage.submitCommand(world.db, { command_type: "captain.send_message", client_command_id: row.name,
						conversation_id: CAPTAIN_HANDLE.conversationId, input: { text: row.name }, now: world.tick() });
					if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
					command = result.command; ids[row.name] = command.command_id; break;
				}
				case "move": command = manage("move", { command_type: "queue.item.move", target_command_id: ids.C!, before_command_id: ids.A! }); break;
				case "edit": command = manage("edit", { command_type: "queue.item.edit", target_command_id: ids.B!, input_content: { parts: [{ type: "text", text: "B edited" }] } }); break;
				case "cancel": command = manage("cancel", { command_type: "queue.item.cancel", target_command_id: ids.A! }); break;
				case "hold": command = manage("hold", { command_type: "queue.hold" }); break;
				case "reopen": world.db = await reopenTempSessionDb(world.db); break;
				case "release": command = manage("release", { command_type: "queue.release" }); break;
			}
			if (row.name === "edit") {
				const effect = storage.readQueueManagementEffectSync(world.db, command!.command_id)?.effect;
				if (effect?.event_type !== "queue.item.edited") throw new Error("Missing edit publication");
				ids["B-edited"] = effect.replacement_command_id;
				expect(ids["B-edited"]).not.toBe(ids.B);
				expect(storage.readCommandByIdSync(world.db, ids.B!)?.status).toBe("cancelled");
			}
			// Event identity is raw publication evidence, not another queue-state calculation.
			const event = command ? world.db.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events WHERE subject_kind='command' AND subject_id=?").get(command.command_id) as { seq: number } : undefined;
			if (row.name === "hold") hold = { command_id: command!.command_id, event_seq: event!.seq, reason: { kind: "user" } };
			const expected = { queue_scope: scope, snapshot_event_seq: event?.seq ?? snapshots.at(-1)!.snapshot_event_seq,
				held: row.held, ordered_command_ids: row.order.map(key => ids[key]), pending_count: row.pending,
				head_command_id: ids[row.head], ...(row.held ? { hold } : { automatic_head_command_id: ids[row.head] }) };
			expect(storage.readCommandQueueStateSync(world.db, scope), row.name).toEqual(expected);
			expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope), row.name).toEqual(row.held ? undefined : ids[row.head]);
			expect(storage.readSessionHeldQueuesSync(world.db), row.name).toEqual(row.held ? [{ queue_scope: scope,
				snapshot_event_seq: expected.snapshot_event_seq, pending_count: row.pending,
				owner: { kind: "captain", actor_id: CAPTAIN_HANDLE.actorId, conversation_id: CAPTAIN_HANDLE.conversationId }, hold }] : []);
			snapshots.push(expected);
			for (const previous of snapshots) expect(storage.readCommandQueueStateSync(world.db, scope, { throughEventSeq: previous.snapshot_event_seq })).toEqual(previous);
		}
		const b = storage.readCommandByIdSync(world.db, ids["B-edited"]!)!;
		expect(storage.readAcceptedInputContentSync(world.db, b.input_item_id!)).toEqual({ item_id: b.input_item_id, conversation_id: CAPTAIN_HANDLE.conversationId,
			text: "B edited", parts: [{ type: "text", text: "B edited" }] });
		expect(world.db.sqlite.prepare("SELECT text_body,json_body FROM conversation_items WHERE item_id=?").get(b.input_item_id!))
			.toEqual({ text_body: "B edited", json_body: null });
	});
	it("an empty queue's manual Hold survives reopen and blocks its newly accepted input", async () => {
		const world = await openIdleWorld(), scope = `conversation:${CAPTAIN_HANDLE.conversationId}`;
		const held = storage.submitQueueManagementCommand(world.db, { command_type: "queue.hold", client_command_id: "hold_empty", queue_scope: scope, expected_snapshot_event_seq: 0, now: world.tick() });
		if (held.kind !== "accepted") throw new Error(JSON.stringify(held));
		const heldEvent = world.db.sqlite.prepare("SELECT event_seq FROM events WHERE subject_id=? AND event_type='queue.held'").get(held.command.command_id) as { event_seq: number };
		const hold = { command_id: held.command.command_id, event_seq: heldEvent.event_seq, reason: { kind: "user" as const } };
		expect(storage.readCommandQueueStateSync(world.db, scope).hold).toEqual(hold);
		world.db = await reopenTempSessionDb(world.db);
		const sent = storage.submitCommand(world.db, { command_type: "captain.send_message", client_command_id: "later", conversation_id: CAPTAIN_HANDLE.conversationId, input: { text: "later" }, now: world.tick() });
		if (sent.kind !== "accepted") throw new Error(JSON.stringify(sent));
		const acceptedEvent = world.db.sqlite.prepare("SELECT event_seq FROM events WHERE subject_id=? AND event_type='command.accepted'").get(sent.command.command_id) as { event_seq: number };
		expect(storage.readCommandQueueStateSync(world.db, scope)).toEqual({ queue_scope: scope, snapshot_event_seq: acceptedEvent.event_seq, held: true, hold,
			ordered_command_ids: [sent.command.command_id], head_command_id: sent.command.command_id, pending_count: 1 });
		expect(storage.readAutomaticConversationInputCommandIdSync(world.db, scope)).toBeUndefined();
		const applied = storage.applyQueuedCommand(world.db, sent.command.command_id, { turn_id: "must_not_start" }, world.tick());
		expect({ status: applied.status, turn: applied.applied_turn_id }).toEqual({ status: "queued", turn: null });
		expect(world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_id='must_not_start'").all()).toEqual([]);
	});
});
