import { expect, it } from "vitest";
import * as storage from "../../../../../storage";
import { makeScene } from "../../../../support/fixtures/storage/noticeRuleMatrix";
import { addTurn } from "../../../../support/fixtures/storage/teammateIdleFixture";

it("a Stop-held Flow result cannot enter Captain history before its summary; release delivers exactly once", async () => {
	const scene = await makeScene("flow", "captain"), { world, owner } = scene;
	scene.end();
	expect(storage.submitSessionStop(world.db, { kind: "stop", client_command_id: "stop_before_inline",
		requested_by: { kind: "user" }, now: world.tick() }).kind).toBe("applied");
	const turn = addTurn(world, owner, "before_summary");
	const deliver = () => storage.deliverFlowRunTerminalsIntoCaptainTurn(world.db, { turn_id: turn,
		render: () => "Flow ended", at: world.tick() });
	expect(storage.readFlowRunTerminalDeliveryStatusSync(world.db, scene.id)).toEqual({ attempts: 0, counted: false, exhausted: false });
	expect(deliver()).toEqual([]);
	expect(world.db.sqlite.prepare("SELECT item_id FROM captain_flow_terminal_deliveries").all()).toEqual([]);
	expect(storage.attachStopSummaryForTurn(world.db, turn, world.tick()).kind).toBe("attached");
	expect(deliver()).toEqual([scene.id]);
	expect(storage.readFlowRunTerminalDeliveryStatusSync(world.db, scene.id)).toEqual({ attempts: 1, counted: true, exhausted: false });
	expect(deliver()).toEqual([]);
	expect(storage.readFlowRunTerminalDeliveryStatusSync(world.db, scene.id)).toEqual({ attempts: 1, counted: true, exhausted: false });
});
