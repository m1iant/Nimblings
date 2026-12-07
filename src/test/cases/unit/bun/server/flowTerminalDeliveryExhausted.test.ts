import { describe, expect, it } from "vitest";

import { readFlowRunPage, type AppServerContext } from "../../../../../server";
import { readFlowRunSummary } from "../../../../../server/flowRuns/flowRunSummary";
import { readFlowRunTerminalDeliveryStatusSync } from "../../../../../storage";
import { openIdleWorld, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow, insertFlowDelivery, systemCarrier } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// The end of a Flow that Captain was told of three times and never read is
// a field of the Flow's page and card, as it already is for a command, a background round and a Stop summary. Clock: 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";

describe("the end of a Flow sent to Captain three times and never read", () => {
	it("reads as exhausted from storage only at the third delivery, and not when one counts", async () => {
		const world = await openIdleWorld(START);
		endedFlow(world, "flow_status");
		expect(readFlowRunTerminalDeliveryStatusSync(world.db, "flow_status")).toEqual({ attempts: 0, counted: false, exhausted: false });
		for (let n = 1; n <= 2; n += 1) insertFlowDelivery(world.db, "flow_status", "in_turn", systemCarrier(world, CAPTAIN_HANDLE, `status_${n}`, "failed").itemId, world.tick());
		expect(readFlowRunTerminalDeliveryStatusSync(world.db, "flow_status")).toEqual({ attempts: 2, counted: false, exhausted: false });
		insertFlowDelivery(world.db, "flow_status", "in_turn", systemCarrier(world, CAPTAIN_HANDLE, "status_3", "failed").itemId, world.tick());
		expect(readFlowRunTerminalDeliveryStatusSync(world.db, "flow_status")).toEqual({ attempts: 3, counted: false, exhausted: true });

		endedFlow(world, "flow_read");
		insertFlowDelivery(world.db, "flow_read", "in_turn", systemCarrier(world, CAPTAIN_HANDLE, "read_1", "completed").itemId, world.tick());
		expect(readFlowRunTerminalDeliveryStatusSync(world.db, "flow_read")).toEqual({ attempts: 1, counted: true, exhausted: false });
	});

	it("is a field of the Flow's page and of its card (captain_notice_delivery_exhausted), absent otherwise", async () => {
		const world = await openIdleWorld(START);
		const context = { sessionId: world.db.session.session_id, db: world.db } as unknown as AppServerContext;
		endedFlow(world, "flow_page_never_read");
		for (let n = 1; n <= 3; n += 1) insertFlowDelivery(world.db, "flow_page_never_read", "in_turn", systemCarrier(world, CAPTAIN_HANDLE, `page_${n}`, "failed").itemId, world.tick());
		endedFlow(world, "flow_page_read");
		insertFlowDelivery(world.db, "flow_page_read", "in_turn", systemCarrier(world, CAPTAIN_HANDLE, "page_read", "completed").itemId, world.tick());
		endedFlow(world, "flow_page_untold");

		const exhausted = await readFlowRunPage(context, "flow_page_never_read");
		const exhaustedCard = await readFlowRunSummary(context, "flow_page_never_read");
		expect(exhausted).toMatchObject({ captain_notice_delivery_exhausted: true });
		expect(exhaustedCard).toMatchObject({ captain_notice_delivery_exhausted: true });
		for (const id of ["flow_page_read", "flow_page_untold"]) {
			expect(await readFlowRunPage(context, id)).not.toHaveProperty("captain_notice_delivery_exhausted");
			expect(await readFlowRunSummary(context, id)).not.toHaveProperty("captain_notice_delivery_exhausted");
		}
	});
});
