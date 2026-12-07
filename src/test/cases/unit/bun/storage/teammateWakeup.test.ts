import { describe, expect, it } from "vitest";

import { deliverTeammateRuntimeNotices, deliverCaptainRuntimeNotices, deliverRuntimeNoticesForTurn } from "../../../../../execution";
import {
	TEAMMATE_NOTICE_TURN_LIMIT,
	cancelReminderInTx,
	readCaptainReminderForToolSync,
	readReminderChainCountSync,
	applyIdleConversationQueuedSends,
	readTeammateBusyReasonsSync,
	readTeammateNoticeTurnBudgetSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForTurnSync,
	recordDueRemindersFiredSync,
	scheduleReminderInTx,
	startTurn,
} from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { cancelSessionKillRemindersInTx, submitSessionStop, type SessionStopRequest } from "../../../../../storage/sessions/sessionStopFactOwner";
import { addNodeTurn } from "../../../../support/fixtures/storage/nodeTurnFixture";
import {
	addTeammate,
	addTurn,
	finishTool,
	finishTurn,
	openIdleWorld,
	CAPTAIN_HANDLE,
	spawnNotifyChild,
	startAsyncShell,
	startTool,
	endShell,
	type TeammateHandle,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";

// A named Teammate outside any graph node may set a reminder (the
// reminder tool) just as Captain does. Its notice goes to that Teammate's own conversation, is counted in its 24 notice Turns, and
// is held back by Stop and Kill the same way. Every fact is written by the real storage writers; the clock is 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";
const noHost = { heldProcessRefs: new Set<string>() };
const TOOL = "tool:captain.reminder_set";

/** Schedules a reminder for the Turn and returns its id and notice id; `delaySeconds` is how long it waits. */
function reminder(world: IdleWorld, owner: TeammateHandle, turnId: string, tag: string, delaySeconds = 60) {
	const toolId = startTool(world, turnId, tag, TOOL, { delay_seconds: delaySeconds, note: `check ${tag}` });
	finishTool(world, toolId, { reminder_id: toolId });
	const result = world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: toolId, conversation_id: owner.conversationId, turn_id: turnId, note: `check ${tag}`, delay_seconds: delaySeconds, now: world.tick() }));
	if (result.kind !== "scheduled") throw new Error(`reminder ${tag} not scheduled: ${result.kind}`);
	return { reminderId: toolId, noticeId: result.notice_id, dueAt: result.due_at };
}
/** The reminder's time has come: the clock is moved past it and the timer's write runs. */
const fire = (world: IdleWorld, dueAt: string) => recordDueRemindersFiredSync(world.db, new Date(Date.parse(dueAt) + 1000).toISOString());
const deliver = (world: IdleWorld) => deliverTeammateRuntimeNotices(world.db, world.tick());
const count = (world: IdleWorld, sql: string) => (world.db.sqlite.prepare(sql).get() as { n: number }).n;
function runQueued(world: IdleWorld): string | undefined {
	const [applied] = applyIdleConversationQueuedSends(world.db, { now: world.tick() });
	if (!applied?.applied_turn_id) return undefined;
	startTurn(world.db, applied.applied_turn_id, world.tick());
	const conversation = world.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(applied.applied_turn_id) as { conversation_id: string };
	finishTurn(world, applied.applied_turn_id, conversation.conversation_id);
	return applied.applied_turn_id;
}
const stop = (world: IdleWorld, kind: "stop" | "kill", tag: string) => {
	const request: SessionStopRequest = { kind, client_command_id: `cw_${tag}`, requested_by: { kind: "user" }, now: world.tick() };
	const result = submitSessionStop(world.db, request);
	if (result.kind !== "applied") throw new Error(`expected an applied ${kind}: ${JSON.stringify(result)}`);
};

describe("who may set a reminder", () => {
	it("accepts Captain and a Teammate outside any graph node, and refuses a Nimbling", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const teammateTurn = addTurn(world, tester, "who_teammate");
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "who_captain");
		expect(reminder(world, tester, teammateTurn, "who_c").noticeId).toBeTruthy();
		expect(reminder(world, CAPTAIN_HANDLE, captainTurn, "who_r").noticeId).toBeTruthy();
		expect(count(world, "SELECT COUNT(*) AS n FROM reminders")).toBe(2);
		expect(countNoticeSources(world.db)).toBe(2);

		// A Nimbling of the Teammate has its own Turn and conversation: the table refuses a reminder from it, with no row written.
		const spawn = spawnNotifyChild(world, tester, teammateTurn, "who_nimbling");
		startTurn(world.db, spawn.childTurnId, world.tick());
		const nimblingCall = startTool(world, spawn.childTurnId, "who_nimbling_call", TOOL, { delay_seconds: 60, note: "x" });
		const nimblingConversation = (world.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(spawn.childTurnId) as { conversation_id: string }).conversation_id;
		expect(() => world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: nimblingCall, conversation_id: nimblingConversation, turn_id: spawn.childTurnId, note: "x", delay_seconds: 60, now: world.tick() })))
			.toThrow(/reminder must be/u);
		expect(count(world, "SELECT COUNT(*) AS n FROM reminders")).toBe(2);
	});
});

describe("a Teammate's reminder that came due", () => {
	it("a reminder that fires after the Turn ended is queued once as a notice input of the Teammate's own conversation, never as Captain's", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "due");
		const set = reminder(world, tester, turnId, "due_m");
		finishTurn(world, turnId, tester.conversationId);
		// Not due yet: nothing is owed and the Teammate is not busy (a reminder that is waiting is what brings it back).
		expect(deliver(world)).toEqual([]);
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);

		expect(fire(world, set.dueAt)).toEqual([set.reminderId]);
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).get("tester")?.map((reason) => [reason.kind, reason.object_id])).toEqual([["notice_owed", set.noticeId]]);
		// Captain's reader and Captain's scan never see a Teammate's reminder.
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain")).toEqual([]);
		expect(deliverCaptainRuntimeNotices(world.db, world.tick())).toEqual([]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)).toEqual([set.noticeId]);

		expect(deliver(world)).toEqual([tester.conversationId]);
		const command = world.db.sqlite.prepare("SELECT command_type, status, queue_scope, input_item_id FROM commands WHERE client_command_id=?").get(`captain_runtime_notice_${set.noticeId}`) as
			{ command_type: string; status: string; queue_scope: string; input_item_id: string };
		expect(command).toMatchObject({ command_type: "ainode.send_message", status: "queued", queue_scope: `conversation:${tester.conversationId}` });
		const item = world.db.sqlite.prepare("SELECT conversation_id, text_body FROM conversation_items WHERE item_id=?").get(command.input_item_id) as { conversation_id: string; text_body: string };
		expect(item.conversation_id).toBe(tester.conversationId);
		expect(item.text_body).toContain("[Runtime notice, not a user message] Reminder");
		expect(item.text_body).toContain("check due_m");
		expect(deliver(world)).toEqual([]);
		expect(runQueued(world)).toBeTruthy();
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);
	});

	it("a reminder that fires in a running Turn reaches it as a system Item before its next request, with no queued input", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "inline");
		const set = reminder(world, tester, turnId, "inline_m");
		fire(world, set.dueAt);
		expect(deliver(world)).toEqual([]);
		expect(readUndeliveredRuntimeNoticesForTurnSync(world.db, turnId).map((notice) => notice.notice_id)).toEqual([set.noticeId]);
		expect(deliverRuntimeNoticesForTurn(world.db, turnId, world.tick())).toBe(1);
		const item = world.db.sqlite.prepare(`SELECT item.item_kind, item.conversation_id FROM captain_runtime_notice_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id WHERE delivery.notice_id=?`).get(set.noticeId) as { item_kind: string; conversation_id: string };
		expect(item).toEqual({ item_kind: "system", conversation_id: tester.conversationId });
		expect(count(world, `SELECT COUNT(*) AS n FROM commands WHERE client_command_id='captain_runtime_notice_${set.noticeId}'`)).toBe(0);
	});

	it("is counted in the 24 notice Turns with the command ends: the 25th stays owed and names the limit", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "limit");
		// One Turn started 24 background commands and one reminder (a reminder is limited to 24 per message, the notice Turns to 24 too).
		const shells = Array.from({ length: TEAMMATE_NOTICE_TURN_LIMIT }, (_, index) => {
			const shell = startAsyncShell(world, turnId, `limit_${index}`);
			return shell;
		});
		const last = reminder(world, tester, turnId, "limit_reminder", 60);
		finishTurn(world, turnId, tester.conversationId);
		for (const shell of shells) {
			endShell(world, shell.processRef);
			expect(deliver(world)).toEqual([tester.conversationId]);
			expect(runQueued(world)).toBeTruthy();
		}
		expect(readTeammateNoticeTurnBudgetSync(world.db, tester.conversationId)).toMatchObject({ used: 24, reached: true });
		fire(world, last.dueAt);
		expect(deliver(world)).toEqual([]);
		const reasons = readTeammateBusyReasonsSync(world.db, ["tester"], noHost).get("tester") ?? [];
		expect(reasons.map((reason) => [reason.kind, reason.object_id])).toEqual([["notice_owed", last.noticeId], ["notice_turn_limit", tester.conversationId]]);
		// A real message to the Teammate starts a new count and releases the reminder's notice.
		const chat = submitAgentDirectMessage({ db: world.db, conversationId: tester.conversationId, clientCommandId: "user_chat", text: "Carry on.", at: world.tick() });
		startTurn(world.db, chat.turnId!, world.tick());
		finishTurn(world, chat.turnId!, tester.conversationId);
		expect(deliver(world)).toEqual([tester.conversationId]);
	});

	it("waits for the Teammate's next real input while a Stop holds its conversation back, and a Kill cancels the one still waiting", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "stopped");
		const early = reminder(world, tester, turnId, "stopped_early", 60);
		const late = reminder(world, tester, turnId, "stopped_late", 3600);
		// The Teammate's Turn is still running when the user Stops: the Stop ends it and holds its conversation back.
		stop(world, "stop", "stop");
		// A Stop does not cancel the reminder. It comes due, and its notice waits for the Teammate's next real input.
		fire(world, early.dueAt);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(deliver(world)).toEqual([]);
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);
		expect(world.db.sqlite.prepare("SELECT outcome FROM reminders WHERE reminder_id=?").get(early.reminderId)).toEqual({ outcome: "fired" });
		expect(world.db.sqlite.prepare("SELECT 1 FROM reminders WHERE reminder_id=? AND outcome IS NOT NULL").get(late.reminderId)).toBeNull();
		// A Kill removes the reminders that have not come due (a Teammate's too), and fences the timer while it runs.
		const kill = submitSessionStop(world.db, { kind: "kill", client_command_id: "cw_kill", requested_by: { kind: "user" }, now: world.tick() });
		if (kill.kind !== "applied") throw new Error("expected an applied Kill");
		expect(recordDueRemindersFiredSync(world.db, new Date(Date.parse(late.dueAt) + 1000).toISOString())).toEqual([]);
		world.db.transaction((tx) => cancelSessionKillRemindersInTx(tx, kill.action.stop_action_id, world.tick()));
		expect(world.db.sqlite.prepare("SELECT outcome, cancelled_by_stop_action_id FROM reminders WHERE reminder_id=?").get(late.reminderId))
			.toEqual({ outcome: "cancelled", cancelled_by_stop_action_id: kill.action.stop_action_id });
	});
});

describe("the table's own check of who may set a reminder", () => {
	it("refuses a Teammate Turn that belongs to a graph node (node_run_id set), and writes no reminder or notice source", async () => {
		const world = await openIdleWorld(START);
		const node = addNodeTurn(world);
		const call = startTool(world, node.turnId, "node_call", TOOL, { delay_seconds: 60, note: "x" });
		expect(() => world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: call, conversation_id: node.teammate.conversationId, turn_id: node.turnId, note: "x", delay_seconds: 60, now: world.tick() })))
			.toThrow(/reminder must be/u);
		expect(count(world, "SELECT COUNT(*) AS n FROM reminders")).toBe(0);
		expect(countNoticeSources(world.db)).toBe(0);
	});

	it("reports what the table does with a Teammate Turn whose own node_run_id is empty but whose parent Turn is in a node (the application layer refuses it; the tables look only at the Turn itself)", async () => {
		const world = await openIdleWorld(START);
		const node = addNodeTurn(world);
		const child = addTeammate(world, "wait_child");
		const childTurn = addTurn(world, child, "wait_child_turn", { parentTurnId: node.turnId });
		const call = startTool(world, childTurn, "child_call", TOOL, { delay_seconds: 60, note: "x" });
		let outcome: "written" | "refused" = "written";
		try { world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: call, conversation_id: child.conversationId, turn_id: childTurn, note: "x", delay_seconds: 60, now: world.tick() })); } catch { outcome = "refused"; }
		// Recorded as found (review W4): the trigger is as wide as the version 15 Shell notice trigger. The tool refuses the caller first.
		expect(outcome).toBe("written");
	});
});

describe("cancelling one reminder (batch 4 item 2, review F12-C1)", () => {
	const cancel = (world: IdleWorld, owner: TeammateHandle, turnId: string, reminderId: string) =>
		world.db.transaction((tx) => cancelReminderInTx(tx, { reminder_id: reminderId, conversation_id: owner.conversationId, turn_id: turnId, at: world.tick() }));
	const outcomeOf = (world: IdleWorld, reminderId: string) => world.db.sqlite.prepare("SELECT outcome, cancelled_by_turn_id, cancelled_by_stop_action_id FROM reminders WHERE reminder_id=? AND outcome IS NOT NULL").get(reminderId);

	it("lets a Teammate and Captain each cancel their own pending reminder: one cancelled outcome naming the Turn, nothing else touched", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const teammateTurn = addTurn(world, tester, "cx_c");
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "cx_r");
		const mine = reminder(world, tester, teammateTurn, "cx_mine");
		const keep = reminder(world, tester, teammateTurn, "cx_keep");
		const captainOwn = reminder(world, CAPTAIN_HANDLE, captainTurn, "cx_captain");
		expect(cancel(world, tester, teammateTurn, mine.reminderId)).toMatchObject({ kind: "cancelled", reminder_id: mine.reminderId });
		expect(outcomeOf(world, mine.reminderId)).toEqual({ outcome: "cancelled", cancelled_by_turn_id: teammateTurn, cancelled_by_stop_action_id: null });
		expect(cancel(world, CAPTAIN_HANDLE, captainTurn, captainOwn.reminderId)).toMatchObject({ kind: "cancelled" });
		// The other reminder of the same Teammate is untouched, and still fires and is delivered.
		expect(outcomeOf(world, keep.reminderId)).toBeNull();
		finishTurn(world, teammateTurn, tester.conversationId);
		expect(fire(world, keep.dueAt)).toEqual([keep.reminderId]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)).toEqual([keep.noticeId]);
	});

	it("never fires or delivers a cancelled reminder, and it keeps the Teammate from being busy", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "cx_quiet");
		const set = reminder(world, tester, turnId, "cx_quiet_m");
		cancel(world, tester, turnId, set.reminderId);
		finishTurn(world, turnId, tester.conversationId);
		expect(fire(world, set.dueAt)).toEqual([]);
		expect(deliver(world)).toEqual([]);
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).size).toBe(0);
		expect(outcomeOf(world, set.reminderId)).toMatchObject({ outcome: "cancelled" });
	});

	it("answers clearly when it already came due, when it was already cancelled, and for an id that is not found or not this conversation's, writing nothing", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const other = addTeammate(world, "other");
		const testerTurn = addTurn(world, tester, "cx_t");
		const otherTurn = addTurn(world, other, "cx_o");
		const due = reminder(world, tester, testerTurn, "cx_due");
		const gone = reminder(world, tester, testerTurn, "cx_gone");
		const theirs = reminder(world, other, otherTurn, "cx_theirs");
		fire(world, due.dueAt);
		expect(cancel(world, tester, testerTurn, due.reminderId)).toMatchObject({ kind: "already_fired" });
		expect(outcomeOf(world, due.reminderId)).toMatchObject({ outcome: "fired" });
		expect(cancel(world, tester, testerTurn, gone.reminderId)).toMatchObject({ kind: "cancelled" });
		expect(cancel(world, tester, testerTurn, gone.reminderId)).toMatchObject({ kind: "already_cancelled" });
		expect(cancel(world, tester, testerTurn, "tool_no_such")).toEqual({ kind: "not_found" });
		expect(cancel(world, tester, testerTurn, theirs.reminderId)).toEqual({ kind: "not_yours" });
		expect(outcomeOf(world, theirs.reminderId)).toBeNull();
		expect(count(world, "SELECT COUNT(*) AS n FROM reminders WHERE outcome IS NOT NULL")).toBe(2);
	});

	it("is decided once against the timer: cancelled first means it never fires, fired first means the cancel is told so", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "cx_race");
		const first = reminder(world, tester, turnId, "cx_race_a");
		const second = reminder(world, tester, turnId, "cx_race_b");
		const dueLater = new Date(Date.parse(second.dueAt) + 1000).toISOString();
		cancel(world, tester, turnId, first.reminderId);
		expect(recordDueRemindersFiredSync(world.db, dueLater)).toEqual([second.reminderId]);
		expect(cancel(world, tester, turnId, second.reminderId)).toMatchObject({ kind: "already_fired" });
		expect(count(world, "SELECT COUNT(*) AS n FROM reminders WHERE outcome IS NOT NULL")).toBe(2);
	});

	it("releases the pending place and does not count towards the chain, so a fourth reminder can be set after cancelling one of three", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "cx_budget");
		const three = [reminder(world, tester, turnId, "cx_b1"), reminder(world, tester, turnId, "cx_b2"), reminder(world, tester, turnId, "cx_b3")];
		const chainBefore = readReminderChainCountSync(world.db, tester.conversationId);
		const refused = startTool(world, turnId, "cx_b4_refused", TOOL, { delay_seconds: 60, note: "x" });
		finishTool(world, refused);
		expect(world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: refused, conversation_id: tester.conversationId, turn_id: turnId, note: "x", delay_seconds: 60, now: world.tick() })).kind).toBe("pending_limit");
		cancel(world, tester, turnId, three[0]!.reminderId);
		expect(readReminderChainCountSync(world.db, tester.conversationId)).toBe(chainBefore - 1);
		expect(reminder(world, tester, turnId, "cx_b4").noticeId).toBeTruthy();
	});

	it("tells the page who cancelled it: the Teammate or Captain that asked, or a Kill; never just 'Stop'", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const teammateTurn = addTurn(world, tester, "cb_c");
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "cb_r");
		const byTeammate = reminder(world, tester, teammateTurn, "cb_char");
		const byCaptain = reminder(world, CAPTAIN_HANDLE, captainTurn, "cb_captain");
		const byKill = reminder(world, tester, teammateTurn, "cb_kill", 3600);
		cancel(world, tester, teammateTurn, byTeammate.reminderId);
		cancel(world, CAPTAIN_HANDLE, captainTurn, byCaptain.reminderId);
		const killed = submitSessionStop(world.db, { kind: "kill", client_command_id: "cb_kill", requested_by: { kind: "user" }, now: world.tick() });
		if (killed.kind !== "applied") throw new Error("expected an applied Kill");
		world.db.transaction((tx) => cancelSessionKillRemindersInTx(tx, killed.action.stop_action_id, world.tick()));
		const page = (id: string) => readCaptainReminderForToolSync(world.db, id);
		expect(page(byTeammate.reminderId)).toMatchObject({ state: "cancelled", cancelled_by: { kind: "teammate", teammate_id: "tester" } });
		expect(page(byCaptain.reminderId)).toMatchObject({ state: "cancelled", cancelled_by: { kind: "captain" } });
		expect(page(byKill.reminderId)).toMatchObject({ state: "cancelled", cancelled_by: { kind: "kill" } });
	});
});
