import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { addAdmissionGraph } from "../../../../support/fixtures/storage/admissionRuleMatrix";
import { addTeammate, openIdleWorld, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";

const captainScope = "conversation:conversation_captain";
function manage(world: IdleWorld, action: "hold" | "release", scope = captainScope, id = action as string) {
	const result = storage.submitQueueManagementCommand(world.db, { command_type: `queue.${action}`,
		client_command_id: id, queue_scope: scope,
		expected_snapshot_event_seq: storage.readCommandQueueStateSync(world.db, scope).snapshot_event_seq, now: world.tick() });
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	return result.command;
}
function send(world: IdleWorld, id: string) {
	const result = storage.submitCommand(world.db, { command_type: "captain.send_message", client_command_id: id,
		conversation_id: "conversation_captain", input: { text: id }, now: world.tick() });
	expect(result.kind).toBe("accepted");
}
const changes = (world: IdleWorld) => world.db.sqlite.prepare("SELECT total_changes() AS n").get();

describe("page Hold facts use exact durable causes without executing controls", () => {
	it("a manual Hold is user-caused, even when its client ID imitates an automatic Hold", async () => {
		const world = await openIdleWorld();
		expect(storage.readSessionHeldQueuesSync(world.db)).toEqual([]);
		const command = manage(world, "hold", captainScope, "session_stop_hold_fake_conversation:conversation_captain");
		const before = changes(world);
		expect(storage.readCommandQueueStateSync(world.db, captainScope).hold).toEqual({ command_id: command.command_id,
			event_seq: expect.any(Number), reason: { kind: "user" } });
		expect(storage.readSessionHeldQueuesSync(world.db)).toEqual([{ queue_scope: captainScope,
			snapshot_event_seq: expect.any(Number), pending_count: 0,
			owner: { kind: "captain", actor_id: "actor_captain", conversation_id: "conversation_captain" },
			hold: { command_id: command.command_id, event_seq: expect.any(Number), reason: { kind: "user" } } }]);
		expect(changes(world)).toEqual(before);
	});
	it("keeps the held scope visible when its owner closes, without claiming Release is permitted", async () => {
		const world = await openIdleWorld(), owner = addTeammate(world, "closed");
		const scope = `conversation:${owner.conversationId}`;
		const command = manage(world, "hold", scope);
		storage.closeConversation(world.db, owner.conversationId, world.tick());
		const before = changes(world);
		expect(storage.readSessionHeldQueuesSync(world.db)).toEqual([{ queue_scope: scope, owner: null,
			snapshot_event_seq: expect.any(Number), pending_count: 0,
			hold: { command_id: command.command_id, event_seq: expect.any(Number), reason: { kind: "user" } } }]);
		expect(changes(world)).toEqual(before);
		const release = storage.submitQueueManagementCommand(world.db, { command_type: "queue.release", client_command_id: "closed-release",
			queue_scope: scope, expected_snapshot_event_seq: storage.readCommandQueueStateSync(world.db, scope).snapshot_event_seq, now: world.tick() });
		expect(release).toMatchObject({ kind: "rejected", code: "queue_scope_unavailable" });
	});
	for (const kind of ["stop", "kill"] as const) it(`${kind}: exact action attribution survives empty queues and a later manual Hold overrides it`, async () => {
		const world = await openIdleWorld(); send(world, "pending");
		const result = storage.submitSessionStop(world.db, { kind, client_command_id: "automatic", requested_by: { kind: "user" }, now: world.tick() });
		if (result.kind !== "applied") throw new Error(JSON.stringify(result));
		const held = storage.readCommandQueueStateSync(world.db, captainScope);
		expect(held.hold?.reason).toEqual({ kind, stop_action_id: result.action.stop_action_id });
		const before = changes(world);
		expect(storage.readSessionHeldQueuesSync(world.db)).toEqual([{ queue_scope: captainScope, snapshot_event_seq: held.snapshot_event_seq,
			owner: storage.readQueueScopeOwnerSync(world.db, captainScope), hold: held.hold, pending_count: 1 }]);
		expect(changes(world)).toEqual(before);
		// Clear is not Release: the Hold and its causal command still count with no inputs.
		const clear = storage.submitQueueManagementCommand(world.db, { command_type: "queue.clear", client_command_id: "clear",
			queue_scope: captainScope, expected_snapshot_event_seq: held.snapshot_event_seq, now: world.tick() });
		expect(clear.kind).toBe("accepted");
		expect(storage.readSessionHeldQueuesSync(world.db)[0]).toMatchObject({ pending_count: 0, hold: held.hold });
		manage(world, "hold", captainScope, "manual-later");
		expect(storage.readCommandQueueStateSync(world.db, captainScope).hold?.reason).toEqual({ kind: "user" });
		expect(storage.readCommandQueueStateSync(world.db, captainScope, { throughEventSeq: held.snapshot_event_seq }).hold).toEqual(held.hold);
		manage(world, "release"); expect(storage.readSessionHeldQueuesSync(world.db)).toEqual([]);
	});
	it("inventories unopened Teammate, Nimbling and Run queues, in Hold-event order rather than scope order", async () => {
		const world = await openIdleWorld(), teammate = addTeammate(world, "hidden");
		const nimbling = storage.createActorConversation(world.db, { actor_kind: "nimbling", parent_actor_id: "actor_captain",
			actor_id: "hidden_nimbling", conversation_id: "hidden_nimbling_conversation", created_at: world.tick() });
		addAdmissionGraph(world, []);
		const scopes = ["session:flow", `conversation:${nimbling.conversation_id}`, captainScope, `conversation:${teammate.conversationId}`];
		const commands = scopes.map((scope, i) => manage(world, "hold", scope, `hold-${i}`).command_id);
		const before = changes(world), rows = storage.readSessionHeldQueuesSync(world.db);
		expect(rows.map(row => row.queue_scope)).toEqual(scopes);
		expect(rows.map(row => row.hold.command_id)).toEqual(commands);
		expect(rows.map(row => row.owner)).toEqual(scopes.map(scope => storage.readQueueScopeOwnerSync(world.db, scope)));
		expect(rows.map(row => row.hold.reason)).toEqual(scopes.map(() => ({ kind: "user" })));
		expect(changes(world)).toEqual(before);
		manage(world, "release", scopes[1], "release-hidden");
		expect(storage.readSessionHeldQueuesSync(world.db).map(row => row.queue_scope)).toEqual([scopes[0], scopes[2], scopes[3]]);
	});
	it("a real startup Hold keeps its reopen epoch rather than becoming user or Stop", async () => {
		const world = await openIdleWorld();
		storage.prepareSessionRuntimeStartup(world.db, world.tick()); send(world, "before-close");
		storage.beginSessionRuntimeClose(world.db, world.tick()); storage.completeSessionRuntimeClose(world.db, world.tick());
		storage.prepareSessionRuntimeStartup(world.db, world.tick()); storage.recoverSessionStartup({ db: world.db, now: world.tick });
		const epoch = storage.readCurrentRuntimeEpochSync(world.db)!;
		expect(storage.readCommandQueueStateSync(world.db, captainScope).hold?.reason).toEqual({ kind: "reopen", epoch_id: epoch.epoch_id });
		expect(storage.readSessionHeldQueuesSync(world.db)[0]?.hold.reason).toEqual({ kind: "reopen", epoch_id: epoch.epoch_id });
	});
});
