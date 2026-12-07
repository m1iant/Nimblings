import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	createFlowRun,
	createGraphWithSnapshot,
	ensureCaptainActorConversation,
	listOwedFlowRunTerminalNotices,
	readCountingFlowRunTerminalDeliveriesSync,
	readFlowRunTerminalDeliveriesSync,
	readCaptainFlowRunWatchSync,
	recordFlowRunTerminalDeliveryInTx,
	markFlowRunRunning,
	startTurn,
	submitCommand,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import type { QueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	appendRunningModelToolFixture,
	completeTestModelToolInvocation,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// The delivery table and its fact owner. Nothing in the runtime calls them yet;
// these tests drive real FlowRuns, a real Captain Turn and real tool results through the storage owners.

const at = (second: number) => `2026-11-09T01:00:${String(second).padStart(2, "0")}.000Z`;

async function dbWithFlows(flowRuns: Array<{ id: string; end?: "succeeded" | "failed" }>): Promise<SessionDbHandle> {
	const db = await openTempSessionDb();
	createGraphWithSnapshot(db, {
		graph_id: "graph_d", graph_snapshot_id: "snapshot_d",
		graph_json: graphSnapshotDocument(createGraphFixtureBuilder().start("start").end("end").edge("edge_start_end", "start", "end").build()),
		created_at: at(0),
	});
	let second = 1;
	for (const flowRun of flowRuns) {
		createFlowRun(db, { flow_run_id: flowRun.id, graph_snapshot_id: "snapshot_d", created_at: at(second++) });
		markFlowRunRunning(db, flowRun.id, at(second++));
		if (flowRun.end) terminalizeFlowRun(db, { flow_run_id: flowRun.id, status: flowRun.end, terminal_at: at(second++) });
	}
	return db;
}

/** A running Captain Turn with its input, a system Item of that Turn, and a graph.run call with its tool_result Item. */
async function addCaptainItems(db: SessionDbHandle) {
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at(20) });
	submitCommand(db, {
		client_command_id: "user_1", command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: "run it" }, server_ids: { command_id: "command_1", input_item_id: "input_1" }, now: at(21),
	});
	applyQueuedCommand(db, "command_1", { turn_id: "turn_1" }, at(21));
	startTurn(db, "turn_1", at(22));
	db.transaction((tx) => {
		appendAcceptedItemInTx(tx, { item_id: "system_1", conversation_id: "conversation_captain", item_kind: "system", text_body: "notice", producer_turn_id: "turn_1", created_at: at(23) });
	});
	const provenance = { session_id: "session_test", conversation_id: "conversation_captain", turn_id: "turn_1", actor_id: "actor_captain" } as never;
	for (const [n, toolId] of [["run", "tool:graph.run"], ["other", "tool:test"]] as const) {
		await appendRunningModelToolFixture(db, {
			model_call_id: `model_${n}`, model_tool_call_id: `call_${n}`, tool_invocation_id: `tool_${n}`, tool_id: toolId,
			arguments_json: {}, provenance, occurred_at: at(24),
		});
		completeTestModelToolInvocation(db, {
			tool_invocation_id: `tool_${n}`, outcome: "success", result_item_id: `result_${n}`, terminal_at: at(25),
			tool_result: { ok: true, summary: "done", modelText: "{}", structured: {} },
		});
		// The result puts the Turn back in the queue; the next model call needs it running again.
		startTurn(db, "turn_1", at(26));
	}
}

const insert = (db: SessionDbHandle, row: { flow: string; seq: number; channel: string; item?: string | null; tool?: string | null }) =>
	db.sqlite.prepare("INSERT INTO captain_flow_terminal_deliveries (flow_run_id, terminal_event_seq, channel, item_id, tool_invocation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(row.flow, row.seq, row.channel, row.item ?? null, row.tool ?? null, at(30));
const terminalSeq = (db: SessionDbHandle, flowRun: string) =>
	(db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='flow_run.terminal' AND subject_id=?").get(flowRun) as { event_seq: number }).event_seq;

const isFlowTerminalDeliveredSync = (db: SessionDbHandle, flowRunId: string) => readCountingFlowRunTerminalDeliveriesSync(db, flowRunId).length > 0;
const recordFlowTerminalDelivery = (db: SessionDbHandle, input: Parameters<typeof recordFlowRunTerminalDeliveryInTx>[1]) =>
	db.transaction((tx) => recordFlowRunTerminalDeliveryInTx(tx, input));

describe("owed Flow terminal notices", () => {
	it("lists every Flow end without a delivery, in event order, and nothing for a Flow still running", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }, { id: "flow_c", end: "succeeded" }, { id: "flow_b" }]);
		const owed = listOwedFlowRunTerminalNotices(db);
		expect(owed.map((row) => [row.flow_run_id, row.flow_status])).toEqual([["flow_a", "failed"], ["flow_c", "succeeded"]]);
		expect(owed[0]!.terminal_event_seq).toBeLessThan(owed[1]!.terminal_event_seq);
		expect(owed[0]).toMatchObject({ terminal_at: at(3) });
		expect(isFlowTerminalDeliveredSync(db, "flow_a")).toBe(false);
		// The Flow that ends later is owed as soon as its end is written.
		terminalizeFlowRun(db, { flow_run_id: "flow_b", status: "succeeded", terminal_at: at(30) });
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a", "flow_c", "flow_b"]);
	});

	it("stops listing a Flow once its end is delivered, whatever the channel", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }, { id: "flow_b", end: "succeeded" }]);
		await addCaptainItems(db);
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1", at: at(31) });
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_b"]);
		expect(isFlowTerminalDeliveredSync(db, "flow_a")).toBe(true);
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_a")).toMatchObject([{ flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1", tool_invocation_id: null, created_at: at(31) }]);
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_b", channel: "tool_result", item_id: "result_run", tool_invocation_id: "tool_run" });
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
	});
});

describe("recording a Flow terminal delivery", () => {
	it("is idempotent: the same end is recorded once however often it is asked, even from separate calls", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await addCaptainItems(db);
		const first = recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" });
		expect(first.kind).toBe("recorded");
		// A kick wrapper, a drainer and a turn-end hook may all ask: later ones see the delivery and change nothing.
		const second = recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "notice_turn", item_id: "input_1" });
		const third = db.transaction((tx) => recordFlowRunTerminalDeliveryInTx(tx, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" }));
		for (const again of [second, third]) {
			expect(again.kind).toBe("already_delivered");
			expect(again.delivery).toEqual(first.delivery);
		}
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries").get()).toEqual({ n: 1 });
	});

	it("refuses a Flow that has not ended, and records nothing", async () => {
		const db = await dbWithFlows([{ id: "flow_run_only" }]);
		await addCaptainItems(db);
		expect(() => recordFlowTerminalDelivery(db, { flow_run_id: "flow_run_only", channel: "in_turn", item_id: "system_1" })).toThrow("flow_terminal_delivery_not_terminal");
		expect(() => recordFlowTerminalDelivery(db, { flow_run_id: "flow_missing", channel: "in_turn", item_id: "system_1" })).toThrow("flow_terminal_delivery_not_terminal");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries").get()).toEqual({ n: 0 });
	});

	it("rolls the delivery back with the transaction it was written in", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await addCaptainItems(db);
		expect(() => db.transaction((tx) => {
			recordFlowRunTerminalDeliveryInTx(tx, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" });
			throw new Error("the news could not be handed over");
		})).toThrow("handed over");
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
	});

	it("accepts the Item each channel is meant for", async () => {
		const db = await dbWithFlows([{ id: "flow_t", end: "succeeded" }, { id: "flow_i", end: "failed" }, { id: "flow_n", end: "succeeded" }]);
		await addCaptainItems(db);
		expect(recordFlowTerminalDelivery(db, { flow_run_id: "flow_t", channel: "tool_result", item_id: "result_run", tool_invocation_id: "tool_run" }).kind).toBe("recorded");
		expect(recordFlowTerminalDelivery(db, { flow_run_id: "flow_i", channel: "in_turn", item_id: "system_1" }).kind).toBe("recorded");
		expect(recordFlowTerminalDelivery(db, { flow_run_id: "flow_n", channel: "notice_turn", item_id: "input_1" }).kind).toBe("recorded");
	});
});

describe("Flow terminal delivery triggers", () => {
	it("refuses an event that is not the flow_run.terminal event of that Flow", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }, { id: "flow_b", end: "succeeded" }, { id: "flow_c" }]);
		await addCaptainItems(db);
		const created = (db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='flow_run.created' AND subject_id='flow_a'").get() as { event_seq: number }).event_seq;
		// Not a terminal event.
		expect(() => insert(db, { flow: "flow_a", seq: created, channel: "in_turn", item: "system_1" })).toThrow("flow_run.terminal event of its own Flow");
		// The terminal event of another Flow.
		expect(() => insert(db, { flow: "flow_a", seq: terminalSeq(db, "flow_b"), channel: "in_turn", item: "system_1" })).toThrow("flow_run.terminal event of its own Flow");
		// A Flow that has not ended has no such event at all.
		expect(() => insert(db, { flow: "flow_c", seq: terminalSeq(db, "flow_a"), channel: "in_turn", item: "system_1" })).toThrow("flow_run.terminal event of its own Flow");
		// An event number that does not exist is refused by the foreign key before the trigger.
		expect(() => insert(db, { flow: "flow_a", seq: 99999, channel: "in_turn", item: "system_1" })).toThrow();
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries").get()).toEqual({ n: 0 });
	});

	it("allows one delivery per event: a second one of any channel is refused", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await addCaptainItems(db);
		const seq = terminalSeq(db, "flow_a");
		insert(db, { flow: "flow_a", seq, channel: "in_turn", item: "system_1" });
		expect(() => insert(db, { flow: "flow_a", seq, channel: "notice_turn", item: "input_1" })).toThrow("already delivered");
		expect(() => insert(db, { flow: "flow_a", seq, channel: "tool_result", item: "result_run", tool: "tool_run" })).toThrow("already delivered");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries").get()).toEqual({ n: 1 });
	});

	it("refuses an Item whose kind does not fit the channel", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await addCaptainItems(db);
		const seq = terminalSeq(db, "flow_a");
		// A system Item is not the input of a notice Turn; a user input is not a system Item of a Turn.
		expect(() => insert(db, { flow: "flow_a", seq, channel: "notice_turn", item: "system_1" })).toThrow("input Item of a Captain Conversation");
		expect(() => insert(db, { flow: "flow_a", seq, channel: "in_turn", item: "input_1" })).toThrow("system Item of a Captain Turn");
		// A tool_result delivery needs a Captain graph.run call and its result Item.
		expect(() => insert(db, { flow: "flow_a", seq, channel: "tool_result", item: "result_other", tool: "tool_other" })).toThrow("graph.run call");
		expect(() => insert(db, { flow: "flow_a", seq, channel: "tool_result", item: "system_1", tool: "tool_run" })).toThrow("graph.run call");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries").get()).toEqual({ n: 0 });
	});

	it("refuses a row whose channel and Item/tool columns disagree", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await addCaptainItems(db);
		const seq = terminalSeq(db, "flow_a");
		expect(() => insert(db, { flow: "flow_a", seq, channel: "upgrade_import", item: "system_1" })).toThrow();
		expect(() => insert(db, { flow: "flow_a", seq, channel: "upgrade_import" })).toThrow();
		expect(() => insert(db, { flow: "flow_a", seq, channel: "in_turn" })).toThrow();
		expect(() => insert(db, { flow: "flow_a", seq, channel: "in_turn", item: "system_1", tool: "tool_run" })).toThrow();
		expect(() => insert(db, { flow: "flow_a", seq, channel: "tool_result", item: "result_run" })).toThrow();
		expect(() => insert(db, { flow: "flow_a", seq, channel: "polled", item: "system_1" })).toThrow();
		insert(db, { flow: "flow_a", seq, channel: "in_turn", item: "system_1" });
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_a")).toMatchObject([{ channel: "in_turn", item_id: "system_1" }]);
	});

	it("never changes or removes a delivery", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await addCaptainItems(db);
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" });
		expect(() => db.sqlite.prepare("UPDATE captain_flow_terminal_deliveries SET created_at='x'").run()).toThrow("immutable");
		expect(() => db.sqlite.prepare("DELETE FROM captain_flow_terminal_deliveries").run()).toThrow("cannot be deleted");
	});
});

// A delivery counts only while the Item that carries it still reaches later model
// requests. When the Turn it rode in ended without any model answer (so the Item is left out of later requests), Captain has not
// read it: the Flow end is owed again and another delivery is accepted. A user cancelling the queued notice counts as handled.
describe("a delivery that Captain never read (restart point 3)", () => {
	/** A Captain Turn with no model call. `n` names its command, input Item, Turn and a system Item of that Turn. */
	async function bareCaptainTurn(db: SessionDbHandle, n: number, options: { apply?: boolean } = {}) {
		if (n === 1) ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at(20) });
		submitCommand(db, {
			client_command_id: `user_${n}`, command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: `message ${n}` }, server_ids: { command_id: `command_${n}`, input_item_id: `input_${n}` }, now: at(21),
		});
		if (options.apply === false) return;
		applyQueuedCommand(db, `command_${n}`, { turn_id: `turn_${n}` }, at(21));
		startTurn(db, `turn_${n}`, at(22));
		db.transaction((tx) => {
			appendAcceptedItemInTx(tx, { item_id: `system_${n}`, conversation_id: "conversation_captain", item_kind: "system", text_body: "notice", producer_turn_id: `turn_${n}`, created_at: at(23) });
		});
	}
	const ending = (db: SessionDbHandle, turn: string, status: "failed" | "cancelled" | "interrupted" | "completed") => terminalizeTurn(db, { turn_id: turn, status, terminal_at: at(40) });

	it("a Turn that failed without any answer takes its in_turn delivery back: the end is owed again and a second delivery is accepted", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await bareCaptainTurn(db, 1);
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" });
		// While the Turn runs the Item will be read by its next request.
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		expect(isFlowTerminalDeliveredSync(db, "flow_a")).toBe(true);
		expect(readCaptainFlowRunWatchSync(db, "flow_a").terminal_reported_by).toBe("notice");
		ending(db, "turn_1", "failed");
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
		expect(isFlowTerminalDeliveredSync(db, "flow_a")).toBe(false);
		// Captain has not got the news, so a graph.wait on the Flow is not refused as "already reported".
		expect(readCaptainFlowRunWatchSync(db, "flow_a").terminal_reported_by).toBeUndefined();
		await bareCaptainTurn(db, 2, { apply: false });
		const second = recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "notice_turn", item_id: "input_2" });
		expect(second.kind).toBe("recorded");
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_a").map((row) => row.channel)).toEqual(["in_turn", "notice_turn"]);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		// Now the second one is the effective delivery: a third is refused, by the function and by the trigger.
		expect(recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" }).kind).toBe("already_delivered");
		await bareCaptainTurn(db, 3, { apply: false });
		expect(() => insert(db, { flow: "flow_a", seq: terminalSeq(db, "flow_a"), channel: "notice_turn", item: "input_3" })).toThrow("already delivered");
	});

	for (const status of ["cancelled", "interrupted"] as const) {
		it(`a Turn that ${status} before any answer takes its delivery back too`, async () => {
			const db = await dbWithFlows([{ id: "flow_a", end: "succeeded" }]);
			await bareCaptainTurn(db, 1);
			recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" });
			ending(db, "turn_1", status);
			expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
		});
	}

	it("a Turn that completed keeps its delivery: the Item stays in later requests, so the end is not owed again", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await bareCaptainTurn(db, 1);
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" });
		ending(db, "turn_1", "completed");
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		expect(isFlowTerminalDeliveredSync(db, "flow_a")).toBe(true);
	});

	it("a Turn that failed after the model had answered keeps its delivery (R5)", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await addCaptainItems(db);
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: "system_1" });
		// The fixture's model calls answered the Turn (their tool results were stored).
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM model_calls call JOIN operations op ON op.operation_id=call.model_call_id WHERE call.turn_id='turn_1' AND op.outcome='success'").get()).toMatchObject({ n: 2 });
		ending(db, "turn_1", "failed");
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		expect(isFlowTerminalDeliveredSync(db, "flow_a")).toBe(true);
	});

	it("a queued notice Captain never started counts as delivered; once its Turn fails unanswered the end is owed again", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await bareCaptainTurn(db, 1, { apply: false });
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "notice_turn", item_id: "input_1" });
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		applyQueuedCommand(db, "command_1", { turn_id: "turn_1" }, at(21));
		startTurn(db, "turn_1", at(22));
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		ending(db, "turn_1", "failed");
		expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
	});

	it("P4: a queued notice the user cleared counts as handled: the end is not owed again", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		await bareCaptainTurn(db, 1, { apply: false });
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "notice_turn", item_id: "input_1" });
		const scope = "conversation:conversation_captain";
		const cleared = submitQueueManagementCommand(db, { command_type: "queue.clear", client_command_id: "clear_notice", queue_scope: scope, now: at(50),
			expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq } as QueueManagementRequest);
		expect(cleared, JSON.stringify(cleared)).toMatchObject({ kind: "accepted" });
		expect(db.sqlite.prepare("SELECT status FROM commands WHERE command_id='command_1'").get()).toEqual({ status: "cancelled" });
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		expect(isFlowTerminalDeliveredSync(db, "flow_a")).toBe(true);
	});

	it("a tool_result delivery always counts", async () => {
		const db = await dbWithFlows([{ id: "flow_t", end: "succeeded" }]);
		await addCaptainItems(db);
		recordFlowTerminalDelivery(db, { flow_run_id: "flow_t", channel: "tool_result", item_id: "result_run", tool_invocation_id: "tool_run" });
		ending(db, "turn_1", "interrupted");
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
	});

	it("gives up after three deliveries that Captain never read: the end is no longer owed and a fourth is refused", async () => {
		const db = await dbWithFlows([{ id: "flow_a", end: "failed" }]);
		for (const n of [1, 2, 3]) {
			await bareCaptainTurn(db, n);
			expect(listOwedFlowRunTerminalNotices(db).map((row) => row.flow_run_id)).toEqual(["flow_a"]);
			recordFlowTerminalDelivery(db, { flow_run_id: "flow_a", channel: "in_turn", item_id: `system_${n}` });
			ending(db, `turn_${n}`, "failed");
		}
		expect(readFlowRunTerminalDeliveriesSync(db, "flow_a")).toHaveLength(3);
		expect(listOwedFlowRunTerminalNotices(db)).toEqual([]);
		await bareCaptainTurn(db, 4);
		expect(() => insert(db, { flow: "flow_a", seq: terminalSeq(db, "flow_a"), channel: "in_turn", item: "system_4" })).toThrow("redelivered too often");
	});
});
