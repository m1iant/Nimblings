import { runCaptainStartupDeliveries } from "../../../../../server/bootstrap/start";
import { describe, expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openIdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";

// REFACTOR-ASYNC-20261113 / WP22 / DONE-4-D. Only provider responses are scripted.
// HTTP authorization/transport remains the page squad's assignment; this calls the public storage writer.
type UserCancelInput = { client_command_id: string; reminder_id: string; expected_conversation_id: string; now?: string };
type UserCancelResult = { kind: "cancelled" | "idempotent" | "conflict" | "already_fired" | "already_cancelled" | "not_found" | "not_yours"; command_id?: string };
type UserCancel = (db: storage.SessionDbHandle, input: UserCancelInput) => UserCancelResult;
function cancelUser(db: storage.SessionDbHandle, input: UserCancelInput): UserCancelResult {
	const fn = Reflect.get(storage, "cancelReminderAsUser");
	expect(fn, "D must export cancelReminderAsUser through src/storage").toBeTypeOf("function");
	return (fn as UserCancel)(db, input);
}
type Reminder = { reminder_id: string; due_at: string; outcome: string | null; cancelled_by_command_id?: string | null; cancelled_by_turn_id: string | null; cancelled_by_stop_action_id: string | null };
const reminderRows = (world: AsyncKeepWorld) => world.db.sqlite.prepare("SELECT * FROM reminders ORDER BY due_at,reminder_id").all() as Reminder[];
const appliedCancels = (world: AsyncKeepWorld) => world.db.sqlite.prepare("SELECT * FROM commands WHERE command_type='reminder.cancel' AND status='applied' ORDER BY queue_seq").all();

async function withReminders(owner: "captain" | "teammate", run: (world: AsyncKeepWorld, conversationId: string, modelCancel: (id: string) => Promise<void>) => Promise<void>) {
	let cancelTarget: string | undefined, didSet = false;
	await withAsyncKeepWorld({ tag: `user-cancel-${owner}`, teammates: [teammateDefinition("worker", "Worker")], script: call => {
		if (call.turnRequest === 1 && cancelTarget) return { tools: [{ tool_call_id: "model_cancel", tool_id: "tool:captain.reminder_cancel", arguments_json: { reminder_id: cancelTarget } }] };
		if (call.turnRequest === 1 && !didSet) {
			didSet = true;
			return { tools: [120, 3600].map((delay, index) => ({ tool_call_id: `set_${index}`, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: delay, note: `USER-CANCEL-${index}` } })) };
		}
		return { text: "REMINDER ACTION RECORDED" };
	} }, async world => {
		storage.prepareSessionRuntimeStartup(world.db, world.now());
		const send = (text: string) => owner === "captain" ? world.sendCaptain(text) : world.sendTeammate("worker", text);
		await send("SET TWO REMINDERS"); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
		expect(reminderRows(world)).toHaveLength(2);
		await run(world, owner === "captain" ? "conversation_captain" : world.teammates.get("worker")!.conversationId, async id => {
			cancelTarget = id; await send("CANCEL MY REMINDER VIA THE MODEL TOOL"); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			expect(world.db.sqlite.prepare("SELECT COUNT(*) n FROM tool_invocations WHERE tool_id='tool:captain.reminder_cancel'").get()).toEqual({ n: 1 });
		});
	});
}

for (const owner of ["captain", "teammate"] as const) describe(`${owner} user reminder cancellation`, () => {
	it("cancels one pending reminder with its real command, keeps the other pending, and retries the same id without Events or model calls", async () => {
		await withReminders(owner, async (world, conversation) => {
			const [first, other] = reminderRows(world), count = world.model.requests.length;
			const input = { client_command_id: "user_cancel", reminder_id: first!.reminder_id, expected_conversation_id: conversation, now: world.now() };
			const result = cancelUser(world.db, input);
			expect(result).toMatchObject({ kind: "cancelled", command_id: expect.any(String) });
			expect(reminderRows(world)[0]).toMatchObject({ outcome: "cancelled", cancelled_by_command_id: result.command_id, cancelled_by_turn_id: null, cancelled_by_stop_action_id: null });
			expect(reminderRows(world)[1]).toEqual(other);
			expect(appliedCancels(world)).toEqual([expect.objectContaining({ command_id: result.command_id, command_type: "reminder.cancel", status: "applied", target_reminder_id: first!.reminder_id })]);
			expect(storage.readCommandDetailFactsSync(world.db, result.command_id!)).toMatchObject({ command_type: "reminder.cancel", target: {kind:"reminder", reminder_id:first!.reminder_id, conversation_id:conversation} });
			expect(storage.readSessionRemindersForPageSync(world.db).find(row => row.reminder_id === first!.reminder_id)).toMatchObject({ state: "cancelled", cancelled_by: { kind: "user" } });
			const events = world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all();
			expect(cancelUser(world.db, { ...input, now: world.now() })).toMatchObject({ kind: "idempotent", command_id: result.command_id });
			expect(world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all()).toEqual(events);
			await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
			expect(world.model.requests).toHaveLength(count);
			expect(world.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries").all()).toEqual([]);
			world.assertSound();
		});
	});

	it("keeps the winning command on a second tab's cancellation and conflicts on reused id with another target", async () => {
		await withReminders(owner, async (world, conversation) => {
			const [first, other] = reminderRows(world);
			const input = { client_command_id: "same_id", reminder_id: first!.reminder_id, expected_conversation_id: conversation, now: world.now() };
			const won = cancelUser(world.db, input); expect(won.kind).toBe("cancelled");
			const before = reminderRows(world);
			expect(cancelUser(world.db, { ...input, client_command_id: "other_tab", now: world.now() }).kind).toBe("already_cancelled");
			expect(cancelUser(world.db, { ...input, reminder_id: other!.reminder_id, now: world.now() }).kind).toBe("conflict");
			expect(reminderRows(world)).toEqual(before); expect(appliedCancels(world)).toHaveLength(1);
		});
	});

	it("rejects the wrong Conversation and absent/cross-Session ids without claiming any outcome", async () => {
		await withReminders(owner, async (world, conversation) => {
			const first = reminderRows(world)[0]!, before = reminderRows(world), count = world.model.requests.length;
			const otherConversation = owner === "captain" ? world.teammates.get("worker")!.conversationId : "conversation_captain";
			const input = { client_command_id: "not_mine", reminder_id: first.reminder_id, expected_conversation_id: otherConversation, now: world.now() };
			expect(cancelUser(world.db, input).kind).toBe("not_yours");
			expect(cancelUser(world.db, { ...input, client_command_id: "absent", reminder_id: "absent", expected_conversation_id: conversation }).kind).toBe("not_found");
			const another = await openIdleWorld();
			expect(cancelUser(another.db, { ...input, client_command_id: "another_session", expected_conversation_id: "conversation_captain" }).kind).toBe("not_found");
			expect(reminderRows(world)).toEqual(before); expect(appliedCancels(world)).toEqual([]); expect(world.model.requests).toHaveLength(count);
		});
	});

	for (const opponent of ["timer", "model", "kill"] as const) for (const firstWinner of ["user", "opponent"] as const) {
		it(`${firstWinner} wins before ${opponent}: exactly one immutable outcome and accurate attribution`, async () => {
			await withReminders(owner, async (world, conversation, modelCancel) => {
				const first = reminderRows(world)[0]!;
				const user = () => cancelUser(world.db, { client_command_id: "race_user", reminder_id: first.reminder_id, expected_conversation_id: conversation, now: world.now() });
				const other = async () => {
					if (opponent === "timer") expect(storage.recordDueRemindersFiredSync(world.db, first.due_at)).toEqual(firstWinner === "user" ? [] : [first.reminder_id]);
					else if (opponent === "model") await modelCancel(first.reminder_id);
					else {
						const stop = storage.submitSessionStop(world.db, { kind: "kill", client_command_id: "race_kill", requested_by: { kind: "user" }, now: world.now() });
						expect(stop.kind).toBe("applied");
						if (stop.kind !== "applied") throw new Error(JSON.stringify(stop));
						await world.context.sessionKillCleanupService!.run(stop.action.stop_action_id);
					}
				};
				if (firstWinner === "user") {
					const result = user(); expect(result.kind).toBe("cancelled");
					const won = reminderRows(world)[0]; await other(); expect(reminderRows(world)[0]).toEqual(won);
					expect(won).toMatchObject({ cancelled_by_command_id: result.command_id, cancelled_by_turn_id: null, cancelled_by_stop_action_id: null });
				} else {
					await other(); const won = reminderRows(world)[0];
					const lost = user();
					expect(lost.kind).toBe(opponent === "timer" ? "already_fired" : "already_cancelled");
					const afterLoss = world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all();
					expect(user()).toEqual(lost);
					expect(world.db.sqlite.prepare("SELECT * FROM events ORDER BY event_seq").all()).toEqual(afterLoss);
					expect(reminderRows(world)[0]).toEqual(won); expect(appliedCancels(world)).toEqual([]);
					expect(won).toMatchObject({ cancelled_by_command_id: null, outcome: opponent === "timer" ? "fired" : "cancelled" });
					if (opponent === "model") expect(won!.cancelled_by_turn_id).toEqual(expect.any(String));
					if (opponent === "kill") expect(won!.cancelled_by_stop_action_id).toEqual(expect.any(String));
				}
			});
		});
	}

	it("does not retract an already-delivered fired notice or start another model request", async () => {
		await withReminders(owner, async (world, conversation) => {
			const first = reminderRows(world)[0]!;
			expect(storage.recordDueRemindersFiredSync(world.db, first.due_at)).toEqual([first.reminder_id]);
			await runCaptainStartupDeliveries(world.context); await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
			const delivered = world.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all();
			expect(delivered).toHaveLength(1);
			expect(world.model.requests.some(call => call.request.input.some(item => item.text.includes(`[Runtime notice, not a user message] Reminder ${first.reminder_id}`)))).toBe(true);
			const requests = world.model.requests.length, before = reminderRows(world);
			expect(cancelUser(world.db, { client_command_id: "too_late", reminder_id: first.reminder_id, expected_conversation_id: conversation, now: world.now() }).kind).toBe("already_fired");
			expect(reminderRows(world)).toEqual(before);
			expect(world.db.sqlite.prepare("SELECT * FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all()).toEqual(delivered);
			await world.waitForAgentsIdle(); await world.waitForCaptainIdle(); expect(world.model.requests).toHaveLength(requests);
		});
	});

	it("survives reopen, stays a user cancellation, and does not open the post-restart notice gate", async () => {
		await withReminders(owner, async (world, conversation) => {
			const copy = await world.snapshotAndRecover(), first = reminderRows(copy)[0]!;
			expect(storage.readConversationReopenStateSync(copy.db, conversation).notice_opening_pending).toBe(true);
			const result = cancelUser(copy.db, { client_command_id: "cancel_after_reopen", reminder_id: first.reminder_id, expected_conversation_id: conversation, now: copy.now() });
			expect(result.kind).toBe("cancelled"); expect(copy.model.requests).toEqual([]);
			expect(storage.readConversationReopenStateSync(copy.db, conversation).notice_opening_pending).toBe(true);
			await copy.reopenRecovered();
			expect(reminderRows(copy)[0]).toMatchObject({ outcome: "cancelled", cancelled_by_command_id: result.command_id });
			expect(storage.readSessionRemindersForPageSync(copy.db).find(row => row.reminder_id === first.reminder_id)).toMatchObject({ state: "cancelled", cancelled_by: { kind: "user" } });
			expect(copy.model.requests).toEqual([]); expect(storage.readConversationReopenStateSync(copy.db, conversation).notice_opening_pending).toBe(true);
		});
	});

	it("fresh rejection: a real user-cancel Command cannot attribute cancellation of another reminder", async () => {
		await withReminders(owner, async (world, conversation) => {
			const [first, other] = reminderRows(world);
			const won = cancelUser(world.db, { client_command_id: "real_cancel", reminder_id: first!.reminder_id, expected_conversation_id: conversation, now: world.now() });
			expect(won.kind).toBe("cancelled");
			expect(() => world.db.sqlite.prepare("UPDATE reminders SET outcome='cancelled',outcome_at=?,cancelled_by_command_id=? WHERE reminder_id=?").run(world.now(), won.command_id!, other!.reminder_id)).toThrow();
			expect(reminderRows(world)[1]).toEqual(other);
		});
	});
});
