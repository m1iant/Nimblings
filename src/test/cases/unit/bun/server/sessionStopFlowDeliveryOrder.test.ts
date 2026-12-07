import { expect, it } from "vitest";
import { postSessionStopRoute } from "../../../../../server";
import { createGraphFixtureBuilder } from "../../../../support";
import { testTime } from "../../../../support/common/testTime";
import { resumeStopped, settleResume, turnSummaries, withStopResumeScene } from "../../../../support/fixtures/server/stopResumeSummary.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// The real-message control uses the same product Flow/Stop path and the same request-order assertion as Resume below.
it("a real new message receives the held Flow end after its full Stop report in the same request", async () => {
	await withAsyncKeepWorld({ tag: "stop_flow_real_message", script: () => ({ text: "Acknowledged." }) }, async (world) => {
		const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end").edge("next", "start", "end").build(), "stop_flow_message");
		const flowRun = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "stop_flow_message_run", requestedBy: { actorId: "user" } });
		expect(flowRun.status).toBe("accepted");
		expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("stop_flow_message_stop"))).body.status).toBe("applied");
		expect(world.db.sqlite.prepare("SELECT item_id FROM captain_flow_terminal_deliveries WHERE flow_run_id=?").all(flowRun.flowRunId!)).toEqual([]);
		await world.sendCaptain("REAL MESSAGE OPENING"); await settleResume(world);
		const call = world.model.requests[0]!;
		const summaries = turnSummaries(world, call);
		expect(summaries.map((summary) => summary.body.reminder ?? false)).toEqual([false]);
		const delivery = world.db.sqlite.prepare("SELECT item_id,channel FROM captain_flow_terminal_deliveries WHERE flow_run_id=?").get(flowRun.flowRunId!) as { item_id: string; channel: string };
		expect(delivery.channel).toBe("in_turn");
		expect(call.request.input.findIndex((input) => input.provenance?.ref === delivery.item_id)).toBeGreaterThan(summaries[0]!.index);
		expect(world.model.requests).toHaveLength(1);
	});
}, testTime(60_000));

// REFACTOR-ASYNC-20261113 / WP22: explicit Resume follows the same delivery order as a real new message.
it("Resume receives the held Flow end after its full Stop report in the same request", async () => {
	await withStopResumeScene({}, async ({ world, sourceTurnId, owner }) => {
		// This later Flow is stopped by a second actual Stop. Neither action has been delivered yet.
		const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end").edge("next", "start", "end").build(), "stop_flow_resume");
		const flowRun = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "stop_flow_resume_run", requestedBy: { actorId: "user" } });
		expect(flowRun.status).toBe("accepted");
		expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("stop_flow_resume_stop"))).body.status).toBe("applied");
		expect(world.db.sqlite.prepare("SELECT item_id FROM captain_flow_terminal_deliveries WHERE flow_run_id=?").all(flowRun.flowRunId!)).toEqual([]);
		await resumeStopped(world, sourceTurnId, owner); await settleResume(world);
		const retry = (await world.turns()).find((turn) => turn.retry_of_turn_id === sourceTurnId)!;
		const call = world.model.requests.find((request) => request.turnId === retry.turn_id)!;
		const summaries = turnSummaries(world, call);
		expect.soft(summaries.map((summary) => summary.body.reminder ?? false)).toEqual([false]);
		const delivery = world.db.sqlite.prepare("SELECT item_id,channel FROM captain_flow_terminal_deliveries WHERE flow_run_id=?").get(flowRun.flowRunId!) as { item_id: string; channel: string } | null;
		expect.soft(delivery?.channel).toBe("in_turn");
		expect.soft(call.request.input.findIndex((input) => input.provenance?.ref === (delivery?.item_id ?? "missing_flow_delivery"))).toBeGreaterThan(summaries[0]?.index ?? Infinity);
		expect(world.model.requests).toHaveLength(1);
	});
}, testTime(60_000));
