import { describe, expect, it } from "vitest";

import { shellBackgroundCallSql } from "../../../../../core";
import {
	readOpenDetachedShellCalls, readToolMoveStateSync, readUndeliveredRuntimeNoticesForQueueSync, recordToolDetachmentInTx, startManagedShell, markManagedShellRunning,
} from "../../../../../storage";
import { stopExactTurnInTx } from "../../../../../storage/sessions/executionScopeStop";
import { inputCarrier, insertRuntimeDelivery } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";
import { addTeammate, addTurn, endShell, finishTool, finishTurn, openIdleWorld, CAPTAIN_HANDLE, shellExitNoticeId, startAsyncShell, startTool, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";

// The durable fact that the user moved a running call to the background. Facts are
// built with the real storage writers. The clock is 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";
const record = (world: IdleWorld, toolInvocationId: string) => world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: toolInvocationId, at: world.tick() }));
const rowCount = (world: IdleWorld) => (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocation_detachments").get() as { n: number }).n;
/** Captain has one live Turn at a time: a world has one, made on first use, and its calls run one after the other. */
const captainTurns = new WeakMap<IdleWorld, string>();
const captainTurn = (world: IdleWorld) => {
	let turnId = captainTurns.get(world);
	if (!turnId) { turnId = addTurn(world, CAPTAIN_HANDLE, "captain"); captainTurns.set(world, turnId); }
	return turnId;
};
const captainCall = (world: IdleWorld, tag: string, toolId: string, args: Record<string, unknown>) => startTool(world, captainTurn(world), tag, toolId, args as never);
const foregroundShell = (world: IdleWorld, tag: string, extra: Record<string, unknown> = {}) => captainCall(world, tag, "tool:shell.exec", { command: `run-${tag}`, ...extra });

describe("the schema", () => {
	it("has the detachment table, only inserted into", async () => {
		const world = await openIdleWorld(START);
		const columns = (world.db.sqlite.prepare("PRAGMA table_info(tool_invocation_detachments)").all() as Array<{ name: string }>).map((column) => column.name);
		expect(columns).toEqual(["tool_invocation_id", "detached_by", "detached_at"]);
		const call = foregroundShell(world, "immutable");
		expect(record(world, call)).toMatchObject({ kind: "recorded" });
		expect(() => world.db.sqlite.prepare("UPDATE tool_invocation_detachments SET detached_at='x'").run()).toThrow(/immutable/i);
		expect(() => world.db.sqlite.prepare("DELETE FROM tool_invocation_detachments").run()).toThrow(/cannot be deleted/i);
	});
});

describe("recording a detachment", () => {
	it("records a running foreground shell call of Captain once; a second try answers already_detached and writes nothing", async () => {
		const world = await openIdleWorld(START);
		const call = foregroundShell(world, "once");
		expect(readToolMoveStateSync(world.db, call)).toEqual({ can_move: true });
		expect(record(world, call)).toEqual({ kind: "recorded" });
		expect(record(world, call)).toEqual({ kind: "already_detached" });
		expect(rowCount(world)).toBe(1);
		const state = readToolMoveStateSync(world.db, call);
		expect(state).toMatchObject({ can_move: false, moved_at: expect.any(String) });
	});

	it("records a running foreground graph.run call of Captain, with the mode omitted or foreground", async () => {
		for (const [tag, args] of [["omitted", {}], ["fg", { mode: "foreground" }]] as const) {
			const world = await openIdleWorld(START);
			const call = captainCall(world, tag, "tool:graph.run", { graph_id: "graph_x", ...args });
			expect(record(world, call), tag).toEqual({ kind: "recorded" });
			expect(rowCount(world)).toBe(1);
		}
	});

	it("refuses an ended call, writes nothing, and the table refuses it too", async () => {
		const world = await openIdleWorld(START);
		const call = foregroundShell(world, "ended");
		finishTool(world, call);
		expect(readToolMoveStateSync(world.db, call)).toEqual({ can_move: false });
		expect(record(world, call)).toEqual({ kind: "not_running" });
		expect(rowCount(world)).toBe(0);
		expect(() => world.db.sqlite.prepare("INSERT INTO tool_invocation_detachments (tool_invocation_id, detached_by, detached_at) VALUES (?, 'user', ?)").run(call, world.tick()))
			.toThrow(/running/i);
		expect(record(world, "tool_unknown")).toEqual({ kind: "not_running" });
	});

	// graph.run keeps the writing the model used.
	it("reads a graph.run mode: background is not movable, foreground is", async () => {
		for (const [mode, movable] of [["background", false], ["foreground", true]] as const) {
			const world = await openIdleWorld(START);
			const call = captainCall(world, `mode_${mode}`, "tool:graph.run", { graph_id: "g", mode });
			expect(readToolMoveStateSync(world.db, call)?.can_move, mode).toBe(movable);
			expect(record(world, call), mode).toEqual(movable ? { kind: "recorded" } : { kind: "not_movable" });
		}
	});

	it("refuses what is not Captain's foreground shell.exec or graph.run, and the table refuses it too", async () => {
		const cases: Array<[string, (world: IdleWorld) => string]> = [
			["teammate shell", (world) => startTool(world, addTurn(world, addTeammate(world, "tester"), "char"), "char", "tool:shell.exec", { command: "x" })],
			["background shell", (world) => foregroundShell(world, "bg", { mode: "background" })],
			["background shell", (world) => foregroundShell(world, "alias", { mode: "background" })],
			["background run", (world) => captainCall(world, "bgrun", "tool:graph.run", { graph_id: "g", mode: "background" })],
			["other tool", (world) => captainCall(world, "read", "tool:file.read", { path: "a" })],
		];
		for (const [name, make] of cases) {
			const world = await openIdleWorld(START);
			const call = make(world);
			expect(readToolMoveStateSync(world.db, call)?.can_move, name).toBe(false);
			expect(record(world, call), name).toEqual({ kind: "not_movable" });
			expect(() => world.db.sqlite.prepare("INSERT INTO tool_invocation_detachments (tool_invocation_id, detached_by, detached_at) VALUES (?, 'user', ?)").run(call, world.tick()), name).toThrow();
			expect(rowCount(world), name).toBe(0);
		}
	});
});

describe("what a detachment changes for a shell", () => {
	function movedShell(world: IdleWorld, tag: string, detach: boolean) {
		const call = foregroundShell(world, tag);
		const turnId = (world.db.sqlite.prepare("SELECT call.turn_id FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id WHERE tool.tool_invocation_id=?").get(call) as { turn_id: string }).turn_id;
		if (detach) expect(record(world, call)).toEqual({ kind: "recorded" });
		const processRef = `process_${tag}`;
		finishTool(world, call, { mode: "background", process_ref: processRef, command_display: `run-${tag}` });
		startManagedShell(world.db, { process_ref: processRef, origin_tool_invocation_id: call, command: `run-${tag}`, created_at: world.tick() });
		markManagedShellRunning(world.db, processRef, { started_at: world.tick() });
		return { call, turnId, processRef };
	}

	it("owes the exit notice of a moved call, and of no call that was not moved and did not ask for a background command", async () => {
		const world = await openIdleWorld(START);
		const moved = movedShell(world, "moved", true);
		const plain = movedShell(world, "plain", false);
		endShell(world, moved.processRef);
		endShell(world, plain.processRef);
		finishTurn(world, moved.turnId, "conversation_captain");
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.notice_id)).toEqual([shellExitNoticeId(moved.call)]);
	});

	it("the delivery table refuses the notice of a call that neither asked for a background command nor was moved", async () => {
		const world = await openIdleWorld(START);
		const plain = movedShell(world, "plain2", false);
		endShell(world, plain.processRef);
		expect(() => insertRuntimeDelivery(world.db, shellExitNoticeId(plain.call), inputCarrier(world, "conversation_captain", "plain2"), world.tick())).toThrow(/requires an ended command/);
	});

	it("counts as a background call everywhere the recorded call is read, so a stop of the Turn does not stop it but still stops a plain foreground one", async () => {
		const world = await openIdleWorld(START);
		const moved = movedShell(world, "keep", true);
		const sameTurnPlain = (() => {
			const call = startTool(world, moved.turnId, "keep_plain", "tool:shell.exec", { command: "run-keep_plain" });
			finishTool(world, call, { mode: "background", process_ref: "process_keep_plain", command_display: "run-keep_plain" });
			startManagedShell(world.db, { process_ref: "process_keep_plain", origin_tool_invocation_id: call, command: "run-keep_plain", created_at: world.tick() });
			markManagedShellRunning(world.db, "process_keep_plain", { started_at: world.tick() });
			return "process_keep_plain";
		})();
		const isBackground = (call: string) => (world.db.sqlite.prepare(`SELECT ${shellBackgroundCallSql("call_item", "tool")} AS background FROM tool_invocations tool JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id WHERE tool.tool_invocation_id=?`).get(call) as { background: number | null }).background;
		expect(isBackground(moved.call)).toBe(1);
		world.db.transaction((tx) => stopExactTurnInTx(tx, moved.turnId, "interrupted", world.tick(), "this_turn_only"));
		const status = (ref: string) => (world.db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(ref) as { s: string }).s;
		expect(status(moved.processRef)).toBe("running");
		expect(status(sameTurnPlain)).not.toBe("running");
	});

	it("an ordinary background call still counts, as before", async () => {
		const world = await openIdleWorld(START);
		const turnId = addTurn(world, CAPTAIN_HANDLE, "plainasync");
		const shell = startAsyncShell(world, turnId, "plainasync_shell", { mode: "background" });
		world.db.transaction((tx) => stopExactTurnInTx(tx, turnId, "interrupted", world.tick(), "this_turn_only"));
		expect((world.db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(shell.processRef) as { s: string }).s).toBe("running");
	});
});

describe("what a restart finds", () => {
	it("lists a moved shell call that has no result yet, and nothing once it has one", async () => {
		const world = await openIdleWorld(START);
		const open = foregroundShell(world, "open");
		expect(readOpenDetachedShellCalls(world.db)).toEqual([]);
		expect(record(world, open)).toEqual({ kind: "recorded" });
		const found = readOpenDetachedShellCalls(world.db);
		expect(found.map((call) => call.tool_invocation_id)).toEqual([open]);
		expect(found[0]).toMatchObject({ turn_id: "turn_captain" });
		finishTool(world, open, { mode: "background", process_ref: "process_open", command_display: "x" });
		expect(readOpenDetachedShellCalls(world.db)).toEqual([]);
	});

	it("lists a named Teammate's handed-back shell call too, with the Teammate's own Turn", async () => {
		const world = await openIdleWorld(START);
		const ada = addTeammate(world, "ada");
		const chatTurn = addTurn(world, ada, "ada_chat");
		const handedBack = startTool(world, chatTurn, "ada_hb", "tool:shell.exec", { command: "sleep 100" });
		expect(world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: handedBack, at: world.tick(), by: "handback" }))).toEqual({ kind: "recorded" });
		// Captain's is listed beside it.
		const open = foregroundShell(world, "captain_open");
		expect(record(world, open)).toEqual({ kind: "recorded" });
		const found = readOpenDetachedShellCalls(world.db);
		expect(found.map((call) => `${call.tool_invocation_id}:${call.turn_id}:${call.detached_by}`).sort()).toEqual([`${handedBack}:${chatTurn}:handback`, `${open}:turn_captain:user`].sort());
		// Once it has its result it is no longer open.
		finishTool(world, handedBack, { mode: "background", process_ref: "process_ada_hb", command_display: "x" });
		expect(readOpenDetachedShellCalls(world.db).map((call) => call.tool_invocation_id)).toEqual([open]);
	});

	it("does not list a call that was never moved", async () => {
		const world = await openIdleWorld(START);
		foregroundShell(world, "plain3");
		expect(readOpenDetachedShellCalls(world.db)).toEqual([]);
	});
});

describe("the moved marker follows what the call really ended as", () => {
	it("a moved call that ended in failure (its result could not be stored, the process was stopped) is no longer shown as moved", async () => {
		const failed = await openIdleWorld(START);
		const call = foregroundShell(failed, "failed_after_move");
		expect(record(failed, call)).toEqual({ kind: "recorded" });
		expect(readToolMoveStateSync(failed.db, call)).toMatchObject({ can_move: false, moved_at: expect.any(String) });
		completeTestModelToolInvocation(failed.db, {
			tool_invocation_id: call, outcome: "failure",
			tool_result: { ok: false, summary: "stopped", error: { code: "tool_terminal_persistence_failed", message: "stopped", retryable: false } },
			terminal_at: failed.tick(),
		});
		expect(readToolMoveStateSync(failed.db, call)).toEqual({ can_move: false });
		const ok = await openIdleWorld(START);
		const done = foregroundShell(ok, "ok_after_move");
		expect(record(ok, done)).toEqual({ kind: "recorded" });
		finishTool(ok, done, { mode: "background", process_ref: "process_ok_after_move", command_display: "x" });
		expect(readToolMoveStateSync(ok.db, done)).toMatchObject({ can_move: false, moved_at: expect.any(String) });
	});
});
