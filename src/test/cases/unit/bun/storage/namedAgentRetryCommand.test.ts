import { describe, expect, it } from "vitest";

import {
	materializeQueuedAgentDirectMessages,
	recoverSessionStartup,
	spawnAgentChild,
	startTurn,
	submitAgentDirectMessage,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { applyIdleConversationQueuedSends } from "../../../../../storage/commands/commandStore";
import {
	addTeammate,
	addTurn,
	openIdleWorld,
	queueChatMessage,
	CAPTAIN_HANDLE,
	spawnChild,
	startAsyncShell,
	startTool,
	startUnansweredModelCall,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// S9 step 3: the Resume of an interrupted Turn of a named Agent through the real storage writers. Startup recovery marks a Teammate's
// direct chat Turn retryable only when its one unknown thing is the model call that was in flight; the retry Turn keeps the Teammate's
// own Actor and Conversation; a later message waits for the Resume. Clock: 2030-01-01; recovery observes 2030-06-01.

const CLOCK = "2030-01-01T00:00:00.000Z";
const OBSERVED = "2030-06-01T00:00:00.000Z";

const turnRow = (world: IdleWorld, turnId: string) =>
	world.db.sqlite.prepare("SELECT status, actor_id, conversation_id, input_item_id, retry_of_turn_id FROM turns WHERE turn_id=?").get(turnId) as
		{ status: string; actor_id: string; conversation_id: string; input_item_id: string; retry_of_turn_id: string | null } | null;
const eventCount = (world: IdleWorld, type: string, turnId: string) =>
	(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type=? AND subject_id=?").get(type, turnId) as { n: number }).n;
const resume = (world: IdleWorld, handle: TeammateHandle, turnId: string, clientCommandId: string) =>
	submitCommand(world.db, { client_command_id: clientCommandId, command_type: "turn.retry_interrupted", conversation_id: handle.conversationId, turn_id: turnId, now: OBSERVED });

/** A direct chat Turn whose model call was in flight when the host died; startup recovery then runs. */
function cutOffChat(world: IdleWorld, handle: TeammateHandle, tag: string): string {
	const turnId = addTurn(world, handle, tag);
	startUnansweredModelCall(world, turnId, tag);
	recoverSessionStartup({ db: world.db, now: () => OBSERVED });
	return turnId;
}

describe("startup recovery of a Teammate's direct chat Turn cut off in a model call", () => {
	it("interrupts it and marks it retryable, as for Captain, and does not mark a spawn's task Turn", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const bob = addTeammate(world, "bob");
			const chatTurn = addTurn(world, ada, "ada_chat");
			startUnansweredModelCall(world, chatTurn, "ada_chat");
			// A task a spawn handed to bob, also cut off in its model call.
			const parentTurn = addTurn(world, bob, "bob_parent");
			const cara = addTeammate(world, "cara");
			const spawnToolId = startTool(world, parentTurn, "spawn_cara", "tool:agent.spawn", { task: "for cara", mode: "background" });
			const toCara = spawnAgentChild(world.db, { agent_spawn_id: spawnToolId, child_actor_id: cara.actorId, input: { task: "for cara" }, child_turn_id: "turn_cara_task", child_input_item_id: "item_cara_task", mode: "background", created_at: world.tick() });
			if (toCara.kind !== "spawned") throw new Error(`spawn rejected: ${toCara.code}`);
			startTurn(world.db, toCara.child_turn_id, world.tick());
			startUnansweredModelCall(world, toCara.child_turn_id, "cara_task");
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(turnRow(world, chatTurn)?.status).toBe("interrupted");
			expect(eventCount(world, "turn.interrupted_retryable", chatTurn)).toBe(1);
			expect(turnRow(world, toCara.child_turn_id)?.status).toBe("interrupted");
			expect(eventCount(world, "turn.interrupted_retryable", toCara.child_turn_id)).toBe(0);
		} finally { world.db.close(); }
	});

	it("does not mark a Turn whose tool call has an unknown outcome: only an exact model retry is retryable", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const turnId = addTurn(world, ada, "ada_tool");
			// A foreground tool call was running: its effect is unknown after the host died.
			startTool(world, turnId, "ada_edit", "tool:file.write", { path: "x.txt" });
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(turnRow(world, turnId)?.status).toBe("interrupted");
			expect(eventCount(world, "turn.interrupted_retryable", turnId)).toBe(0);
			const refused = resume(world, ada, turnId, "resume_unknown_tool");
			expect(refused).toMatchObject({ kind: "rejected", code: "retry_boundary_missing" });
		} finally { world.db.close(); }
	});
});

describe("the Resume command for a Teammate's interrupted direct chat Turn", () => {
	it("makes one retry Turn of the same Actor, Conversation and input; a second request finds nothing to resume", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const turnId = cutOffChat(world, ada, "ada_chat");
			const first = resume(world, ada, turnId, "resume_1");
			expect(first.kind).toBe("accepted");
			const retryTurnId = (first as { command: { applied_turn_id: string } }).command.applied_turn_id;
			const source = turnRow(world, turnId)!;
			const retry = turnRow(world, retryTurnId)!;
			expect(retry).toMatchObject({ status: "queued", actor_id: ada.actorId, conversation_id: ada.conversationId, input_item_id: source.input_item_id, retry_of_turn_id: turnId });
			expect(eventCount(world, "turn.interrupted_retried", turnId)).toBe(1);
			// The same request again is the same answer; another request for the same Turn is refused.
			expect(resume(world, ada, turnId, "resume_1").kind).toBe("idempotent");
			expect(resume(world, ada, turnId, "resume_2")).toMatchObject({ kind: "rejected", code: "turn_recovery_stale" });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 1 });
		} finally { world.db.close(); }
	});

	it("is refused for a Turn named under another Conversation, and for a real Turn that a spawn made", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const bob = addTeammate(world, "bob");
			const turnId = cutOffChat(world, ada, "ada_chat");
			expect(resume(world, bob, turnId, "resume_wrong_conversation")).toMatchObject({ kind: "rejected", code: "turn_stale" });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 0 });
			// A task a spawn handed to Bob, cut off in its model call: it has no retryable mark and is not a chat Turn.
			const cara = addTeammate(world, "cara");
			const parentTurn = addTurn(world, cara, "cara_parent");
			const spawnToolId = startTool(world, parentTurn, "spawn_bob", "tool:agent.spawn", { task: "for bob", mode: "background" });
			const toBob = spawnAgentChild(world.db, { agent_spawn_id: spawnToolId, child_actor_id: bob.actorId, input: { task: "for bob" }, child_turn_id: "turn_bob_task", child_input_item_id: "item_bob_task", mode: "background", created_at: world.tick() });
			if (toBob.kind !== "spawned") throw new Error(`spawn rejected: ${toBob.code}`);
			startTurn(world.db, toBob.child_turn_id, world.tick());
			startUnansweredModelCall(world, toBob.child_turn_id, "bob_task");
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(resume(world, bob, toBob.child_turn_id, "resume_spawn_task")).toMatchObject({ kind: "rejected", code: "turn_stale" });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(toBob.child_turn_id)).toEqual({ n: 0 });
		} finally { world.db.close(); }
	});
});

describe("messages to a Teammate that has an interrupted Turn waiting for Resume", () => {
	it("wait in the queue until the Resume's Turn has ended: nothing runs ahead of it", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const turnId = cutOffChat(world, ada, "ada_chat");
			const queuedCommandId = queueChatMessage(world, ada, "later");
			const direct = submitAgentDirectMessage({ db: world.db, conversationId: ada.conversationId, clientCommandId: "direct_later", text: "typed later", at: OBSERVED });
			expect(direct.queued).toBe(true);
			// Neither the queued command nor the direct message becomes a Turn while the interruption is unresolved.
			expect(applyIdleConversationQueuedSends(world.db, { now: OBSERVED })).toEqual([]);
			expect(materializeQueuedAgentDirectMessages(world.db, OBSERVED)).toBe(0);
			expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(queuedCommandId)).toEqual({ status: "queued" });
			// The schema holds the same line for a command applied by hand.
			expect(() => world.db.sqlite.prepare("UPDATE commands SET status='applied', applied_turn_id=?, terminal_at=?, updated_at=? WHERE command_id=?").run(turnId, OBSERVED, OBSERVED, queuedCommandId)).toThrow(/waits for the unresolved interrupted chain/);
			// Resume: the retry Turn is the Conversation's work now; the messages still wait for it.
			const resumed = resume(world, ada, turnId, "resume_1") as { command: { applied_turn_id: string } };
			startTurn(world.db, resumed.command.applied_turn_id, OBSERVED);
			expect(applyIdleConversationQueuedSends(world.db, { now: OBSERVED })).toEqual([]);
			expect(materializeQueuedAgentDirectMessages(world.db, OBSERVED)).toBe(0);
			terminalizeTurn(world.db, { turn_id: resumed.command.applied_turn_id, status: "completed", terminal_at: OBSERVED });
			// The Resume's Turn ended: the line moves again, in the order the messages were accepted.
			expect(applyIdleConversationQueuedSends(world.db, { now: OBSERVED }).map((command) => command.command_id)).toEqual([queuedCommandId]);
		} finally { world.db.close(); }
	});

	it("do not wait for a Captain-owned Conversation that is not theirs (another Teammate's chat is unaffected)", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const ada = addTeammate(world, "ada");
			const bob = addTeammate(world, "bob");
			cutOffChat(world, ada, "ada_chat");
			const forBob = queueChatMessage(world, bob, "for_bob");
			expect(applyIdleConversationQueuedSends(world.db, { now: OBSERVED }).map((command) => command.command_id)).toEqual([forBob]);
			void CAPTAIN_HANDLE;
		} finally { world.db.close(); }
	});
});

// C4: work a Turn started in the background does not make the Turn less resumable.
describe("startup recovery of a Captain Turn that started background work before its model call was cut off", () => {
	it("marks it retryable when a background command was lost, and the Resume makes one retry Turn", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_bg");
			startAsyncShell(world, turnId, "captain_bg_shell", { mode: "background" });
			startUnansweredModelCall(world, turnId, "captain_bg");
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(turnRow(world, turnId)?.status).toBe("interrupted");
			expect(eventCount(world, "turn.interrupted_retryable", turnId)).toBe(1);
			expect(world.db.sqlite.prepare("SELECT operation.outcome AS outcome FROM shell_processes shell JOIN operations operation ON operation.operation_id=shell.process_ref").get()).toEqual({ outcome: "unknown" });
			expect(resume(world, CAPTAIN_HANDLE, turnId, "resume_captain_bg").kind).toBe("accepted");
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 1 });
		} finally { world.db.close(); }
	});

	it("marks it retryable when a background Nimbling was spawned and is still running", async () => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_bg_nimbling");
			spawnChild(world, CAPTAIN_HANDLE, turnId, "captain_bg_nimbling_child", "background");
			startUnansweredModelCall(world, turnId, "captain_bg_nimbling");
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(turnRow(world, turnId)?.status).toBe("interrupted");
			expect(eventCount(world, "turn.interrupted_retryable", turnId)).toBe(1);
		} finally { world.db.close(); }
	});

	it.each([{ label: "mode left out", mode: null }, { label: "mode foreground", mode: "foreground" }])("does not mark it when a foreground command ($label) was lost", async ({ mode }) => {
		const world = await openIdleWorld(CLOCK);
		try {
			const turnId = addTurn(world, CAPTAIN_HANDLE, "captain_fg");
			startAsyncShell(world, turnId, "captain_fg_shell", { mode });
			startUnansweredModelCall(world, turnId, "captain_fg");
			recoverSessionStartup({ db: world.db, now: () => OBSERVED });
			expect(turnRow(world, turnId)?.status).toBe("interrupted");
			expect(eventCount(world, "turn.interrupted_retryable", turnId)).toBe(0);
		} finally { world.db.close(); }
	});
});
