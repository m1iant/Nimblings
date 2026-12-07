import { describe, expect, it } from "vitest";

import {
	deliverFlowRunTerminalAsCaptainInput,
	deliverFlowRunTerminalsIntoCaptainTurn,
	listOwedFlowRunTerminalNotices,
	readFlowRunTerminalDeliveriesSync,
} from "../../../../../storage";
import { CAPTAIN_HANDLE, addTurn, finishTurn, openIdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { cancelQueuedCommand, endedFlow, failQueuedCommand } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// The end of a Flow is owed again when the command that carried its
// notice failed (nothing started), and handled when the user cancelled it, the same in the scan, in the delivery into a running Turn
// and in the delivery as a queued input. 2a's tests of the scan itself stay as they are; this one runs the three paths together.

const START = "2030-01-01T00:00:00.000Z";
const render = (owed: { flow_run_id: string }) => `Flow ${owed.flow_run_id} ended.`;
const commandOf = (world: { db: { sqlite: { prepare(sql: string): { get(...p: unknown[]): unknown } } } }, id: string) =>
	world.db.sqlite.prepare("SELECT command_id, status FROM commands WHERE client_command_id=?").get(id) as { command_id: string; status: string } | null;

describe("a Flow end carried by a failed or cancelled command", () => {
	it("failed: owed again, delivered into a running Turn or queued again with the next command id; cancelled: handled", async () => {
		const world = await openIdleWorld(START);
		endedFlow(world, "flow_b7");
		expect(listOwedFlowRunTerminalNotices(world.db).map((row) => row.flow_run_id)).toEqual(["flow_b7"]);

		const first = deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_b7", render, now: world.tick() });
		expect(first).toMatchObject({ kind: "queued", client_command_id: "captain_flow_terminal_flow_b7_1" });
		// Queued: handed over, not owed.
		expect(listOwedFlowRunTerminalNotices(world.db)).toEqual([]);

		failQueuedCommand(world, commandOf(world, "captain_flow_terminal_flow_b7_1")!.command_id);
		expect(listOwedFlowRunTerminalNotices(world.db).map((row) => row.flow_run_id)).toEqual(["flow_b7"]);
		// A running Captain Turn takes it before its next request (the same scan), and that counts.
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_b7");
		expect(deliverFlowRunTerminalsIntoCaptainTurn(world.db, { turn_id: turn, render, at: world.tick() })).toEqual(["flow_b7"]);
		expect(listOwedFlowRunTerminalNotices(world.db)).toEqual([]);
		expect(readFlowRunTerminalDeliveriesSync(world.db, "flow_b7").map((row) => row.channel)).toEqual(["notice_turn", "in_turn"]);
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		expect(listOwedFlowRunTerminalNotices(world.db)).toEqual([]);
	});

	it("queued as an input again after the first input failed, under the next number; a cancelled one is not sent again", async () => {
		const world = await openIdleWorld(START);
		endedFlow(world, "flow_b7_queue");
		deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_b7_queue", render, now: world.tick() });
		failQueuedCommand(world, commandOf(world, "captain_flow_terminal_flow_b7_queue_1")!.command_id);
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_b7_queue", render, now: world.tick() })).toMatchObject({ kind: "queued", client_command_id: "captain_flow_terminal_flow_b7_queue_2" });
		cancelQueuedCommand(world, commandOf(world, "captain_flow_terminal_flow_b7_queue_2")!.command_id);
		expect(listOwedFlowRunTerminalNotices(world.db)).toEqual([]);
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_b7_queue", render, now: world.tick() })).toEqual({ kind: "skipped", reason: "not_owed" });
	});
});
