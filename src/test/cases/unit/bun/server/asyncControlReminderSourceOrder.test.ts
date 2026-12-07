import { expect, it } from "vitest";
import { postSessionStopRoute, readSessionPage } from "../../../../../server";
import { captainScheduledReminderNoticeId } from "../../../../../core";
import { listSessionStopActionsSync, readTeammateBusyReasonsSync, readUndeliveredRuntimeNoticesForQueueSync,
	recordDueRemindersFiredSync, scheduleReminderInTx, submitSessionStop } from "../../../../../storage";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { scanResume, summaryDeliveries } from "../../../../support/fixtures/server/stopResumeSummary.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { addTurn, finishTurn, startTool, finishTool, CAPTAIN_HANDLE, type TeammateHandle } from "../../../../support/fixtures/storage/teammateIdleFixture";

// QUESTION-4b: source preparation uses real writers at a fixed clock; delivery and requests use the product runtime.
// The ordinary-time companion file covers the complete message -> Stop/Kill -> page Run -> reminder_set path.
function setReminder(world: AsyncKeepWorld, owner: TeammateHandle, tag: string) {
	const writer = { db: world.db, tick: world.now };
	const turn = addTurn(writer, owner, tag);
	const tool = startTool(writer, turn, tag, "tool:captain.reminder_set", { delay_seconds: 600, note: tag });
	const accepted = world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: tool, conversation_id: owner.conversationId,
		turn_id: turn, note: tag, delay_seconds: 600, now: world.now() }));
	expect(accepted.kind).toBe("scheduled");
	finishTool(writer, tool, { reminder_id: tool });
	finishTurn(writer, turn, owner.conversationId);
	return tool;
}

for (const kind of ["stop", "kill"] as const) for (const receiver of ["captain", "teammate"] as const) {
	it(`${kind}/${receiver}: equal timestamps are ordered by the captured call boundary, including a Kill without its own event`, async () => {
		await withAsyncKeepWorld({ tag: `reminder-order-${kind}-${receiver}`, clock: { step_ms: 0 },
			teammates: [teammateDefinition("reader", "Read notices.")], script: () => ({ text: "Acknowledged." }),
		}, async (world) => {
			const writer = { db: world.db, tick: world.now };
			const owner: TeammateHandle = receiver === "captain" ? CAPTAIN_HANDLE : { teammateId: "reader", ...world.teammates.get("reader")! };
			const set = (tag: string) => setReminder(world, owner, tag);
			// A fired predecessor outside reminder_ids must still be classified as old, not as a new source.
			let firedBefore: string | undefined;
			if (kind === "kill") {
				firedBefore = set("fired_before_kill");
				world.clock.advanceBy(600_000);
				expect(recordDueRemindersFiredSync(world.db, world.now())).toEqual([firedBefore]);
			}
			const old = set("a_old_reminder");
			if (kind === "stop") addTurn(writer, CAPTAIN_HANDLE, "stop_anchor");
			const before = (world.db.sqlite.prepare("SELECT COALESCE(MAX(event_seq),0) AS seq FROM events").get() as { seq: number }).seq;
			const clientId = world.ids.next(kind);
			expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: kind }, killBody(clientId))).body.status).toBe("applied");
			if (kind === "kill") await waitUntil(() => listSessionStopActionsSync(world.db)[0]?.phase === "completed", "reminder-only Kill completes");
			const action = listSessionStopActionsSync(world.db)[0]!;
			const storedScope = () => JSON.parse((world.db.sqlite.prepare("SELECT scope_json FROM session_stop_actions WHERE stop_action_id=?")
				.get(action.stop_action_id) as { scope_json: string }).scope_json) as { source_event_seq_watermark?: number };
			expect.soft(storedScope().source_event_seq_watermark, "the acceptance transaction freezes its pre-action event boundary").toBe(before);
			if (kind === "kill") {
				expect(action.scope).toMatchObject({ turn_ids: [], flow_run_ids: [], process_refs: [], folded_notice_commands: [], held_queues: [], reminder_ids: [old] });
				expect((world.db.sqlite.prepare("SELECT MAX(event_seq) AS seq FROM events").get() as { seq: number }).seq).toBe(before);
			}
			const newer = set("z_new_reminder");
			const times = world.db.sqlite.prepare("SELECT created_at FROM reminders WHERE reminder_id IN (?,?) ORDER BY reminder_id").all(old, newer) as Array<{ created_at: string }>;
			expect(times.map((row) => row.created_at)).toEqual([action.requested_at, action.requested_at]);
			const seq = (id: string) => (world.db.sqlite.prepare("SELECT event_seq FROM events WHERE operation_id=? AND event_type='operation.starting'").get(id) as { event_seq: number }).event_seq;
			expect(seq(old)).toBeLessThanOrEqual(before);
			expect(seq(newer)).toBeGreaterThan(before);
			expect(submitSessionStop(world.db, { kind, client_command_id: clientId, requested_by: { kind: "user" }, now: world.now() }).kind).toBe("already_applied");
			expect.soft(storedScope().source_event_seq_watermark, "an idempotent request keeps the original watermark").toBe(before);
			world.clock.advanceBy(600_000);
			expect(recordDueRemindersFiredSync(world.db, world.now())).toEqual(kind === "stop" ? [old, newer] : [newer]);

			// Read-only projection of the old persisted shape: no migration or UPDATE of immutable action history.
			const legacy = { sqlite: new Proxy(world.db.sqlite, { get(target, key) {
				if (key !== "prepare") return Reflect.get(target, key, target);
				return (sql: string) => target.prepare(sql.replaceAll("pending_action.scope_json", "json_remove(pending_action.scope_json,'$.source_event_seq_watermark')"));
			} }) };
			expect(readUndeliveredRuntimeNoticesForQueueSync(legacy, receiver)).toEqual([]);
			expect.soft(readUndeliveredRuntimeNoticesForQueueSync(world.db, receiver).map((row) => row.notice_id)).toEqual([captainScheduledReminderNoticeId(newer)]);
			if (receiver === "teammate") expect.soft(readTeammateBusyReasonsSync(world.db, ["reader"], { heldProcessRefs: new Set() }).get("reader")?.map(
				(reason) => ({ kind: reason.kind, object_id: reason.object_id }),
			)).toEqual([{ kind: "notice_owed", object_id: captainScheduledReminderNoticeId(newer) }]);
			await scanResume(world);
			const receipts = world.db.sqlite.prepare("SELECT notice_id,item_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all() as Array<{ notice_id: string; item_id: string }>;
			expect.soft(receipts.map((row) => row.notice_id)).toEqual([captainScheduledReminderNoticeId(newer)]);
			const item = receipts[0]?.item_id ?? "missing_reminder_delivery";
			expect.soft(world.model.requests.filter((call) => call.request.input.some((input) => input.provenance?.ref === item)).map((call) => call.actorId)).toEqual([owner.actorId]);
			expect.soft((await readSessionPage(world.context)).notices_awaiting_next_message).toEqual({ total: 1, conversations: { [owner.conversationId]: 1 } });
			expect(summaryDeliveries(world, owner.conversationId)).toEqual([]);
			if (kind === "kill") {
				expect(world.db.sqlite.prepare("SELECT outcome,cancelled_by_stop_action_id FROM reminders WHERE reminder_id=?").get(old)).toEqual({ outcome: "cancelled", cancelled_by_stop_action_id: action.stop_action_id });
				expect(world.db.sqlite.prepare("SELECT outcome FROM reminders WHERE reminder_id=?").get(firedBefore!)).toEqual({ outcome: "fired" });
				if (receiver === "captain") await world.sendCaptain("Continue after the Kill.");
				else await world.sendTeammate("reader", "Continue after the Kill.");
				await scanResume(world);
				expect(summaryDeliveries(world, owner.conversationId).map((row) => row.counts)).toEqual([1]);
				expect(world.db.sqlite.prepare("SELECT notice_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all())
					.toEqual([{ notice_id: captainScheduledReminderNoticeId(newer) }, { notice_id: captainScheduledReminderNoticeId(firedBefore!) }]);
				expect(world.db.sqlite.prepare("SELECT outcome FROM reminders WHERE reminder_id=?").get(old)).toEqual({ outcome: "cancelled" });
			}
		});
	}, testTime(60_000));
}

for (const receiver of ["captain", "teammate"] as const) {
	it(`${receiver}: a source between two Stops is released by the first boundary but held by the second`, async () => {
		await withAsyncKeepWorld({ tag: `reminder-two-stops-${receiver}`, teammates: [teammateDefinition("reader", "Read notices.")],
			script: () => ({ text: "Acknowledged." }),
		}, async (world) => {
			const writer = { db: world.db, tick: world.now };
			const owner = receiver === "captain" ? CAPTAIN_HANDLE : { teammateId: "reader", ...world.teammates.get("reader")! };
			addTurn(writer, owner, "first_stop_anchor");
			expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody(world.ids.next("stop")))).body.status).toBe("applied");
			const reminder = setReminder(world, owner, "between_stops");
			world.clock.advanceBy(600_000);
			expect(recordDueRemindersFiredSync(world.db, world.now())).toEqual([reminder]);
			const noticeId = captainScheduledReminderNoticeId(reminder);
			expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, receiver).map((row) => row.notice_id)).toEqual([noticeId]);
			addTurn(writer, owner, "second_stop_anchor");
			expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody(world.ids.next("stop")))).body.status).toBe("applied");
			expect(listSessionStopActionsSync(world.db)).toHaveLength(2);
			expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, receiver)).toEqual([]);
			await scanResume(world);
			expect(world.model.requests).toEqual([]);
			expect(summaryDeliveries(world, owner.conversationId)).toEqual([]);
			expect((await readSessionPage(world.context)).notices_awaiting_next_message).toEqual({ total: 1, conversations: { [owner.conversationId]: 1 } });
			if (receiver === "captain") await world.sendCaptain("Continue after both Stops.");
			else await world.sendTeammate("reader", "Continue after both Stops.");
			await scanResume(world);
			expect(world.db.sqlite.prepare("SELECT notice_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all()).toEqual([{ notice_id: noticeId }]);
			expect(summaryDeliveries(world, owner.conversationId).map((row) => row.counts)).toEqual([1, 1]);
		});
	}, testTime(60_000));
}
