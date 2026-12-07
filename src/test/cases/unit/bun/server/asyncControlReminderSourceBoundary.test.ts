import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postGraphVersionRunRoute, postSessionStopRoute, readSessionPage } from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { captainScheduledReminderNoticeId } from "../../../../../core";
import { listSessionStopActionsSync, type SessionStopActionDto } from "../../../../../storage";
import { isConversationDeferredSync } from "../../../../../storage/sessions/sessionStopDeferral";
import { createGraphFixtureBuilder } from "../../../../support";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { scanResume, settleResume, summaryDeliveries, turnSummaries } from "../../../../support/fixtures/server/stopResumeSummary.support";

// REFACTOR-ASYNC-20261113 / WP22 behavior 3, red cases pending QUESTION-4 and DONE-3-2 merge.
// These cases use strictly different times and complete product paths; they do not assume a new action watermark,
// the same-millisecond decision, or controlled preparation of a post-Stop Teammate source.
// Only model replies and the shared clock are controlled. No source, delivery, event or outcome is inserted here.
const OLD_NOTE = "REMINDER_BEFORE_SESSION_ACTION";
const NEW_NOTE = "REMINDER_AFTER_SESSION_ACTION";
const CONVERSATION = "conversation_captain";

type Reminder = {
	reminder_id: string;
	created_turn_id: string;
	created_at: string;
	due_at: string;
	outcome: "fired" | "cancelled" | null;
	cancelled_by_stop_action_id: string | null;
};

function reminder(world: AsyncKeepWorld, note: string): Reminder {
	const row = world.db.sqlite.prepare(`SELECT reminder_id,created_turn_id,created_at,due_at,outcome,cancelled_by_stop_action_id
		FROM reminders WHERE conversation_id=? AND note=?`).get(CONVERSATION, note) as Reminder | undefined;
	expect(row, `the real reminder_set handler accepted ${note}`).toBeDefined();
	return row!;
}

const delivery = (world: AsyncKeepWorld, id: string) => world.db.sqlite.prepare(
	"SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=? ORDER BY delivery_id",
).all(captainScheduledReminderNoticeId(id)) as Array<{ item_id: string }>;

function summaryStillPending(world: AsyncKeepWorld, action: SessionStopActionDto) {
	expect(summaryDeliveries(world, CONVERSATION)).toEqual([]);
	expect(isConversationDeferredSync(world.db, CONVERSATION)).toBe(true);
	expect(listSessionStopActionsSync(world.db).find((entry) => entry.stop_action_id === action.stop_action_id)?.scope).toEqual(action.scope);
}

/** Stop a real request after its first tool result, then let a newer page Run create an automatic notice Turn. */
async function prepareNewReminder(world: AsyncKeepWorld, kind: "stop" | "kill") {
	const hold = world.model.holdRequest((call) => call.index === 1 && call.turnRequest === 2);
	const message = world.sendCaptain("Set the first reminder and continue working.");
	let action!: SessionStopActionDto;
	let old!: Reminder;
	try {
		await hold.entered;
		old = reminder(world, OLD_NOTE);
		expect(old.outcome).toBeNull();
		const response = await postSessionStopRoute(world.context,
			{ sessionId: world.context.sessionId, action: kind }, killBody(world.ids.next(kind)));
		expect(response.body.status).toBe("applied");
		if (kind === "kill") await waitUntil(
			() => listSessionStopActionsSync(world.db)[0]?.phase === "completed", "the actual Kill cleanup completed",
		);
		action = listSessionStopActionsSync(world.db)[0]!;
		expect(action.scope.turn_ids).toEqual([old.created_turn_id]);
		expect(old.created_at < action.requested_at).toBe(true);
		expect(reminder(world, OLD_NOTE)).toMatchObject({
			outcome: kind === "kill" ? "cancelled" : null,
			cancelled_by_stop_action_id: kind === "kill" ? action.stop_action_id : null,
		});
	} finally {
		hold.release();
		await message;
	}
	await settleResume(world);
	summaryStillPending(world, action);
	expect(world.model.requests).toHaveLength(2);
	expect((await readSessionPage(world.context)).notices_awaiting_next_message).toBeUndefined();

	// No new message or Resume: either would deliver the full summary and hide the reminder-source bug.
	const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end")
		.edge("next", "start", "end").build(), `reminder_source_${kind}`);
	const run = await postGraphVersionRunRoute(world.context,
		{ sessionId: world.context.sessionId, graphVersionId: saved.graphVersionId }, {
			client_command_id: world.ids.next("later_flow"),
			payload: { graph_id: saved.graphId, conversation_id: CONVERSATION,
				requested_by: { actor_id: "actor_captain", conversation_id: CONVERSATION } },
		});
	expect(run.body.status).toBe("accepted");
	if (run.body.status !== "accepted" || run.body.target_ref?.kind !== "flow_run") throw new Error(JSON.stringify(run.body));
	const flowRunId = run.body.target_ref.flow_run_id;
	await drainAppServerRuntime(world.context, flowRunId);
	await waitUntil(() => Boolean(world.db.sqlite.prepare("SELECT reminder_id FROM reminders WHERE note=?").get(NEW_NOTE)),
		"the newer Flow's actual notice request schedules a second reminder");
	const newer = reminder(world, NEW_NOTE);
	const flowRun = world.db.sqlite.prepare("SELECT created_at FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { created_at: string };
	expect(flowRun.created_at > action.requested_at).toBe(true);
	expect(newer.created_at > action.requested_at).toBe(true);
	expect(newer.created_turn_id).not.toBe(old.created_turn_id);
	const receipt = world.db.sqlite.prepare("SELECT item_id FROM captain_flow_terminal_deliveries WHERE flow_run_id=?")
		.get(flowRunId) as { item_id: string };
	const first = world.model.requests.find((call) => call.turnId === newer.created_turn_id && call.turnRequest === 1)!;
	expect(first.request.input.some((input) => input.provenance?.ref === receipt.item_id)).toBe(true);
	expect(turnSummaries(world, first).map((summary) => summary.body.reminder ?? false)).toEqual([true]);
	summaryStillPending(world, action);
	return { old, newer, action };
}

function advanceToBothDue(world: AsyncKeepWorld, old: Reminder, newer: Reminder) {
	const due = Math.max(Date.parse(old.due_at), Date.parse(newer.due_at));
	world.clock.advanceBy(Math.max(0, due - Date.parse(world.clock.nowIso())) + 1);
}

describe("behavior 3: only reminders established before a Session action are held", () => {
	for (const kind of ["stop", "kill"] as const) it(`${kind}: a later Flow notice sets a new reminder that reaches an actual queued request without opening the old summary`, async () => {
		let newerTurn: string | undefined;
		await withAsyncKeepWorld({ tag: `reminder-source-${kind}`, script: (call) => {
			if (call.index === 0) return { tools: [{ tool_call_id: "old_reminder", tool_id: "tool:captain.reminder_set",
				arguments_json: { delay_seconds: 600, note: OLD_NOTE } }] };
			if (call.index > 1 && call.turnRequest === 1 && newerTurn === undefined) {
				newerTurn = call.turnId;
				return { tools: [{ tool_call_id: "new_reminder", tool_id: "tool:captain.reminder_set",
					arguments_json: { delay_seconds: 600, note: NEW_NOTE } }] };
			}
			return { text: "Acknowledged." };
		} }, async (world) => {
			const { old, newer, action } = await prepareNewReminder(world, kind);
			await settleResume(world);
			expect(newer.created_turn_id).toBe(newerTurn);
			if (kind === "stop") expect(action.scope.retained.reminders).toBe(1);
			expect((await readSessionPage(world.context)).notices_awaiting_next_message).toBeUndefined();
			const before = world.model.requests.length;
			advanceToBothDue(world, old, newer);
			expect(checkCaptainReminders(world.context)).toEqual(kind === "stop" ? [old.reminder_id, newer.reminder_id] : [newer.reminder_id]);
			await scanResume(world);
			expect(reminder(world, NEW_NOTE).outcome).toBe("fired");
			expect(reminder(world, OLD_NOTE)).toMatchObject({ outcome: kind === "kill" ? "cancelled" : "fired",
				cancelled_by_stop_action_id: kind === "kill" ? action.stop_action_id : null });
			expect(delivery(world, old.reminder_id)).toEqual([]);

			const receipts = delivery(world, newer.reminder_id);
			expect.soft(receipts, "only the newly established reminder has a real delivery").toHaveLength(1);
			const itemId = receipts[0]?.item_id ?? "missing_new_reminder_delivery";
			const calls = world.model.requests.slice(before).filter((call) => call.request.input.some(
				(input) => input.provenance?.ref === itemId && input.text.includes(NEW_NOTE),
			));
			expect.soft(calls.map((call) => call.turnRequest), "the new reminder really reached the adapter").toEqual([1]);
			expect.soft(world.db.sqlite.prepare("SELECT input_item_id,applied_turn_id FROM commands WHERE input_item_id=?").get(itemId),
				"the notice ran through actual queue application").toMatchObject({ input_item_id: itemId, applied_turn_id: expect.any(String) });
			expect.soft((await readSessionPage(world.context)).notices_awaiting_next_message,
				"the page counts only the old fired reminder; a cancelled reminder never counts").toEqual(
				kind === "stop" ? { total: 1, conversations: { [CONVERSATION]: 1 } } : undefined,
			);
			summaryStillPending(world, action);
			const after = world.model.requests.length;
			expect(checkCaptainReminders(world.context)).toEqual([]);
			await scanResume(world);
			expect(world.model.requests).toHaveLength(after);
			expect(delivery(world, old.reminder_id)).toEqual([]);
			if (kind === "kill") {
				await world.reopenRecovered();
				await scanResume(world);
				expect(reminder(world, OLD_NOTE)).toMatchObject({ outcome: "cancelled", cancelled_by_stop_action_id: action.stop_action_id });
				expect(delivery(world, old.reminder_id)).toEqual([]);
				summaryStillPending(world, action);
			}
		});
	}, testTime(60_000));

	it("a post-Stop reminder also enters its own running notice Turn's next actual request while the old reminder remains held", async () => {
		let newerTurn: string | undefined;
		await withAsyncKeepWorld({ tag: "reminder-source-in-turn", script: (call) => {
			if (call.index === 0) return { tools: [{ tool_call_id: "old_reminder", tool_id: "tool:captain.reminder_set",
				arguments_json: { delay_seconds: 600, note: OLD_NOTE } }] };
			if (call.index > 1 && call.turnRequest === 1 && newerTurn === undefined) {
				newerTurn = call.turnId;
				return { tools: [{ tool_call_id: "new_reminder", tool_id: "tool:captain.reminder_set",
					arguments_json: { delay_seconds: 600, note: NEW_NOTE } }] };
			}
			if (call.turnId === newerTurn && call.turnRequest === 2) return { tools: [{ tool_call_id: "checkpoint", tool_id: "tool:file.read",
				arguments_json: { path: "checkpoint.txt" } }] };
			return { text: "Acknowledged." };
		} }, async (world) => {
			writeFileSync(join(world.db.session.project_root, "checkpoint.txt"), "real request checkpoint");
			const hold = world.model.holdRequest((call) => call.index > 1 && call.turnRequest === 2);
			try {
				const { old, newer, action } = await prepareNewReminder(world, "stop");
				const inFlight = await hold.entered;
				expect(inFlight.turnId).toBe(newer.created_turn_id);
				advanceToBothDue(world, old, newer);
				expect(checkCaptainReminders(world.context)).toEqual([old.reminder_id, newer.reminder_id]);
				hold.release();
				await settleResume(world);
				const next = world.model.requests.filter((call) => call.turnId === newer.created_turn_id && call.turnRequest === 3);
				expect(next).toHaveLength(1);
				const receipts = delivery(world, newer.reminder_id);
				expect.soft(receipts, "the reminder is attached in the existing Turn, not held by the old Stop").toHaveLength(1);
				const itemId = receipts[0]?.item_id ?? "missing_in_turn_reminder_delivery";
				expect.soft(next[0]!.request.input.filter((input) => input.provenance?.ref === itemId).map((input) => input.text))
					.toEqual([expect.stringContaining(NEW_NOTE)]);
				expect(delivery(world, old.reminder_id)).toEqual([]);
				expect.soft((await readSessionPage(world.context)).notices_awaiting_next_message).toEqual({ total: 1, conversations: { [CONVERSATION]: 1 } });
				summaryStillPending(world, action);
			} finally { hold.release(); }
		});
	}, testTime(60_000));
});
