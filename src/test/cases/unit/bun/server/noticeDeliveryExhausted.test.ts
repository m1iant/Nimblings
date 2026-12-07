import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import {
	resetShellProcessRuntimeStateForTests,
	setShellProcessHostStartedAtForTests,
} from "../../../../../server/operations/shellProcessRuntimeState";
import * as storage from "../../../../../storage";
import { recordDueRemindersFiredSync, readCaptainRemindersForPageSync, scheduleReminderInTx } from "../../../../../storage";
import {
	addTeammate,
	addTurn,
	endChild,
	endShell,
	finishTool,
	finishTurn,
	openIdleWorld,
	CAPTAIN_HANDLE,
	startTool,
	shellExitNoticeId,
	spawnNotifyChild,
	startAsyncShell,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { insertRuntimeDelivery, insertSpawnDelivery, systemCarrier } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// A notice sent three times and never read stays a fact one can read, so
// the Processes page (a later step) can say "sent 3 times, never read". Only data is asserted here; the page shows nothing yet.

const START = "2030-01-01T00:00:00.000Z";

beforeEach(() => {
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
});
afterEach(() => resetShellProcessRuntimeStateForTests());

function contextOf(world: IdleWorld): AppServerContext {
	return {
		sessionId: world.db.session.session_id,
		db: world.db,
		shellProcessController: { snapshot: () => undefined, heldProcessRefs: () => [], async stop() { throw new Error("unused"); } },
		flowRunService: { async startGraphVersionRun() { throw new Error("unused"); } },
	} as unknown as AppServerContext;
}

/** `count` deliveries whose carrier Turn failed before any model answer: sent, never read. */
let carriers = 0;
function unreadShellDeliveries(world: IdleWorld, noticeId: string, handle: ReturnType<typeof addTeammate>, count: number): void {
	for (let n = 0; n < count; n += 1) insertRuntimeDelivery(world.db, noticeId, systemCarrier(world, handle, `shell_${carriers += 1}`, "failed").itemId, world.tick());
}

describe("a notice sent three times and never read", () => {
	it("reads as exhausted from storage, and not before the third delivery or when one counts", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "status");
		const shell = startAsyncShell(world, turn, "status_shell");
		const noticeId = shellExitNoticeId(shell.toolInvocationId);
		endShell(world, shell.processRef);
		finishTurn(world, turn, tester.conversationId);
		const status = () => (storage as unknown as { readNoticeDeliveryStatusSync(source: unknown, input: { kind: string; id: string }): unknown })
			.readNoticeDeliveryStatusSync(world.db, { kind: "runtime_notice", id: noticeId });
		expect(status()).toEqual({ attempts: 0, counted: false, exhausted: false });
		unreadShellDeliveries(world, noticeId, tester, 2);
		expect(status()).toEqual({ attempts: 2, counted: false, exhausted: false });
		unreadShellDeliveries(world, noticeId, { ...tester }, 1);
		expect(status()).toEqual({ attempts: 3, counted: false, exhausted: true });
	});

	it("is a field of the Processes read for the Shell command and for the background round", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "dto");
		const shell = startAsyncShell(world, turn, "dto_shell");
		const noticeId = shellExitNoticeId(shell.toolInvocationId);
		endShell(world, shell.processRef);
		const nimbling = spawnNotifyChild(world, tester, turn, "dto_nimbling");
		endChild(world, nimbling.childTurnId);
		finishTurn(world, turn, tester.conversationId);

		const read = async () => {
			const result = await readSessionProcesses(contextOf(world), 50);
			if (result.status !== "ok") throw new Error("expected ok");
			return { process: result.processes.find((row) => row.process_ref === shell.processRef), agent: result.agents.find((row) => row.agent_spawn_id === nimbling.agentSpawnId) };
		};
		let seen = await read();
		expect(seen.process?.notice_delivery_exhausted).toBeUndefined();
		expect(seen.agent?.result_delivery_exhausted).toBeUndefined();

		unreadShellDeliveries(world, noticeId, tester, 2);
		for (let n = 0; n < 2; n += 1) insertSpawnDelivery(world.db, nimbling.agentSpawnId, systemCarrier(world, tester, `spawn_${carriers += 1}`, "failed").itemId, world.tick());
		seen = await read();
		expect(seen.process?.notice_delivery_exhausted).toBeUndefined();
		expect(seen.agent?.result_delivery_exhausted).toBeUndefined();

		unreadShellDeliveries(world, noticeId, tester, 1);
		insertSpawnDelivery(world.db, nimbling.agentSpawnId, systemCarrier(world, tester, `spawn_${carriers += 1}`, "failed").itemId, world.tick());
		seen = await read();
		expect(seen.process?.notice_delivery_exhausted).toBe(true);
		expect(seen.agent?.result_delivery_exhausted).toBe(true);
	});
});

describe("a reminder notice on the Captain page", () => {
	it("is delivered only while a delivery counts, and says when three were sent and none read", async () => {
		const world = await openIdleWorld(START);
		const turn = addTurn(world, CAPTAIN_HANDLE, "wake");
		const toolId = startTool(world, turn, "wake_call", "tool:captain.reminder_set", { delay_seconds: 600, note: "look again" });
		finishTool(world, toolId, { reminder_id: toolId });
		const scheduled = world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: toolId, conversation_id: "conversation_captain", turn_id: turn, note: "look again", delay_seconds: 600, now: world.tick() }));
		if (scheduled.kind !== "scheduled") throw new Error("not scheduled");
		recordDueRemindersFiredSync(world.db, scheduled.due_at);
		finishTurn(world, turn, "conversation_captain");
		const page = () => readCaptainRemindersForPageSync(world.db, "conversation_captain")[0]!;
		expect(page()).toMatchObject({ state: "fired" });
		insertRuntimeDelivery(world.db, scheduled.notice_id, systemCarrier(world, CAPTAIN_HANDLE, `wake_${carriers += 1}`, "failed").itemId, world.tick());
		// Sent once, never read: not delivered yet (it is owed again), and not exhausted.
		expect(page().state).toBe("fired");
		expect(page().delivery_exhausted).toBeUndefined();
		for (let n = 0; n < 2; n += 1) insertRuntimeDelivery(world.db, scheduled.notice_id, systemCarrier(world, CAPTAIN_HANDLE, `wake_${carriers += 1}`, "failed").itemId, world.tick());
		expect(page().state).toBe("fired");
		expect(page().delivery_exhausted).toBe(true);
	});
});
