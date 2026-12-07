import { describe, expect, it } from "vitest";
import { readCaptainQueueOwnedWork } from "../../../../../server/captain/captainMessageQueue";
import { createCaptainMessageQueue } from "../../../../../server/captain/captainMessageQueue";
import { CaptainQueueSelectionDeferredError } from "../../../../../server/captain/captainCommandWaiters";
import { readNoticeWake } from "../../../../../server/captain/captainFlowRunWait";
import { readConversationInterruptNoticeFactsSync, submitCommand } from "../../../../../storage";
import { makeScene, queueNotice, latestNoticeCommand, finishCaller } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { addTurn, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";

// WP22 / REFACTOR-ASYNC-20261113. Real source, Interrupt, delivery and queue writers; no forged facts.
describe("Interrupt notice runtime wiring", () => {
	it("Captain selector leaves an old notice queued and selects the later real message", async () => {
		const scene = await makeScene("reminder", "captain"), db = scene.world.db;
		expect(submitCommand(db, { command_type: "conversation.interrupt", client_command_id: "interrupt", conversation_id: scene.owner.conversationId,
			expected_turn_id: scene.caller, now: scene.world.tick() }).kind).toBe("accepted");
		scene.end(); queueNotice(scene);
		const config = { db, sessionId: db.session.session_id, projectRoot: db.session.project_root };
		expect.soft(readCaptainQueueOwnedWork(config, scene.owner.conversationId)).toBeUndefined();
		const message = submitCommand(db, { command_type: "captain.send_message", client_command_id: "continue", conversation_id: scene.owner.conversationId,
			input: { text: "continue" }, now: scene.world.tick() });
		if (message.kind !== "accepted") throw new Error(JSON.stringify(message));
		expect(readCaptainQueueOwnedWork(config, scene.owner.conversationId)?.coordinate.sourceCommandId).toBe(message.command.command_id);
	});
	it("Interrupt after selection makes a deferred drain return without applying a fake notice Turn", async () => {
		const scene = await makeScene("reminder", "captain"), db = scene.world.db;
		finishCaller(scene);
		scene.end(); queueNotice(scene);
		const queue = createCaptainMessageQueue({ db, projectRoot: db.session.project_root, now: () => scene.world.tick() });
		let attempts = 0;
		const result = await queue.drainOwned(scene.owner.conversationId, async work => {
			attempts++;
			// A separate actual user Turn was interrupted after selection and before application.
			if (attempts === 1) {
				const active = addTurn(scene.world, CAPTAIN_HANDLE, "selection_race");
				expect(submitCommand(db, { command_type: "conversation.interrupt", client_command_id: "interrupt", conversation_id: scene.owner.conversationId,
					expected_turn_id: active, now: scene.world.tick() }).kind).toBe("accepted");
			}
			if (!await queue.start(work.input, work.persisted)) throw new CaptainQueueSelectionDeferredError();
			throw new Error("held notice unexpectedly applied");
		});
		expect(result).toEqual({ outcomes: [] });
		expect(attempts).toBe(1);
	});
	for (const source of ["background_shell", "spawn", "reminder", "flow"] as const) it(`${source}: held notice never wakes or enters reported/told, then real application restores wake`, async () => {
		const scene = await makeScene(source, "captain"), db = scene.world.db;
		expect(submitCommand(db, { command_type: "conversation.interrupt", client_command_id: "interrupt", conversation_id: scene.owner.conversationId,
			expected_turn_id: scene.caller, now: scene.world.tick() }).kind).toBe("accepted");
		scene.end(); queueNotice(scene);
		const notice = latestNoticeCommand(scene);
		for (const read of [readNoticeWake]) {
			const reported = new Set<string>();
			expect.soft(read(db, scene.caller, new Set(), reported)).toBeUndefined();
			expect.soft([...reported]).toEqual([]);
		}
		expect(readConversationInterruptNoticeFactsSync(db, scene.owner.conversationId)).toHaveLength(1);
		// The same queued notice becomes eligible without rewriting it when the real message is applied.
		const queue = createCaptainMessageQueue({ db, projectRoot: db.session.project_root, now: () => scene.world.tick() });
		const message = submitCommand(db, { command_type: "captain.send_message", client_command_id: "person", conversation_id: scene.owner.conversationId,
			input: { text: "person" }, now: scene.world.tick() });
		if (message.kind !== "accepted") throw new Error(JSON.stringify(message));
		const selected = readCaptainQueueOwnedWork({ db, sessionId: db.session.session_id, projectRoot: db.session.project_root }, scene.owner.conversationId);
		expect(selected?.coordinate.sourceCommandId).toBe(message.command.command_id);
		if (!selected) throw new Error("missing actual input");
		expect(await queue.start(selected.input, selected.persisted)).toBe(true);
		for (const read of [readNoticeWake]) {
			const reported = new Set<string>();
			expect(read(db, selected.coordinate.turnId, new Set(), reported)).toEqual({ reason: "runtime_notice", delivery_target: "captain_queue" });
			expect([...reported]).toEqual([notice.command_id]);
			expect(read(db, selected.coordinate.turnId, reported, new Set())).toBeUndefined();
		}
	});
});
