import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { addTurn, finishTurn, openIdleWorld, CAPTAIN_HANDLE, spawnChild } from "../../../../support/fixtures/storage/teammateIdleFixture";

// REFACTOR-ASYNC-20261113 / WP22 / task42: a background round has no independent Resume.
for (const close of ["normal", "lost"] as const) for (const state of ["queued", "running"] as const) {
	const clockWentBack = close === "normal" && state === "running";
	it(`${close} host cut interrupts a ${state} background round with no active operation${clockWentBack ? " even if the clock went back" : ""}`, async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z"), db = world.db;
		storage.prepareSessionRuntimeStartup(db, world.tick());
		const caller = addTurn(world, CAPTAIN_HANDLE, "caller");
		const child = spawnChild(world, CAPTAIN_HANDLE, caller, "between_requests", "background");
		const startedAt = state === "running" ? world.tick() : undefined;
		if (startedAt) storage.startTurn(db, child.childTurnId, startedAt);
		finishTurn(world, caller, CAPTAIN_HANDLE.conversationId);
		expect(db.sqlite.prepare("SELECT COUNT(*) n FROM model_calls WHERE turn_id=?").get(child.childTurnId)).toEqual({ n: 0 });
		if (close === "normal") {
			storage.beginSessionRuntimeClose(db, world.tick());
			storage.completeSessionRuntimeClose(db, world.tick());
		}
		storage.prepareSessionRuntimeStartup(db, world.tick());
		const recoveryAt = clockWentBack ? "2029-12-31T23:59:00.000Z" : world.tick();
		const recovery = storage.recoverSessionStartup({ db, now: () => recoveryAt });
		const terminalAt = clockWentBack ? startedAt : recoveryAt;
		expect(db.sqlite.prepare("SELECT status,terminal_at FROM turns WHERE turn_id=?").get(child.childTurnId)).toEqual({
			status: "interrupted", terminal_at: terminalAt,
		});
		expect(recovery.interruptedTurnIds).toContain(child.childTurnId);
		expect(recovery.agentTurnIds).toEqual([]);
		expect(recovery.captainTurnIds).toEqual([]);
		expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(caller)).toEqual({ status: "completed" });
		expect(db.sqlite.prepare("SELECT COUNT(*) n FROM events WHERE subject_id=? AND event_type='turn.interrupted_retryable'").get(child.childTurnId)).toEqual({ n: 0 });
		const terminal = db.sqlite.prepare("SELECT event_seq,payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").all(child.childTurnId);
		expect(terminal).toHaveLength(1);
		expect(db.sqlite.prepare("SELECT occurred_at FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(child.childTurnId))
			.toEqual({ occurred_at: terminalAt });
		expect(storage.readBackgroundNoticeFactsSync(db)).toMatchObject([{ source_kind: "spawn", source_id: child.agentSpawnId, state: "owed",
			reasons: expect.arrayContaining([{ kind: "reopen", epoch_id: expect.any(String), conversation_id: "conversation_captain", waiting_for: "message_or_resume" }]) }]);
		storage.recoverSessionStartup({ db, now: world.tick });
		expect(db.sqlite.prepare("SELECT event_seq,payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").all(child.childTurnId)).toEqual(terminal);
		expect(db.sqlite.prepare("SELECT COUNT(*) n FROM turns").get()).toEqual({ n: 2 });
	});
}
