import { describe, expect, it } from "vitest";

import {
	deliverFlowRunTerminalAsCaptainInput,
	readUndeliveredRuntimeNoticesForQueueSync,
	terminalizeTurn,
} from "../../../../../storage";
import { deliverCaptainRuntimeNotices } from "../../../../../execution";
import { attachStopSummaryInTx, isConversationDeferredSync, submitSessionStop, type SessionStopRequest } from "../../../../../storage/sessions/sessionStopFactOwner";
import { addTurn, endShell, finishTurn, modelToolCall, openIdleWorld, shellExitNoticeId, CAPTAIN_HANDLE, startAsyncShell, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow, endedShellNotice, insertFlowDelivery, insertRuntimeDelivery } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { all, openStopWorld, STOP_CLOCK } from "../../../../support/fixtures/storage/sessionStopFixture";

// The Reminder a notice Turn reads. Clock: 2030-01-01.
// Only the actions that have no valid Reminder yet get one; the text of a Reminder says the action, the counts and that it is the same
// earlier action, and carries no folded notice text; a Teammate's notice Turn gets one too, and the Captain message that follows delivers.

let counter = 0;
function stop(world: IdleWorld, kind: "stop" | "kill" = "stop") {
	const request: SessionStopRequest = { kind, client_command_id: `rv5_${kind}_${(counter += 1)}`, requested_by: { kind: "user" }, now: world.tick() };
	const result = submitSessionStop(world.db, request);
	if (result.kind !== "applied") throw new Error(`expected an applied ${kind}: ${JSON.stringify(result)}`);
	return result.action;
}
const attach = (world: IdleWorld, turnId: string) => world.db.transaction((tx) => attachStopSummaryInTx(tx, turnId, world.tick()));
const items = (world: IdleWorld, conversationId: string) => all(world, `SELECT item_id, json_body FROM conversation_items WHERE conversation_id=? AND item_kind='system'
	AND json_extract(json_body,'$.kind')='session_stop_summary' ORDER BY item_ordinal`, conversationId)
	.map((row) => ({ item_id: String(row.item_id), body: JSON.parse(String(row.json_body)) as { stop_action_ids: string[]; text: string; reminder?: true } }));
const deliveries = (world: IdleWorld) => all(world, "SELECT stop_action_id, conversation_id FROM session_stop_summary_deliveries ORDER BY stop_action_id");
const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

/** A notice Turn of `handle`: the Turn input is the Item a runtime notice delivery points at. */
function noticeTurnFor(world: IdleWorld, handle: typeof CAPTAIN_HANDLE, tag: string, noticeId: string): string {
	const turnId = addTurn(world, handle, tag);
	insertRuntimeDelivery(world.db, noticeId, `item_${tag}`, world.tick());
	return turnId;
}

describe("the Reminder of a notice Turn (RV5)", () => {
	it("N2: is made only for the actions that have no valid Reminder yet, never repeats an action id, writes no delivery, and the next real input delivers both", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const a = stop(world);
		endShell(world, sw.captainShell.processRef);
		const first = noticeTurnFor(world, CAPTAIN_HANDLE, "rv5_n1", sw.captainNoticeId);
		expect(attach(world, first)).toMatchObject({ kind: "reminded", stop_action_ids: [a.stop_action_id] });
		// The model answered the Reminder's Turn (so the Reminder counts), then Stop B ends that Turn; Captain is a receiver of B too.
		modelToolCall(world, first, "rv5_answer", "tool:test", { x: 1 });
		const b = stop(world);
		const source = endedShellNotice(world, CAPTAIN_HANDLE, "rv5_src2");
		const second = noticeTurnFor(world, CAPTAIN_HANDLE, "rv5_n2", source.noticeId);
		// A already has a valid Reminder, B has none: only B is reminded.
		expect(attach(world, second)).toMatchObject({ kind: "reminded", stop_action_ids: [b.stop_action_id] });
		const reminders = items(world, "conversation_captain");
		expect(reminders.map((item) => item.body.stop_action_ids)).toEqual([[a.stop_action_id], [b.stop_action_id]]);
		expect(reminders.every((item) => item.body.reminder === true)).toBe(true);
		const all2 = reminders.map((item) => item.body.text).join("\n");
		expect(occurrences(all2, a.stop_action_id)).toBe(1);
		expect(occurrences(all2, b.stop_action_id)).toBe(1);
		expect(deliveries(world)).toEqual([]);
		expect(isConversationDeferredSync(world.db, "conversation_captain")).toBe(true);
		modelToolCall(world, second, "rv5_answer2", "tool:test", { x: 1 });
		terminalizeTurn(world.db, { turn_id: second, status: "completed", terminal_at: world.tick() });
		// Both have a Reminder now: a third notice Turn writes nothing.
		const sourceThree = endedShellNotice(world, CAPTAIN_HANDLE, "rv5_src3");
		const third = noticeTurnFor(world, CAPTAIN_HANDLE, "rv5_n3", sourceThree.noticeId);
		expect(attach(world, third)).toEqual({ kind: "none", reason: "already_reminded" });
		expect(items(world, "conversation_captain")).toHaveLength(2);
		terminalizeTurn(world.db, { turn_id: third, status: "completed", terminal_at: world.tick() });
		// The real input delivers the whole set, as a formal report.
		const real = addTurn(world, CAPTAIN_HANDLE, "rv5_real");
		expect(attach(world, real)).toMatchObject({ kind: "attached", stop_action_ids: [a.stop_action_id, b.stop_action_id] });
		expect(deliveries(world)).toEqual([
			{ stop_action_id: a.stop_action_id, conversation_id: "conversation_captain" },
			{ stop_action_id: b.stop_action_id, conversation_id: "conversation_captain" },
		].sort((left, right) => left.stop_action_id.localeCompare(right.stop_action_id)));
		const formal = items(world, "conversation_captain").at(-1)!;
		expect(formal.body.reminder).toBeUndefined();
		expect(formal.body.stop_action_ids).toEqual([a.stop_action_id, b.stop_action_id]);
		expect(formal.body.text).toContain(a.stop_action_id);
		expect(formal.body.text).toContain(b.stop_action_id);
		expect(formal.body.text).toContain("Session Stop requested by user");
		expect(isConversationDeferredSync(world.db, "conversation_captain")).toBe(false);
	});

	it("G1, G2: says the action, the counts and that it is not a new Stop, without the folded notice text or implementation words", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		// A Flow-end notice queued and not started is folded by the Stop; its text goes into the formal report only.
		endedFlow(world, "flow_rv5_folded");
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_rv5_folded", render: () => "FOLDED-NOTICE-TEXT-RV5", now: world.tick() }).kind).toBe("queued");
		addTurn(world, CAPTAIN_HANDLE, "rv5_open");
		const a = stop(world);
		endedFlow(world, "flow_rv5_after");
		const turn = addTurn(world, CAPTAIN_HANDLE, "rv5_text");
		insertFlowDelivery(world.db, "flow_rv5_after", "notice_turn", "item_rv5_text", world.tick());
		expect(attach(world, turn)).toMatchObject({ kind: "reminded" });
		const text = items(world, "conversation_captain")[0]!.body.text;
		expect(text).toContain("Reminder of an earlier Session Stop");
		expect(text).toContain(a.stop_action_id);
		expect(text).toMatch(/For your conversation: turns ended: \d+/u);
		expect(text).toMatch(/1 queued notice/u);
		expect(text).toContain("not a new Stop");
		expect(text).toContain("next real input");
		expect(text).toContain("from Captain");
		expect(text).toMatch(/do not continue by yourself/u);
		expect(text).not.toContain("FOLDED-NOTICE-TEXT-RV5");
		expect(text).not.toContain("Notices that were queued");
		expect(text).not.toMatch(/has not been delivered|delivery/iu);
		expect(text).not.toContain("the Session Stop below");
	});

	it("G2: says Kill for a Kill, and Stop or Kill when both are reminded at once", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const kill = stop(world, "kill");
		const turn = noticeTurnFor(world, CAPTAIN_HANDLE, "rv5_kill", sw.captainNoticeId);
		expect(attach(world, turn)).toMatchObject({ kind: "reminded", stop_action_ids: [kill.stop_action_id] });
		const text = items(world, "conversation_captain")[0]!.body.text;
		expect(text).toContain("Reminder of an earlier Session Kill");
		expect(text).toContain("not a new Kill");
		expect(text).not.toContain("not a new Stop");
	});

	it("G4: a Teammate's notice Turn gets the Reminder too, writes no delivery, the old Shell notice still waits, and a Captain message delivers the report", async () => {
		const sw = await openStopWorld();
		const { world, ada } = sw;
		const a = stop(world);
		endShell(world, sw.adaShell.processRef);
		endShell(world, sw.captainShell.processRef);
		// The Turn that opens is for a newer notice (a command that ended after the Stop); the old Shell command's notice stays unread.
		const newer = endedShellNotice(world, ada, "rv5_ada_src1");
		const notice = noticeTurnFor(world, ada, "rv5_ada_notice", newer.noticeId);
		expect(attach(world, notice)).toMatchObject({ kind: "reminded", stop_action_ids: [a.stop_action_id] });
		const reminder = items(world, ada.conversationId);
		expect(reminder).toHaveLength(1);
		expect(reminder[0]!.body.reminder).toBe(true);
		expect(reminder[0]!.body.text).toContain("for a Teammate, from Captain");
		expect(deliveries(world)).toEqual([]);
		// The state after the Reminder: the old commands' notices (Captain's and the Teammate's) and the reminder still wait for the real input.
		expect(isConversationDeferredSync(world.db, ada.conversationId)).toBe(true);
		expect(isConversationDeferredSync(world.db, "conversation_captain")).toBe(true);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain")).toEqual([]);
		// A second notice Turn of the Teammate is not reminded again (the first one's model answered, so its Reminder counts).
		modelToolCall(world, notice, "rv5_ada_answer", "tool:test", { x: 1 });
		terminalizeTurn(world.db, { turn_id: notice, status: "completed", terminal_at: world.tick() });
		const again = endedShellNotice(world, ada, "rv5_ada_src2");
		const secondNotice = noticeTurnFor(world, ada, "rv5_ada_notice2", again.noticeId);
		expect(attach(world, secondNotice)).toEqual({ kind: "none", reason: "already_reminded" });
		terminalizeTurn(world.db, { turn_id: secondNotice, status: "completed", terminal_at: world.tick() });
		// Captain's message to her is a real input: the formal report and the delivery.
		const fromCaptain = addTurn(world, ada, "rv5_ada_from_captain");
		expect(attach(world, fromCaptain)).toMatchObject({ kind: "attached", stop_action_ids: [a.stop_action_id] });
		expect(deliveries(world)).toEqual([{ stop_action_id: a.stop_action_id, conversation_id: ada.conversationId }]);
		expect(items(world, ada.conversationId).at(-1)!.body.reminder).toBeUndefined();
		expect(isConversationDeferredSync(world.db, ada.conversationId)).toBe(false);
		// After the real input delivered the report, her old Shell command's notice is no longer held back and can be read (the control for the
		// empty reads above).
		terminalizeTurn(world.db, { turn_id: fromCaptain, status: "completed", terminal_at: world.tick() });
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)).toContain(shellExitNoticeId(sw.adaShell.toolInvocationId));
	});

	it("S2: the queued-notice count is the one of the preview and the report (counts.folded_notices): a command that carries two notices is one", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const turn = addTurn(world, CAPTAIN_HANDLE, "rv5_owed_two");
		const first = startAsyncShell(world, turn, "rv5_owed_a");
		const second = startAsyncShell(world, turn, "rv5_owed_b");
		endShell(world, first.processRef);
		endShell(world, second.processRef);
		finishTurn(world, turn, CAPTAIN_HANDLE.conversationId);
		deliverCaptainRuntimeNotices(world.db, world.tick());
		expect(all(world, "SELECT command_id FROM commands WHERE queue_scope='conversation:conversation_captain' AND status='queued'")).toHaveLength(1);
		expect((all(world, "SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries")[0] as { n: number }).n).toBe(2);
		addTurn(world, CAPTAIN_HANDLE, "rv5_open_for_stop");
		const action = stop(world);
		expect(action.scope.folded_notice_commands.length).toBe(2);
		expect(action.scope.counts.folded_notices).toBe(1);
		endedFlow(world, "flow_rv5_two");
		const notice = addTurn(world, CAPTAIN_HANDLE, "rv5_two_turn");
		insertFlowDelivery(world.db, "flow_rv5_two", "notice_turn", "item_rv5_two_turn", world.tick());
		expect(attach(world, notice)).toMatchObject({ kind: "reminded" });
		const text = items(world, "conversation_captain")[0]!.body.text;
		expect(text).toContain("1 queued notice(s) cancelled");
		expect(text).not.toContain("2 queued notice");
		expect(text).not.toContain("comes again");
	});
});

