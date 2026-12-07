import { describe, expect, it } from "vitest";
import { listOwedFlowRunTerminalNotices, startTurn, type SessionDbHandle } from "../../../../../storage";
import { PRODUCT_TABLE_NAMES } from "../../../../../storage/sqlite/schema/schema";
import { CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL } from "../../../../../storage/sqlite/schema/schemaCaptainRuntimeNotices";
import { MAX_NOTICE_DELIVERIES } from "../../../../../storage/sqlite/schema/schemaNoticeCarrier";
import {
	addTeammate, addTurn, endChild, endShell, finishTurn, openIdleWorld, shellExitNoticeId, CAPTAIN_HANDLE, spawnNotifyChild, startAsyncShell, startTool,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import {
	CLOCK_START, cancelQueuedCommand, endedFlow, endedShellNotice, failQueuedCommand, failTurn, inputCarrier, insertFlowDelivery, insertRuntimeDelivery, insertSpawnDelivery,
	moreSystemItem, queueCaptainInput, systemCarrier,
} from "../../../../support/fixtures/storage/noticeCarrierFixture";

// The structure a new database has for notice delivery: the Stop tables, the three delivery tables and their triggers. Every rule here
// is the rule of a trigger or a CHECK, tried with rows the product's own writers made. (Clock: 2030-01-01, so nothing depends on the
// real time.)

const rows = (db: SessionDbHandle, sql: string, ...params: Array<string | number>) => db.sqlite.prepare(sql).all(...params);
const columns = (db: SessionDbHandle, table: string) => (rows(db, `PRAGMA table_info(${table})`) as Array<{ name: string }>).map((column) => column.name);
const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("structure of a new database", () => {
	it("has the four Stop tables, delivery tables without a kind column, and the commands index", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const db = world.db;
		expect(MAX_NOTICE_DELIVERIES).toBe(3);
		expect(columns(db, "storage_metadata")).toEqual(["session_id", "created_at"]);
		for (const table of ["session_stop_actions", "session_stop_action_receivers", "session_stop_action_steps", "session_stop_summary_deliveries"]) {
			expect(PRODUCT_TABLE_NAMES).toContain(table);
			expect(count(db, table)).toBe(0);
		}
		expect(PRODUCT_TABLE_NAMES).toHaveLength(42);
		expect(PRODUCT_TABLE_NAMES).not.toContain("captain_runtime_notice_sources");
		expect(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'captain_runtime_notice_sources%'").all()).toEqual([]);
		expect(columns(db, "captain_runtime_notice_deliveries")).toEqual(["delivery_id", "notice_id", "item_id", "created_at"]);
		expect(columns(db, "agent_spawn_deliveries")).toEqual(["delivery_id", "agent_spawn_id", "item_id", "created_at"]);
		expect(columns(db, "reminders")).toContain("cancelled_by_stop_action_id");
		expect(db.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name='commands_input_item_idx'").get())
			.toEqual({ sql: "CREATE INDEX commands_input_item_idx ON commands(input_item_id) WHERE input_item_id IS NOT NULL" });
	});
});

function addAction(db: SessionDbHandle, id: string, kind: "stop" | "kill", requestedAt: string): void {
	db.sqlite.prepare(`INSERT INTO session_stop_actions (stop_action_id, client_command_id, request_hash, kind, requested_by_json, session_paused, scope_json, requested_at)
		VALUES (?, ?, 'hash', ?, '{"kind":"user"}', 0, '{}', ?)`).run(id, `client_${id}`, kind, requestedAt);
}

describe("Captain runtime notice deliveries", () => {
	async function ended() {
		const world = await openIdleWorld(CLOCK_START);
		const source = endedShellNotice(world, CAPTAIN_HANDLE, "captain_shell");
		return { world, ...source };
	}

	it("refuses a second delivery while the first still counts, and accepts one when its carrier Turn failed unanswered", async () => {
		const { world, noticeId } = await ended();
		const db = world.db;
		const first = systemCarrier(world, CAPTAIN_HANDLE, "a");
		insertRuntimeDelivery(db, noticeId, first.itemId, world.tick());
		// The carrier Turn is running: the notice counts as delivered, a second delivery is refused (by the trigger, not a key).
		expect(() => insertRuntimeDelivery(db, noticeId, inputCarrier(world, "conversation_captain", "b"), world.tick())).toThrow(/already delivered/u);
		// The carrier Turn fails before any model answer: its Item no longer reaches later requests, the notice may go again.
		failTurn(world, first.turnId);
		const second = systemCarrier(world, CAPTAIN_HANDLE, "c");
		insertRuntimeDelivery(db, noticeId, second.itemId, world.tick());
		expect(rows(db, "SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=? ORDER BY delivery_id", noticeId)).toEqual([{ item_id: first.itemId }, { item_id: second.itemId }]);
		// Refused again while the second carrier Turn runs.
		expect(() => insertRuntimeDelivery(db, noticeId, inputCarrier(world, "conversation_captain", "d"), world.tick())).toThrow(/already delivered/u);
	});

	it("allows three deliveries and refuses the fourth even when none of them counts", async () => {
		const { world, noticeId } = await ended();
		const db = world.db;
		for (const tag of ["x1", "x2", "x3"]) insertRuntimeDelivery(db, noticeId, systemCarrier(world, CAPTAIN_HANDLE, tag, "failed").itemId, world.tick());
		expect(() => insertRuntimeDelivery(db, noticeId, systemCarrier(world, CAPTAIN_HANDLE, "x4", "failed").itemId, world.tick())).toThrow(/redelivered too often/u);
		expect(count(db, "captain_runtime_notice_deliveries")).toBe(3);
	});

	it("keeps counting a carrier whose Turn failed after a model answer, or completed", async () => {
		const { world, noticeId } = await ended();
		const db = world.db;
		insertRuntimeDelivery(db, noticeId, systemCarrier(world, CAPTAIN_HANDLE, "answered", "failed_after_answer").itemId, world.tick());
		expect(() => insertRuntimeDelivery(db, noticeId, systemCarrier(world, CAPTAIN_HANDLE, "next", "completed").itemId, world.tick())).toThrow(/already delivered/u);
		const other = await ended();
		insertRuntimeDelivery(other.world.db, other.noticeId, systemCarrier(other.world, CAPTAIN_HANDLE, "done", "completed").itemId, other.world.tick());
		expect(() => insertRuntimeDelivery(other.world.db, other.noticeId, systemCarrier(other.world, CAPTAIN_HANDLE, "again").itemId, other.world.tick())).toThrow(/already delivered/u);
	});

	it("refuses a delivery that has no Item", async () => {
		const { world, noticeId } = await ended();
		expect(() => insertRuntimeDelivery(world.db, noticeId, null, world.tick())).toThrow(/NOT NULL/u);
		expect(count(world.db, "captain_runtime_notice_deliveries")).toBe(0);
	});

	it("refuses a delivery of a source that has not ended", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "still_running");
		const shell = startAsyncShell(world, turn, "unended");
		const noticeId = shellExitNoticeId(shell.toolInvocationId);
		expect(() => insertRuntimeDelivery(world.db, noticeId, inputCarrier(world, "conversation_captain", "early"), world.tick())).toThrow(/requires an ended command/u);
		expect(count(world.db, "captain_runtime_notice_deliveries")).toBe(0);
	});

	it("refuses an Item of another Conversation than the caller's (a Teammate's notice into Captain)", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const tester = addTeammate(world, "tester");
		const source = endedShellNotice(world, tester, "tester_shell");
		const wrong = systemCarrier(world, CAPTAIN_HANDLE, "into_captain");
		expect(() => insertRuntimeDelivery(world.db, source.noticeId, wrong.itemId, world.tick())).toThrow(/requires an ended command or a fired reminder/u);
		insertRuntimeDelivery(world.db, source.noticeId, systemCarrier(world, tester, "into_tester").itemId, world.tick());
		expect(count(world.db, "captain_runtime_notice_deliveries")).toBe(1);
		// The input of a notice Turn is held to the same rule.
		const world2 = await openIdleWorld(CLOCK_START);
		const captainNotice = endedShellNotice(world2, CAPTAIN_HANDLE, "captain_shell2");
		const teammate = addTeammate(world2, "other");
		expect(() => insertRuntimeDelivery(world2.db, captainNotice.noticeId, inputCarrier(world2, teammate.conversationId, "elsewhere"), world2.tick())).toThrow(/requires an ended command or a fired reminder/u);
		insertRuntimeDelivery(world2.db, captainNotice.noticeId, inputCarrier(world2, "conversation_captain", "home"), world2.tick());
		expect(count(world2.db, "captain_runtime_notice_deliveries")).toBe(1);
	});
});

describe("Captain runtime notice deliveries without a source table: the notice id names the call", () => {
	it("refuses a notice id that names no call, and a foreground call", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "no_source");
		const carrier = (tag: string) => inputCarrier(world, "conversation_captain", tag);
		expect(() => insertRuntimeDelivery(world.db, "shell_exit_no_such_call", carrier("none"), world.tick())).toThrow(/requires an ended command or a fired reminder/u);
		const foreground = startAsyncShell(world, turn, "plain_fg", { mode: "foreground" });
		endShell(world, foreground.processRef);
		expect(() => insertRuntimeDelivery(world.db, shellExitNoticeId(foreground.toolInvocationId), carrier("fg"), world.tick())).toThrow(/requires an ended command or a fired reminder/u);
		expect(count(world.db, "captain_runtime_notice_deliveries")).toBe(0);
	});

	it("refuses the notice of a background call made by a Nimbling, which is neither Captain nor a named Teammate", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const tester = addTeammate(world, "tester");
		const parent = addTurn(world, tester, "nimbling_parent");
		const spawn = spawnNotifyChild(world, tester, parent, "nimbling");
		startTurn(world.db, spawn.childTurnId, world.tick());
		const shell = startAsyncShell(world, spawn.childTurnId, "nimbling_shell");
		endShell(world, shell.processRef);
		expect(() => insertRuntimeDelivery(world.db, shellExitNoticeId(shell.toolInvocationId), inputCarrier(world, "conversation_nimbling_nimbling", "nimbling"), world.tick()))
			.toThrow(/requires an ended command or a fired reminder/u);
		expect(count(world.db, "captain_runtime_notice_deliveries")).toBe(0);
	});

	it("takes the notice of a background call once its command has ended, whoever of Captain or a named Teammate started it", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const tester = addTeammate(world, "tester");
		const own = endedShellNotice(world, tester, "tester_bg");
		insertRuntimeDelivery(world.db, own.noticeId, inputCarrier(world, tester.conversationId, "own"), world.tick());
		expect(own.noticeId).toBe(shellExitNoticeId(own.toolInvocationId));
		expect(count(world.db, "captain_runtime_notice_deliveries")).toBe(1);
	});

	it("checks the stored writing of a background call in its own text, and no longer a flag or the old writing", () => {
		expect(CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL).toContain("'$.arguments_json.mode') = 'background'");
		expect(CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL).not.toMatch(/notify_on_exit|'async'|captain_runtime_notice_sources/u);
	});
});

describe("AgentSpawn deliveries", () => {
	async function endedSpawn() {
		const world = await openIdleWorld(CLOCK_START);
		const tester = addTeammate(world, "tester");
		const parent = addTurn(world, tester, "parent");
		const spawn = spawnNotifyChild(world, tester, parent, "kid");
		endChild(world, spawn.childTurnId);
		finishTurn(world, parent, tester.conversationId);
		return { world, tester, parent, spawn };
	}

	it("takes up to three deliveries, only a new one when the earlier carrier no longer counts, and keeps each spawn/item pair unique", async () => {
		const { world, tester, spawn } = await endedSpawn();
		const db = world.db;
		const first = systemCarrier(world, tester, "s1");
		insertSpawnDelivery(db, spawn.agentSpawnId, first.itemId, world.tick());
		expect(() => insertSpawnDelivery(db, spawn.agentSpawnId, inputCarrier(world, tester.conversationId, "s2"), world.tick())).toThrow(/already delivered/u);
		failTurn(world, first.turnId);
		insertSpawnDelivery(db, spawn.agentSpawnId, systemCarrier(world, tester, "s3", "failed").itemId, world.tick());
		// A failed carrier may be reused by other sources, but not by the same source again.
		expect(() => insertSpawnDelivery(db, spawn.agentSpawnId, first.itemId, world.tick())).toThrow(/UNIQUE/u);
		insertSpawnDelivery(db, spawn.agentSpawnId, systemCarrier(world, tester, "s4", "failed").itemId, world.tick());
		expect(() => insertSpawnDelivery(db, spawn.agentSpawnId, systemCarrier(world, tester, "s5", "failed").itemId, world.tick())).toThrow(/redelivered too often/u);
		expect(count(db, "agent_spawn_deliveries")).toBe(3);
	});

	it("allows two ended Agents on one carrier while each source still rejects another counting carrier", async () => {
		const world = await openIdleWorld(CLOCK_START), tester = addTeammate(world, "tester");
		const parent = addTurn(world, tester, "shared_parent");
		const children = ["a", "b"].map(tag => spawnNotifyChild(world, tester, parent, `shared_${tag}`));
		finishTurn(world, parent, tester.conversationId);
		for (const child of children) endChild(world, child.childTurnId);
		const carrier = inputCarrier(world, tester.conversationId, "shared");
		for (const child of children) insertSpawnDelivery(world.db, child.agentSpawnId, carrier, world.tick());
		expect(rows(world.db, "SELECT agent_spawn_id,item_id FROM agent_spawn_deliveries ORDER BY delivery_id")).toEqual(children.map(child => ({ agent_spawn_id: child.agentSpawnId, item_id: carrier })));
		for (const child of children) expect(() => insertSpawnDelivery(world.db, child.agentSpawnId, inputCarrier(world, tester.conversationId, `duplicate_${child.agentSpawnId}`), world.tick())).toThrow(/already delivered/u);
	});

	it("refuses a notice Item of another Conversation than the caller's, and a delivery without an Item", async () => {
		const { world, tester, spawn } = await endedSpawn();
		const db = world.db;
		expect(() => insertSpawnDelivery(db, spawn.agentSpawnId, inputCarrier(world, "conversation_captain", "wrong"), world.tick())).toThrow(/requires an ended background round/u);
		insertSpawnDelivery(db, spawn.agentSpawnId, inputCarrier(world, tester.conversationId, "right"), world.tick());
		expect(count(db, "agent_spawn_deliveries")).toBe(1);
		const second = await endedSpawn();
		expect(() => insertSpawnDelivery(second.world.db, second.spawn.agentSpawnId, null, second.world.tick())).toThrow(/NOT NULL/u);
		expect(count(second.world.db, "agent_spawn_deliveries")).toBe(0);
	});
});

describe("Flow terminal deliveries use the shared carrier rule (B7)", () => {
	it("owes the end again when the command carrying it failed, and not when it is queued or cancelled", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const db = world.db;
		// Captain is busy, so the input stays queued.
		addTurn(world, CAPTAIN_HANDLE, "captain_busy");
		endedFlow(world, "flow_b7");
		expect(listOwedFlowRunTerminalNotices(db)).toHaveLength(1);
		const queued = queueCaptainInput(world, "queued");
		expect(db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(queued.commandId)).toEqual({ status: "queued" });
		insertFlowDelivery(db, "flow_b7", "notice_turn", queued.itemId, world.tick());
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		// The command failed: the end was not carried, it is owed again (before this version a failed carrier still counted).
		failQueuedCommand(world, queued.commandId);
		expect(listOwedFlowRunTerminalNotices(db)).toHaveLength(1);
		// A second delivery is then accepted; a cancelled carrier counts as handled.
		const second = queueCaptainInput(world, "second");
		insertFlowDelivery(db, "flow_b7", "notice_turn", second.itemId, world.tick());
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		cancelQueuedCommand(world, second.commandId);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		// And a delivery is refused while a counting one stands.
		const third = queueCaptainInput(world, "third");
		expect(() => insertFlowDelivery(db, "flow_b7", "notice_turn", third.itemId, world.tick())).toThrow(/already delivered/u);
	});
});

describe("reminder outcomes", () => {
	async function reminder() {
		const world = await openIdleWorld(CLOCK_START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "waker");
		const tool = startTool(world, turn, "wake", "tool:captain.reminder_set", { seconds: 60, note: "x" });
		world.db.sqlite.prepare("INSERT INTO reminders (reminder_id, conversation_id, created_turn_id, note, created_at, due_at) VALUES (?, 'conversation_captain', ?, 'x', ?, ?)")
			.run(tool, turn, world.tick(), "2030-01-01T01:00:00.000Z");
		return { world, turn, tool };
	}
	const outcome = (db: SessionDbHandle, id: string, kind: string, byTurn: string | null, byAction: string | null) =>
		db.sqlite.prepare("UPDATE reminders SET outcome=?, outcome_at=?, cancelled_by_turn_id=?, cancelled_by_stop_action_id=? WHERE reminder_id=? AND outcome IS NULL").run(kind, "2030-01-01T00:30:00.000Z", byTurn, byAction, id);

	it("is cancelled by a Turn of its Conversation or by a Kill action, never by a Stop action, never by both, never by neither", async () => {
		const { world, turn, tool } = await reminder();
		const db = world.db;
		addAction(db, "stop_1", "stop", world.tick());
		expect(() => outcome(db, tool, "cancelled", null, "stop_1")).toThrow(/cancelled by a Kill action/u);
		expect(() => outcome(db, tool, "cancelled", null, null)).toThrow();
		addAction(db, "kill_1", "kill", world.tick());
		expect(() => outcome(db, tool, "cancelled", turn, "kill_1")).toThrow();
		expect(() => outcome(db, tool, "fired", null, "kill_1")).toThrow();
		outcome(db, tool, "cancelled", null, "kill_1");
		expect(rows(db, "SELECT outcome, cancelled_by_turn_id, cancelled_by_stop_action_id FROM reminders")).toEqual([{ outcome: "cancelled", cancelled_by_turn_id: null, cancelled_by_stop_action_id: "kill_1" }]);
		// Outcomes stay immutable.
		expect(() => db.sqlite.prepare("UPDATE reminders SET outcome_at='x'").run()).toThrow(/immutable/u);
	});

	it("still takes a cancellation by a Turn of its own Conversation and a fired outcome", async () => {
		const { world, turn, tool } = await reminder();
		outcome(world.db, tool, "cancelled", turn, null);
		const second = await reminder();
		outcome(second.world.db, second.tool, "fired", null, null);
		const third = await reminder();
		const tester = addTeammate(third.world, "tester");
		const other = addTurn(third.world, tester, "other_conversation");
		expect(() => outcome(third.world.db, third.tool, "cancelled", other, null)).toThrow(/cancelled by a Turn of its own Conversation/u);
	});
});

describe("Stop action tables", () => {
	it("refuses another Kill or Stop while a Kill has no completion step, then accepts after it", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const db = world.db;
		addAction(db, "kill_a", "kill", world.tick());
		expect(() => addAction(db, "kill_b", "kill", world.tick())).toThrow(/session_kill_in_progress/u);
		expect(() => addAction(db, "stop_b", "stop", world.tick())).toThrow(/session_kill_in_progress/u);
		const step = (key: string, attempt: number, result: string) => db.sqlite.prepare("INSERT INTO session_stop_action_steps (stop_action_id, step_key, attempt, result, recorded_at) VALUES ('kill_a', ?, ?, ?, ?)").run(key, attempt, result, world.tick());
		step("complete", 1, "completed_with_failures");
		addAction(db, "stop_b", "stop", world.tick());
		expect(count(db, "session_stop_actions")).toBe(2);
		// Actions are history: not changed, not deleted; the same client id is refused.
		expect(() => db.sqlite.prepare("UPDATE session_stop_actions SET kind='stop' WHERE stop_action_id='kill_a'").run()).toThrow(/immutable/u);
		expect(() => db.sqlite.prepare("DELETE FROM session_stop_actions WHERE stop_action_id='kill_a'").run()).toThrow(/cannot be deleted/u);
		expect(() => db.sqlite.prepare(`INSERT INTO session_stop_actions (stop_action_id, client_command_id, request_hash, kind, requested_by_json, session_paused, scope_json, requested_at)
			VALUES ('stop_c', 'client_stop_b', 'h', 'stop', '{}', 0, '{}', ?)`).run(world.tick())).toThrow();
		// scope_json must be an object.
		expect(() => db.sqlite.prepare(`INSERT INTO session_stop_actions (stop_action_id, client_command_id, request_hash, kind, requested_by_json, session_paused, scope_json, requested_at)
			VALUES ('stop_d', 'client_d', 'h', 'stop', '{}', 0, '[]', ?)`).run(world.tick())).toThrow();
	});

	it("keeps the step rules: completion once, retry only after a failure, after completion only a process retry, a Stop only completes", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const db = world.db;
		addAction(db, "kill_s", "kill", world.tick());
		const step = (action: string, key: string, attempt: number, result: string) => db.sqlite.prepare("INSERT INTO session_stop_action_steps (stop_action_id, step_key, attempt, result, recorded_at) VALUES (?, ?, ?, ?, ?)").run(action, key, attempt, result, world.tick());
		step("kill_s", "turn:t1", 1, "done");
		step("kill_s", "process:p1", 1, "failed");
		step("kill_s", "reminders", 1, "done");
		// Only the completion step has a completed result, and it is attempt 1.
		expect(() => step("kill_s", "turn:t2", 1, "completed")).toThrow(/completed result/u);
		expect(() => step("kill_s", "complete", 2, "completed")).toThrow(/attempt 1/u);
		expect(() => step("kill_s", "complete", 1, "failed")).toThrow(/attempt 1/u);
		// A retry follows a failed (or unknown) attempt, one attempt after the other; a finished step is not retried.
		expect(() => step("kill_s", "turn:t1", 2, "done")).toThrow(/Only a failed step is retried/u);
		expect(() => step("kill_s", "process:p1", 3, "done")).toThrow(/Only a failed step is retried/u);
		step("kill_s", "process:p1", 2, "unknown_after_restart");
		step("kill_s", "complete", 1, "completed_with_failures");
		// After completion only a process step may be retried; no new step key, no first attempt.
		expect(() => step("kill_s", "turn:t3", 1, "done")).toThrow(/only a process step is retried/u);
		expect(() => step("kill_s", "reminders", 2, "done")).toThrow();
		expect(() => step("kill_s", "process:p9", 1, "done")).toThrow(/only a process step is retried/u);
		step("kill_s", "process:p1", 3, "done");
		// The same step and attempt is recorded once; steps are history.
		expect(() => step("kill_s", "process:p1", 3, "done")).toThrow();
		expect(() => db.sqlite.prepare("UPDATE session_stop_action_steps SET result='failed'").run()).toThrow(/immutable/u);
		expect(() => db.sqlite.prepare("DELETE FROM session_stop_action_steps").run()).toThrow(/cannot be deleted/u);
		// A Stop action has no steps but its completion.
		addAction(db, "stop_s", "stop", world.tick());
		expect(() => step("stop_s", "turn:t1", 1, "done")).toThrow(/only its completion/u);
		step("stop_s", "complete", 1, "completed");
		// Step names are one of the four kinds.
		addAction(db, "kill_t", "kill", world.tick());
		expect(() => step("kill_t", "anything", 1, "done")).toThrow();
		expect(() => step("kill_t", "turn:", 1, "done")).toThrow();
	});

	it("takes a summary delivery only to a receiver, as a system Item of its own Conversation, once while it counts, at most three times", async () => {
		const world = await openIdleWorld(CLOCK_START);
		const db = world.db;
		const tester = addTeammate(world, "tester");
		addAction(db, "stop_sum", "stop", world.tick());
		const deliver = (conversationId: string, itemId: string) => db.sqlite.prepare("INSERT INTO session_stop_summary_deliveries (stop_action_id, conversation_id, item_id, created_at) VALUES ('stop_sum', ?, ?, ?)").run(conversationId, itemId, world.tick());
		const first = systemCarrier(world, tester, "sum1");
		const item = first.itemId;
		// Not a receiver of the action: refused by the foreign key.
		expect(() => deliver(tester.conversationId, item)).toThrow();
		db.sqlite.prepare("INSERT INTO session_stop_action_receivers (stop_action_id, conversation_id) VALUES ('stop_sum', ?)").run(tester.conversationId);
		expect(() => db.sqlite.prepare("INSERT INTO session_stop_action_receivers (stop_action_id, conversation_id) VALUES ('stop_sum', ?)").run(tester.conversationId)).toThrow();
		// A user_input Item, or a system Item of another Conversation, is not a summary carrier.
		expect(() => deliver(tester.conversationId, inputCarrier(world, tester.conversationId, "sum_input"))).toThrow(/requires a system Item/u);
		expect(() => deliver(tester.conversationId, systemCarrier(world, CAPTAIN_HANDLE, "sum_captain", "completed").itemId)).toThrow(/requires a system Item/u);
		deliver(tester.conversationId, item);
		expect(() => deliver(tester.conversationId, moreSystemItem(world, tester, first.turnId, "sum2"))).toThrow(/already delivered/u);
		// The carrier Turn failed unanswered: delivered again, up to three rows in all.
		failTurn(world, first.turnId);
		for (const tag of ["sum3", "sum4"]) deliver(tester.conversationId, systemCarrier(world, tester, tag, "failed").itemId);
		expect(() => deliver(tester.conversationId, systemCarrier(world, tester, "sum5", "failed").itemId)).toThrow(/redelivered too often/u);
		expect(count(db, "session_stop_summary_deliveries")).toBe(3);
		expect(() => db.sqlite.prepare("UPDATE session_stop_summary_deliveries SET created_at='x'").run()).toThrow(/immutable/u);
		expect(() => db.sqlite.prepare("DELETE FROM session_stop_action_receivers").run()).toThrow(/cannot be deleted/u);
	});
});
