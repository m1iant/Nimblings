import { describe, expect, it } from "vitest";

import { PRODUCT_TABLE_NAMES } from "../../../../../storage/sqlite/schema/schema";
import { submitCommand, cancelReminderInTx, readNextReminderDueAtSync, recordDueRemindersFiredSync, recordSessionStopStepInTx, scheduleReminderInTx } from "../../../../../storage";
import { cancelSessionKillRemindersInTx, submitSessionStop } from "../../../../../storage/sessions/sessionStopFactOwner";
import { REMINDER_NOTICE_ID_PREFIX } from "../../../../../core";
import { CANCEL_REMINDER_TOOL_ID, SCHEDULE_REMINDER_TOOL_ID } from "../../../../../tools/toolIds";
import {
	addTeammate, addTurn, finishTool, openIdleWorld, CAPTAIN_HANDLE, startTool, type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";

// The reminders table (reminders folded with their outcome into one row; ids tool:captain.reminder_set / tool:captain.reminder_cancel).
// Clock: 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";
const rows = (world: IdleWorld, sql: string, ...params: Array<string | number>) => world.db.sqlite.prepare(sql).all(...params);
const one = (world: IdleWorld, sql: string, ...params: Array<string | number>) => world.db.sqlite.prepare(sql).get(...params);

function reminder(world: IdleWorld, turnId: string, tag: string, delaySeconds = 60) {
	const toolId = startTool(world, turnId, tag, SCHEDULE_REMINDER_TOOL_ID, { delay_seconds: delaySeconds, note: tag });
	finishTool(world, toolId, { reminder_id: toolId });
	const result = world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: toolId, conversation_id: "conversation_captain", turn_id: turnId, note: tag, delay_seconds: delaySeconds, now: world.tick() }));
	if (result.kind !== "scheduled") throw new Error(`reminder ${tag} not scheduled: ${result.kind}`);
	return { reminderId: toolId, dueAt: result.due_at };
}
const later = (iso: string) => new Date(Date.parse(iso) + 1000).toISOString();
const kill = (world: IdleWorld, tag: string) => {
	const result = submitSessionStop(world.db, { kind: "kill", client_command_id: `mon_${tag}`, requested_by: { kind: "user" }, now: world.tick() });
	if (result.kind !== "applied") throw new Error("expected an applied Kill");
	return result.action.stop_action_id;
};

describe("the reminders table", () => {
	it("is one table with the outcome in nullable columns, and the wake-up tables are gone", async () => {
		const world = await openIdleWorld(START);
		expect(PRODUCT_TABLE_NAMES).toContain("reminders");
		expect(PRODUCT_TABLE_NAMES.filter((name) => name.includes("wakeup"))).toEqual([]);
		expect((rows(world, "PRAGMA table_info(reminders)") as Array<{ name: string }>).map((column) => column.name)).toEqual([
			"reminder_id", "conversation_id", "created_turn_id", "note", "created_at", "due_at", "outcome", "outcome_at", "cancelled_by_turn_id", "cancelled_by_command_id", "cancelled_by_stop_action_id",
		]);
		expect(rows(world, "SELECT name FROM sqlite_master WHERE name LIKE '%wakeup%'")).toEqual([]);
	});

	it("uses the stored tool ids tool:captain.reminder_set and tool:captain.reminder_cancel and the reminder_ notice prefix", async () => {
		expect(SCHEDULE_REMINDER_TOOL_ID).toBe("tool:captain.reminder_set");
		expect(CANCEL_REMINDER_TOOL_ID).toBe("tool:captain.reminder_cancel");
		expect(REMINDER_NOTICE_ID_PREFIX).toBe("reminder_");
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "ids");
		const set = reminder(world, turn, "ids_m");
		expect(one(world, "SELECT tool_id FROM tool_invocations WHERE tool_invocation_id=?", set.reminderId)).toEqual({ tool_id: "tool:captain.reminder_set" });
		// The old stored id is no longer a reminder call.
		const old = startTool(world, turn, "ids_old", "tool:captain.schedule_wakeup", { delay_seconds: 60, note: "x" });
		expect(() => world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: old, conversation_id: "conversation_captain", turn_id: turn, note: "x", delay_seconds: 60, now: world.tick() })))
			.toThrow(/reminder must be/u);
	});

	it("takes an outcome once: NULL to fired or cancelled, never again, and no other column changes", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "once");
		const first = reminder(world, turn, "once_a");
		const second = reminder(world, turn, "once_b");
		const db = world.db.sqlite;
		expect(() => db.prepare("UPDATE reminders SET note='changed' WHERE reminder_id=?").run(first.reminderId)).toThrow(/immutable|only/u);
		expect(() => db.prepare("UPDATE reminders SET due_at='2031-01-01T00:00:00.000Z' WHERE reminder_id=?").run(first.reminderId)).toThrow();
		expect(() => db.prepare("UPDATE reminders SET outcome='fired' WHERE reminder_id=?").run(first.reminderId)).toThrow(); // outcome_at missing
		db.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=?").run(world.tick(), first.reminderId);
		expect(() => db.prepare("UPDATE reminders SET outcome='cancelled', outcome_at=?, cancelled_by_turn_id=? WHERE reminder_id=?").run(world.tick(), turn, first.reminderId)).toThrow();
		expect(() => db.prepare("UPDATE reminders SET outcome_at='x' WHERE reminder_id=?").run(first.reminderId)).toThrow();
		expect(() => db.prepare("DELETE FROM reminders WHERE reminder_id=?").run(first.reminderId)).toThrow(/cannot be deleted/u);
		// A cancellation names its Turn or its Kill, and is checked.
		expect(() => db.prepare("UPDATE reminders SET outcome='cancelled', outcome_at=? WHERE reminder_id=?").run(world.tick(), second.reminderId)).toThrow();
		expect(() => db.prepare("UPDATE reminders SET outcome='fired', outcome_at=?, cancelled_by_turn_id=? WHERE reminder_id=?").run(world.tick(), turn, second.reminderId)).toThrow();
		const other = addTurn(world, addTeammate(world, "tester"), "once_other");
		expect(() => db.prepare("UPDATE reminders SET outcome='cancelled', outcome_at=?, cancelled_by_turn_id=? WHERE reminder_id=?").run(world.tick(), other, second.reminderId)).toThrow(/own Conversation/u);
		db.prepare("UPDATE reminders SET outcome='cancelled', outcome_at=?, cancelled_by_turn_id=? WHERE reminder_id=?").run(world.tick(), turn, second.reminderId);
		expect(rows(world, "SELECT reminder_id, outcome, cancelled_by_turn_id FROM reminders ORDER BY reminder_id")).toEqual([
			{ reminder_id: first.reminderId, outcome: "fired", cancelled_by_turn_id: null },
			{ reminder_id: second.reminderId, outcome: "cancelled", cancelled_by_turn_id: turn },
		]);
	});

	it("is not born with an outcome", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "born");
		const tool = startTool(world, turn, "born_m", SCHEDULE_REMINDER_TOOL_ID, { delay_seconds: 60, note: "x" });
		expect(() => world.db.sqlite.prepare("INSERT INTO reminders (reminder_id, conversation_id, created_turn_id, note, created_at, due_at, outcome, outcome_at) VALUES (?, 'conversation_captain', ?, 'x', ?, ?, 'fired', ?)")
			.run(tool, turn, world.tick(), "2030-01-01T01:00:00.000Z", world.tick())).toThrow();
	});
});

describe("who wins when two things decide one reminder (UPDATE ... WHERE outcome IS NULL, one changed row)", () => {
	it("the timer first, then a Kill: the Kill finds it fired and cancels nothing", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "race1");
		const set = reminder(world, turn, "race1_m");
		const action = kill(world, "r1");
		// The Kill's scope already names the reminder; the timer is fenced while the Kill runs, so open the fence by reading the order the other way:
		world.db.sqlite.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=? AND outcome IS NULL").run(later(set.dueAt), set.reminderId);
		expect(world.db.transaction((tx) => cancelSessionKillRemindersInTx(tx, action, world.tick()))).toEqual({ cancelled: 0, already_decided: 1 });
		expect(one(world, "SELECT outcome, cancelled_by_stop_action_id FROM reminders")).toEqual({ outcome: "fired", cancelled_by_stop_action_id: null });
	});

	it("a Kill first, then the timer: the timer fires nothing", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "race2");
		const set = reminder(world, turn, "race2_m");
		const action = kill(world, "r2");
		expect(world.db.transaction((tx) => cancelSessionKillRemindersInTx(tx, action, world.tick()))).toEqual({ cancelled: 1, already_decided: 0 });
		expect(recordDueRemindersFiredSync(world.db, later(set.dueAt))).toEqual([]);
		expect(one(world, "SELECT outcome, cancelled_by_stop_action_id FROM reminders")).toEqual({ outcome: "cancelled", cancelled_by_stop_action_id: action });
		// Asking the Kill cleanup twice writes nothing the second time.
		expect(world.db.transaction((tx) => cancelSessionKillRemindersInTx(tx, action, world.tick()))).toEqual({ cancelled: 0, already_decided: 0 });
	});

	it("a cancel first, then the timer: it never fires; the timer first, then a cancel: the cancel is told so", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "race3");
		const a = reminder(world, turn, "race3_a");
		const b = reminder(world, turn, "race3_b");
		expect(world.db.transaction((tx) => cancelReminderInTx(tx, { reminder_id: a.reminderId, conversation_id: "conversation_captain", turn_id: turn, at: world.tick() }))).toMatchObject({ kind: "cancelled" });
		expect(recordDueRemindersFiredSync(world.db, later(b.dueAt))).toEqual([b.reminderId]);
		expect(world.db.transaction((tx) => cancelReminderInTx(tx, { reminder_id: b.reminderId, conversation_id: "conversation_captain", turn_id: turn, at: world.tick() }))).toEqual({ kind: "already_fired", reminder_id: b.reminderId });
		expect(world.db.transaction((tx) => cancelReminderInTx(tx, { reminder_id: a.reminderId, conversation_id: "conversation_captain", turn_id: turn, at: world.tick() }))).toEqual({ kind: "already_cancelled", reminder_id: a.reminderId });
		expect(rows(world, "SELECT outcome FROM reminders ORDER BY reminder_id")).toEqual([{ outcome: "cancelled" }, { outcome: "fired" }]);
	});

	it("an update that loses (outcome already set) changes zero rows", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "race4");
		const set = reminder(world, turn, "race4_m");
		const sql = "UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=? AND outcome IS NULL";
		expect(world.db.sqlite.prepare(sql).run(world.tick(), set.reminderId).changes).toBe(1);
		expect(world.db.sqlite.prepare(sql).run(world.tick(), set.reminderId).changes).toBe(0);
	});
});

describe("the earliest due time the one timer may arm for (readNextReminderDueAtSync)", () => {
	it("is the exact due time of the earliest reminder without an outcome, and a plain Stop does not hide it", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "next1");
		const late = reminder(world, turn, "next1_late", 300);
		const early = reminder(world, turn, "next1_early", 60);
		expect(readNextReminderDueAtSync(world.db)).toBe(early.dueAt);
		expect(early.dueAt < late.dueAt).toBe(true);
		const stop = submitSessionStop(world.db, { kind: "stop", client_command_id: "next1_stop", requested_by: { kind: "user" }, now: world.tick() });
		expect(stop.kind).toBe("applied");
		expect(readNextReminderDueAtSync(world.db)).toBe(early.dueAt);
	});

	it("is undefined while a Kill has no complete step, and the time is back once a later reminder is set after the Kill completed", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "next2");
		const set = reminder(world, turn, "next2_m", 60);
		expect(readNextReminderDueAtSync(world.db)).toBe(set.dueAt);
		const action = kill(world, "next2");
		// The reminder still has no outcome (the cleanup decides it), but nothing may arm a timer for it: the timer could only spin on a due time that cannot be fired.
		expect(one(world, "SELECT outcome FROM reminders")).toEqual({ outcome: null });
		expect(readNextReminderDueAtSync(world.db)).toBeUndefined();
		world.db.transaction((tx) => cancelSessionKillRemindersInTx(tx, action, world.tick()));
		world.db.transaction((tx) => recordSessionStopStepInTx(tx, { stop_action_id: action, step_key: "complete", result: "completed", at: world.tick() }));
		expect(readNextReminderDueAtSync(world.db)).toBeUndefined();
		const after = reminder(world, addTurn(world, CAPTAIN_HANDLE, "next2_later"), "next2_after", 60);
		expect(readNextReminderDueAtSync(world.db)).toBe(after.dueAt);
	});

	it("a Kill that completed with failures (it has its complete step) no longer hides the time", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "next3");
		const set = reminder(world, turn, "next3_m", 60);
		const action = kill(world, "next3");
		expect(readNextReminderDueAtSync(world.db)).toBeUndefined();
		world.db.transaction((tx) => recordSessionStopStepInTx(tx, { stop_action_id: action, step_key: "complete", result: "completed_with_failures", at: world.tick() }));
		expect(readNextReminderDueAtSync(world.db)).toBe(set.dueAt);
	});
});


describe("user cancellation schema contract", () => {
	it("has a third exact cancellation attribution and a foreign key to its real reminder.cancel Command", async () => {
		const world = await openIdleWorld(START);
		expect((rows(world, "PRAGMA table_info(reminders)") as {name:string}[]).map(row => row.name)).toContain("cancelled_by_command_id");
		expect(rows(world, "PRAGMA foreign_key_list(reminders)")).toEqual(expect.arrayContaining([
			expect.objectContaining({ table: "commands", from: "cancelled_by_command_id", to: "command_id", on_delete: "RESTRICT" }),
		]));
		const commandColumns = (rows(world, "PRAGMA table_info(commands)") as {name:string}[]).map(row => row.name);
		expect(commandColumns).toContain("target_reminder_id");
	});
	it("rejects missing, non-cancel and cross-object user attribution rather than accepting a made-up Turn or Kill", async () => {
		// Explicit fresh rejection attempts: normal winners are exercised through the public writer in reminder-user-cancel.
		const world = await openIdleWorld(START), turn = addTurn(world, CAPTAIN_HANDLE, "user_attribution");
		const set = reminder(world, turn, "user_attribution");
		const ordinary = submitCommandForUserAttribution(world);
		for (const id of ["missing_command", ordinary]) {
			expect(() => world.db.sqlite.prepare("UPDATE reminders SET outcome='cancelled',outcome_at=?,cancelled_by_command_id=? WHERE reminder_id=?").run(world.tick(),id,set.reminderId)).toThrow();
		}
		expect(one(world,"SELECT outcome,cancelled_by_command_id,cancelled_by_turn_id,cancelled_by_stop_action_id FROM reminders WHERE reminder_id=?",set.reminderId)).toEqual({ outcome:null,cancelled_by_command_id:null,cancelled_by_turn_id:null,cancelled_by_stop_action_id:null });
	});
});

function submitCommandForUserAttribution(world: IdleWorld): string {
	const result = submitCommand(world.db, { command_type:"captain.send_message",client_command_id:"ordinary_not_cancel",conversation_id:"conversation_captain",input:{text:"ordinary"},now:world.tick() });
	if(result.kind!=="accepted") throw new Error(JSON.stringify(result));
	return result.command.command_id;
}
