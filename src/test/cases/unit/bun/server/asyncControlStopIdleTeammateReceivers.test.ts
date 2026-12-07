import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postSessionStopRoute, readSessionPage } from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { deliverTeammateRuntimeNoticesAndKick } from "../../../../../server/captain/captainRuntimeNotices";
import { captainScheduledReminderNoticeId, captainShellExitNoticeId } from "../../../../../core";
import type { ModelToolCall } from "../../../../../model";
import { listSessionStopActionsSync, type SessionDbHandle } from "../../../../../storage";
import type { StopSummaryBody } from "../../../../../storage/sessions/sessionStopFactOwner";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const RECIPIENT = "idle-stop-recipient";
const UNRELATED = "idle-stop-unrelated";
const NEXT = "NEXT REAL TEAMMATE MESSAGE";
const SHELL_OUTPUT = "IDLE_TEAMMATE_SHELL_FINISHED";
const REMINDER_NOTE = "IDLE_TEAMMATE_REMINDER_DUE";
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 15_000 });
type Source = "shell" | "reminder";

function inputText(db: SessionDbHandle, call: KeepRequest): string {
	return (db.sqlite.prepare(`SELECT COALESCE(item.text_body, json_extract(item.json_body, '$.text')) AS text_body FROM turns turn_row
		JOIN conversation_items item ON item.item_id=turn_row.input_item_id WHERE turn_row.turn_id=?`)
		.get(call.turnId ?? "") as { text_body: string | null } | undefined)?.text_body ?? "";
}

/** Only Items produced by this request's Turn count; a summary in replayed history is insufficient. */
function summaries(world: AsyncKeepWorld, call: KeepRequest) {
	return call.request.input.flatMap((input, index) => {
		const row = world.db.sqlite.prepare("SELECT item_kind, producer_turn_id, json_body FROM conversation_items WHERE item_id=?")
			.get(input.provenance?.ref ?? "") as { item_kind: string; producer_turn_id: string | null; json_body: string | null } | undefined;
		if (row?.item_kind !== "system" || row.producer_turn_id !== call.turnId || !row.json_body) return [];
		const body = JSON.parse(row.json_body) as StopSummaryBody;
		return body.kind === "session_stop_summary" && !body.reminder ? [{ input, index, body }] : [];
	});
}

/** All source/Turn facts come from real model tool calls and routes. Only the adapter and clock are controlled. */
async function withStoppedIdleTeammate(source: Source | undefined, run: (scene: {
	world: AsyncKeepWorld; action: ReturnType<typeof listSessionStopActionsSync>[number]; captainTurnId: string;
	processRef?: string; reminderId?: string; noticeId?: string;
}) => Promise<void>) {
	const db = await openTempSessionDb();
	let world!: AsyncKeepWorld;
	world = await AsyncKeepWorld.open({
		tag: `behavior-1-idle-${source ?? "unrelated"}`,
		teammates: [teammateDefinition(RECIPIENT, "Handle your own work."), teammateDefinition(UNRELATED, "Handle your own messages.")],
		script: (call) => {
			if (call.turnRequest !== 1) return { text: "Work started; this reply is finished." };
			const input = inputText(db, call);
			if (call.actorId === "actor_captain" && input === "CAPTAIN SOURCES") return { tools: [0, 1].map((n): ModelToolCall => ({
				tool_call_id: `captain_reminder_${n}`, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 3600, note: `CAPTAIN_ONLY_REMINDER_${n}` },
			})) };
			if (call.actorId === world.teammates.get(RECIPIENT)!.actorId && input === "TEAMMATE SOURCE") {
				const tool: ModelToolCall = source === "shell"
					? { tool_call_id: "idle_teammate_shell", tool_id: "tool:shell.exec", arguments_json: {
						command: `while [ ! -f release-teammate-shell ]; do sleep 0.05; done; echo ${SHELL_OUTPUT}`, mode: "background",
					} }
					: { tool_call_id: "idle_teammate_reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 120, note: REMINDER_NOTE } };
				return { tools: [tool] };
			}
			return { text: "Acknowledged." };
		},
	}, db);
	try {
		await world.sendCaptain("CAPTAIN SOURCES");
		await world.waitForCaptainIdle();
		if (source) await world.sendTeammate(RECIPIENT, "TEAMMATE SOURCE");
		await world.waitForAgentsIdle();
		const teammate = world.teammates.get(RECIPIENT)!;
		const before = await world.turns(teammate.conversationId);
		expect(before.map((turn) => turn.status), "the source creator completed before Stop").toEqual(source ? ["completed"] : []);
		const shell = db.sqlite.prepare("SELECT process_ref, origin_tool_invocation_id FROM shell_processes").get() as { process_ref: string; origin_tool_invocation_id: string } | undefined;
		const reminder = db.sqlite.prepare("SELECT reminder_id, outcome FROM reminders WHERE conversation_id=?").get(teammate.conversationId) as { reminder_id: string; outcome: string | null } | undefined;
		if (source === "shell") expect(db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(shell!.process_ref)).toEqual({ operation_status: "running" });
		if (source === "reminder") expect(reminder?.outcome, "the Teammate reminder is not due at Stop").toBeNull();
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders WHERE conversation_id='conversation_captain' AND outcome IS NULL").get()).toEqual({ n: 2 });

		// Captain's independent live work makes Stop nonempty. The Teammate under test stays idle.
		const hold = world.model.holdRequest((call) => call.actorId === "actor_captain" && inputText(db, call) === "CAPTAIN BUSY");
		const captainWork = world.sendCaptain("CAPTAIN BUSY");
		let captainTurnId: string;
		try {
			await until(() => world.model.requests.some((call) => call.actorId === "actor_captain" && inputText(db, call) === "CAPTAIN BUSY"), "Captain's independent live request");
			captainTurnId = (await hold.entered).turnId!;
			expect((await world.turns(teammate.conversationId)).map((turn) => turn.turn_id)).toEqual(before.map((turn) => turn.turn_id));
			const response = await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody(`idle_${source ?? "unrelated"}_stop`));
			expect(response.body.status).toBe("applied");
		} finally {
			hold.release();
			await captainWork;
		}
		await world.waitForCaptainIdle();
		await world.waitForAgentsIdle();
		const action = listSessionStopActionsSync(db)[0]!;
		expect(action.scope.turn_ids).toEqual([captainTurnId!]);
		const noticeId = source === "shell" ? captainShellExitNoticeId(shell!.origin_tool_invocation_id)
			: source === "reminder" ? captainScheduledReminderNoticeId(reminder!.reminder_id) : undefined;
		await run({ world, action, captainTurnId: captainTurnId!, processRef: shell?.process_ref, reminderId: reminder?.reminder_id, noticeId });
	} finally {
		await world.finish();
		process.stdout.write(`behavior-1 owned workspace: ${JSON.stringify({ project_root: db.session.project_root, db_path: db.session.db_path })}\n`);
	}
}

describe("behavior change 1: Stop includes idle Teammates with retained work", () => {
	it.each(["shell", "reminder"] as const)("idle Teammate with only a background %s waits, then reads its own summary before the notice", async (source) => {
		await withStoppedIdleTeammate(source, async ({ world, action, captainTurnId: captainTurnId, processRef, reminderId: reminderId, noticeId }) => {
			const teammate = world.teammates.get(RECIPIENT)!;
			const initialTurns = (await world.turns(teammate.conversationId)).map((turn) => turn.turn_id);
			expect.soft(action.scope.receivers, "Stop includes the idle source owner's conversation").toContain(teammate.conversationId);
			expect.soft(action.scope.retained_by_conversation?.[teammate.conversationId], "retained counts belong to this receiver, not Captain").toEqual({ background_shells: source === "shell" ? 1 : 0, reminders: source === "reminder" ? 1 : 0 });
			if (source === "shell") {
				writeFileSync(join(world.db.session.project_root, "release-teammate-shell"), "release\n");
				await until(() => (world.db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(processRef!) as { operation_status: string }).operation_status === "finished", "the real background command exits");
			} else {
				world.clock.advanceBy(121_000);
				expect(checkCaptainReminders(world.context), "the existing reminder reaches its deadline after Stop").toEqual([reminderId]);
			}
			// Give the product the real dispatch opportunity before asserting absence, including the shell exit observer's signal.
			deliverTeammateRuntimeNoticesAndKick(world.context);
			await world.context.agentRuntime!.drainReadyTurns();
			await world.waitForAgentsIdle();
			expect.soft((await world.turns(teammate.conversationId)).map((turn) => turn.turn_id), "source completion after Stop must not create a notice Turn").toEqual(initialTurns);
			const page = await readSessionPage(world.context);
			expect.soft(page.notices_awaiting_next_message?.conversations[teammate.conversationId] ?? 0, "the page shows a notice waiting for this Teammate's next input").toBe(1);
			expect.soft(world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").all(noticeId!), "the held notice has not been delivered before real input").toEqual([]);

			await world.sendTeammate(RECIPIENT, NEXT);
			await world.waitForAgentsIdle();
			const next = world.model.requests.find((call) => call.actorId === teammate.actorId && call.turnRequest === 1 && inputText(world.db, call) === NEXT)!;
			expect(next, "the real next message reaches the actual adapter").toBeDefined();
			const found = summaries(world, next);
			expect.soft(found, "that input's first actual request has its own full summary").toHaveLength(1);
			const summary = found[0];
			const text = summary?.input.text ?? "";
			expect.soft(summary?.body.stop_action_ids).toEqual([action.stop_action_id]);
			expect.soft(text).toBe(summary?.body.text ?? "missing summary");
			expect.soft(text).toContain("This report covers your conversation only.");
			expect.soft(text).toContain("No Turn of yours was running.");
			expect.soft(text).toContain(`Still running, because a Stop leaves them alone: ${source === "shell" ? 1 : 0} background command(s), ${source === "reminder" ? 1 : 0} reminder(s).`);
			expect.soft(text).not.toContain(captainTurnId);
			expect.soft(text).not.toContain("CAPTAIN_ONLY_REMINDER_");
			expect.soft(text).not.toContain("Flows cancelled:");
			await until(() => Boolean(world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(noticeId!)), "the owed notice is delivered after the real input");
			const delivery = world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(noticeId!) as { item_id: string };
			await until(() => world.model.requests.some((call) => call.actorId === teammate.actorId && call.request.input.some((item) => item.provenance?.ref === delivery.item_id)), "the actual adapter reads the owed notice");
			const noticeCall = world.model.requests.find((call) => call.actorId === teammate.actorId && call.request.input.some((item) => item.provenance?.ref === delivery.item_id))!;
			expect.soft(noticeCall.index, "the notice must first reach the adapter with or after the next real input, never earlier").toBeGreaterThanOrEqual(next.index);
			if (noticeCall.index === next.index) expect.soft(summary?.index ?? Number.POSITIVE_INFINITY, "the summary precedes the owed notice in that actual request").toBeLessThan(next.request.input.findIndex((item) => item.provenance?.ref === delivery.item_id));
			expect(noticeCall.request.input.find((item) => item.provenance?.ref === delivery.item_id)?.text).toContain(source === "shell" ? SHELL_OUTPUT : REMINDER_NOTE);
			world.assertSound();
		});
	}, testTime(60_000));

	it("an unrelated idle Teammate is not a Stop receiver and its next actual request has no summary", async () => {
		await withStoppedIdleTeammate(undefined, async ({ world, action }) => {
			const unrelated = world.teammates.get(UNRELATED)!;
			expect(await world.turns(unrelated.conversationId)).toEqual([]);
			expect(action.scope.receivers).toEqual(["conversation_captain"]);
			expect(action.receivers.map((receiver) => receiver.conversation_id)).not.toContain(unrelated.conversationId);
			expect(action.scope.retained_by_conversation?.[unrelated.conversationId]).toBeUndefined();
			expect((await readSessionPage(world.context)).notices_awaiting_next_message?.conversations[unrelated.conversationId]).toBeUndefined();
			await world.sendTeammate(UNRELATED, NEXT);
			await world.waitForAgentsIdle();
			const call = world.model.requests.find((call) => call.actorId === unrelated.actorId && inputText(world.db, call) === NEXT)!;
			expect(call).toBeDefined();
			expect(summaries(world, call)).toEqual([]);
			world.assertSound();
		});
	}, testTime(60_000));
});
