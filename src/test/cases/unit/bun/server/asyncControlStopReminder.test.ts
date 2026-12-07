import { expect, it } from "vitest";

import { postSessionStopRoute } from "../../../../../server";
import { deliverTeammateRuntimeNoticesAndKick } from "../../../../../server/captain/captainRuntimeNotices";
import { listSessionStopActionsSync } from "../../../../../storage";
import type { StopSummaryBody } from "../../../../../storage/sessions/sessionStopFactOwner";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { type AsyncKeepWorld, type KeepRequest, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { endedShellNotice } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { testTime } from "../../../../support/common/testTime";

const TEAMMATE = "reminder-recipient";
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 15_000 });

/** Select only the reminder this actual request's Turn produced, never an older history Item. */
function actualReminder(world: AsyncKeepWorld, call: KeepRequest) {
	const matches = call.request.input.flatMap((input) => {
		const stored = world.db.sqlite.prepare("SELECT item_kind, producer_turn_id, json_body FROM conversation_items WHERE item_id=?")
			.get(input.provenance?.ref ?? "") as { item_kind: string; producer_turn_id: string | null; json_body: string | null } | null;
		if (stored?.item_kind !== "system" || stored.producer_turn_id !== call.turnId || !stored.json_body) return [];
		const body = JSON.parse(stored.json_body) as StopSummaryBody;
		return body.kind === "session_stop_summary" && body.reminder === true ? [{ input, body }] : [];
	});
	expect(matches, "K19 actual Teammate ModelRequest contains exactly its own Turn's Stop reminder").toHaveLength(1);
	const reminder = matches[0]!;
	expect(reminder.input.text, "the actual model reminder equals its stored body").toBe(reminder.body.text);
	return reminder;
}

it("async control K19: the Teammate runtime puts recipient-scoped Stop counts in the actual model reminder for a newer notice", async () => {
	await withAsyncKeepWorld({
		tag: "k19-teammate-product-reminder", teammates: [teammateDefinition(TEAMMATE, "Read the runtime notice.")],
		script: () => ({ text: "Acknowledged." }),
	}, async (world) => {
		const teammate = world.teammates.get(TEAMMATE)!;
		const captainHold = world.model.holdRequest((call) => call.actorId === "actor_captain");
		const teammateHold = world.model.holdRequest((call) => call.actorId === teammate.actorId);
		const captainMessage = world.sendCaptain("Work until stopped.");
		await world.sendTeammate(TEAMMATE, "Work until stopped.");
		const [captainCall, teammateCall] = await Promise.all([captainHold.entered, teammateHold.entered]);
		// The action ends two conversations and one admitted Flow: the Teammate owns
		// one ended Turn, while the global counts include Captain's Turn and the Flow.
		const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end").edge("start_end", "start", "end").build(), "reminder-flow");
		const flowRun = await world.context.flowRunService!.startGraphVersionRun({ ...saved, clientCommandId: "reminder-flow", requestedBy: { actorId: "user" } });
		expect(flowRun.status).toBe("accepted");
		expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("teammate-reminder-stop"))).body.status).toBe("applied");
		captainHold.release(); teammateHold.release();
		await captainMessage; await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
		const action = listSessionStopActionsSync(world.db)[0]!;
		expect([...action.scope.turn_ids].sort()).toEqual([captainCall.turnId!, teammateCall.turnId!].sort());
		expect(action.scope.counts.turns).toBe(2);
		expect(action.scope.flow_run_ids).toEqual([flowRun.flowRunId]);
		const deliveryRows = () => world.db.sqlite.prepare("SELECT item_id FROM session_stop_summary_deliveries WHERE conversation_id=?").all(teammate.conversationId);
		expect(deliveryRows()).toEqual([]);

		// Controlled source preparation only, through existing storage writers. Share
		// the runtime's clock so every source fact is genuinely later than the Stop.
		// No direct attachStopSummaryInTx, carrier insertion, or forged delivery row.
		const source = endedShellNotice({ db: world.db, tick: world.now }, { teammateId: TEAMMATE, ...teammate }, "k19_newer_product_notice");
		const created = world.db.sqlite.prepare("SELECT created_at FROM operations WHERE operation_id=?").get(source.processRef) as { created_at: string };
		expect(created.created_at > action.requested_at, "the notice source is later than the Stop, so it is eligible without a real-input summary delivery").toBe(true);
		expect(deliveryRows()).toEqual([]);
		deliverTeammateRuntimeNoticesAndKick(world.context);
		const delivered = world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(source.noticeId) as { item_id: string } | null;
		expect(delivered, "the product accepted the eligible newer notice").not.toBeNull();
		const noticeRequest = () => world.model.requests.find((call) => {
			if (call.actorId !== teammate.actorId || call.turnRequest !== 1) return false;
			const turn = world.db.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(call.turnId!) as { input_item_id: string };
			return turn.input_item_id === delivered!.item_id;
		});
		await until(() => Boolean(noticeRequest()), "the actual Teammate model request for the newer notice");
		await world.waitForAgentsIdle();
		const call = noticeRequest()!;
		expect(call.request.provenance).toMatchObject({ actor_id: teammate.actorId, conversation_id: teammate.conversationId });
		expect(call.request.input.some((item) => item.provenance?.ref === delivered!.item_id), "the model sees the actual notice input").toBe(true);
		const reminder = actualReminder(world, call);
		expect(reminder.body.stop_action_ids).toEqual([action.stop_action_id]);
		expect.soft(reminder.input.text, "K19 actual Teammate ModelRequest reminder counts and scope belong to this conversation, not the global action")
			.toContain("For your conversation: turns ended: 1;");
		expect.soft(reminder.input.text.toLowerCase(), "K19 actual Teammate ModelRequest reminder has no Flow count").not.toContain("flows cancelled");
		expect.soft(reminder.input.text).toContain("background commands still running: 0;");
		expect.soft(reminder.input.text).toContain("reminders still running: 0.");
		expect(deliveryRows(), "a notice reminder does not consume the pending full summary").toEqual([]);
		expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(call.turnId!)).toEqual({ status: "completed" });
		world.assertSound();
	});
}, testTime(60_000));
