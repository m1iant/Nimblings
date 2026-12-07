import { describe, expect, it } from "vitest";

import {
	deliverFlowRunTerminalAsCaptainInput,
	readTeammateBusyReasonsSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { completeModelCall, startModelCall, startTurn } from "../../../../../storage";
import { describeBackgroundRoundsOfAction } from "../../../../../storage/sessions/sessionStopBackgroundTurns";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import {
	attachStopSummaryInTx,
	isConversationDeferredSync,
	readSessionStopActionSync,
	submitSessionStop,
	type SessionStopRequest,
} from "../../../../../storage/sessions/sessionStopFactOwner";
import { addTeammate, addTurn, deliverNotice, endChild, finishTurn, endShell, openIdleWorld, CAPTAIN_HANDLE, spawnNotifyChild, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow, failTurn } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { one, all, openStopWorld, queueCaptainMessage, STOP_CLOCK, startRunningFlow, turnStatus } from "../../../../support/fixtures/storage/sessionStopFixture";

// What a Session-wide Stop or Kill holds back and how the summary reaches the
// Conversations it held back. Clock: 2030-01-01.

const noHost = { heldProcessRefs: new Set<string>() };
let counter = 0;
function stop(world: IdleWorld, kind: "stop" | "kill" = "stop") {
	const request: SessionStopRequest = { kind, client_command_id: `deferral_${kind}_${(counter += 1)}`, requested_by: { kind: "user" }, now: world.tick() };
	const result = submitSessionStop(world.db, request);
	if (result.kind !== "applied") throw new Error(`expected an applied ${kind}: ${JSON.stringify(result)}`);
	return result.action;
}
const attach = (world: IdleWorld, turnId: string) => world.db.transaction((tx) => attachStopSummaryInTx(tx, turnId, world.tick()));
const deferred = (world: IdleWorld, conversationId: string) => isConversationDeferredSync(world.db, conversationId);

describe("notices held back by a Stop", () => {
	it("are not queued as a notice Turn, and do not make a Teammate busy, until the next real input", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		expect(deferred(world, sw.ada.conversationId)).toBe(true);
		expect(deferred(world, "conversation_captain")).toBe(true);
		// The background commands go on after the Stop and end by themselves later: their notices are owed but wait.
		endShell(world, sw.adaShell.processRef);
		endShell(world, sw.captainShell.processRef);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
		// The Teammate is idle: a Run may start.
		expect(readTeammateBusyReasonsSync(world.db, ["ada"], noHost).get("ada")).toBeUndefined();
	});

	it("come back after the summary reached the Conversation, in the next real input's Turn", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const action = stop(world);
		endShell(world, sw.adaShell.processRef);
		endShell(world, sw.captainShell.processRef);
		// Ada's next real input: a Turn made from a message to her.
		const adaNext = addTurn(world, sw.ada, "ada_next");
		const attached = attach(world, adaNext);
		expect(attached).toMatchObject({ kind: "attached", stop_action_ids: [action.stop_action_id] });
		expect(deferred(world, sw.ada.conversationId)).toBe(false);
		// Captain has not had a real input yet: still held back.
		expect(deferred(world, "conversation_captain")).toBe(true);
		// The summary was delivered; the notice she is owed counts again (she is busy with it while the Turn that carries it ends).
		terminalizeTurn(world.db, { turn_id: adaNext, status: "completed", terminal_at: world.tick() });
		expect(readTeammateBusyReasonsSync(world.db, ["ada"], noHost).get("ada")?.map((reason) => reason.kind)).toEqual(["notice_owed"]);
		const captainNext = addTurn(world, CAPTAIN_HANDLE, "captain_next");
		expect(attach(world, captainNext)).toMatchObject({ kind: "attached" });
		// The shell's end is reported. The Nimbling the Stop ended is not: the summary says what it stopped, as after a Kill.
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.source_kind)).toEqual(["shell_exit"]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
	});

	it("never report to the caller a Nimbling a Kill ended: the summary tells it", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world, "kill");
		const captainNext = addTurn(world, CAPTAIN_HANDLE, "captain_after_kill");
		expect(attach(world, captainNext)).toMatchObject({ kind: "attached" });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
		// Nor a command the Kill fenced.
	});

	it("keep a Flow's end from jumping the queue, and let it queue behind a hold once the summary arrived", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_a");
		startRunningFlow(world, "flow_a");
		const waiting = queueCaptainMessage(world, "waiting");
		const action = stop(world);
		expect(turnStatus(world, turn)).toBe("cancelled");
		const render = () => "Flow flow_a ended.";
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_a", render, now: world.tick() })).toEqual({ kind: "skipped", reason: "deferred" });
		const next = addTurn(world, CAPTAIN_HANDLE, "captain_b");
		expect(attach(world, next)).toMatchObject({ kind: "attached", stop_action_ids: [action.stop_action_id] });
		terminalizeTurn(world.db, { turn_id: next, status: "completed", terminal_at: world.tick() });
		const queued = deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_a", render, now: world.tick() });
		expect(queued.kind).toBe("queued");
		// The Stop's hold is still in force: the person's message is first and nothing runs on its own.
		const state = readCommandQueueStateSync({ sqlite: world.db.sqlite } as never, "conversation:conversation_captain");
		expect(state.held).toBe(true);
		expect(state.automatic_head_command_id).toBeUndefined();
		expect(state.ordered_command_ids[0]).toBe(waiting);
	});

	it("create no Session receiver for local Interrupt and retain its owed facts", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const result = submitCommand(world.db, { client_command_id: "local_stop", command_type: "conversation.interrupt", conversation_id: "conversation_captain", expected_turn_id: sw.captainTurn, now: world.tick() });
		expect(result.kind).toBe("accepted");
		expect(deferred(world, "conversation_captain")).toBe(false);
		endShell(world, sw.captainShell.processRef);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.source_kind)).toEqual(["shell_exit"]);
	});

	it("do not wait for a Flow that was cancelled by a plain Stop Flow", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		endedFlow(world, "flow_plain");
		expect(deferred(world, "conversation_captain")).toBe(false);
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_plain", render: () => "ended", now: world.tick() }).kind).toBe("queued");
	});
});

describe("the summary", () => {
	it("is one system Item with the agreed shape, delivered once to each Conversation", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const first = stop(world);
		const next = addTurn(world, CAPTAIN_HANDLE, "captain_summary");
		const attached = attach(world, next);
		if (attached.kind !== "attached") throw new Error("summary not attached");
		const item = one(world, "SELECT item_kind, text_body, json_body, producer_turn_id, conversation_id FROM conversation_items WHERE item_id=?", attached.item_id) as {
			item_kind: string; text_body: string | null; json_body: string; producer_turn_id: string; conversation_id: string;
		};
		expect(item).toMatchObject({ item_kind: "system", text_body: null, producer_turn_id: next, conversation_id: "conversation_captain" });
		const body = JSON.parse(item.json_body) as { kind: string; stop_action_ids: string[]; text: string; actions: Array<Record<string, unknown>> };
		expect(body).toMatchObject({ kind: "session_stop_summary", stop_action_ids: [first.stop_action_id] });
		expect(body.actions).toMatchObject([{ stop_action_id: first.stop_action_id, kind: "stop", requested_at: first.requested_at, requested_by: { kind: "user" } }]);
		// The text says who and what, what is still running, and that it is not an instruction.
		expect(body.text).toContain("Stop");
		expect(body.text).toContain(sw.captainTurn);
		expect(body.text).toContain("flow_main");
		expect(body.text).toMatch(/background/iu);
		expect(body.text).toMatch(/reminder/iu);
		expect(body.text).toMatch(/not (a|an) (new )?instruction/iu);
		expect(all(world, "SELECT conversation_id, stop_action_id FROM session_stop_summary_deliveries")).toEqual([{ conversation_id: "conversation_captain", stop_action_id: first.stop_action_id }]);
		// A second real input in the same Conversation is not given it again.
		terminalizeTurn(world.db, { turn_id: next, status: "completed", terminal_at: world.tick() });
		const another = addTurn(world, CAPTAIN_HANDLE, "captain_summary_2");
		expect(attach(world, another)).toEqual({ kind: "none", reason: "nothing_pending" });
		expect(readSessionStopActionSync(world.db, first.stop_action_id)?.receivers.find((receiver) => receiver.conversation_id === "conversation_captain"))
			.toMatchObject({ summary: "delivered", attempts: 1 });
	});

	it("reports the Kill's cleanup, what failed, and the folded notices, and merges two actions into one Item", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const first = stop(world);
		const second = stop(world, "kill");
		const next = addTurn(world, CAPTAIN_HANDLE, "captain_two");
		const attached = attach(world, next);
		if (attached.kind !== "attached") throw new Error("summary not attached");
		expect(attached.stop_action_ids).toEqual([first.stop_action_id, second.stop_action_id]);
		const rows = all(world, "SELECT stop_action_id, item_id FROM session_stop_summary_deliveries ORDER BY stop_action_id");
		expect(rows.map((row) => row.item_id)).toEqual([attached.item_id, attached.item_id]);
		const body = JSON.parse((one(world, "SELECT json_body FROM conversation_items WHERE item_id=?", attached.item_id) as { json_body: string }).json_body) as { text: string };
		expect(body.text).toContain("Kill");
		expect(body.text).toContain(sw.captainShell.processRef);
	});

	it("is carried again by the next real input when the Turn that carried it failed before the model answered, at most three times", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const action = stop(world);
		const captainItems: string[] = [];
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			expect(deferred(world, "conversation_captain")).toBe(true);
			const carrier = addTurn(world, CAPTAIN_HANDLE, `carrier_${attempt}`);
			const attached = attach(world, carrier);
			if (attached.kind !== "attached") throw new Error(`attempt ${attempt} not attached`);
			captainItems.push(attached.item_id);
			failTurn(world, carrier);
		}
		expect(new Set(captainItems).size).toBe(3);
		// Three carriers never counted: nothing more is sent and the Conversation is not held back forever.
		expect(deferred(world, "conversation_captain")).toBe(false);
		const last = addTurn(world, CAPTAIN_HANDLE, "carrier_4");
		expect(attach(world, last)).toEqual({ kind: "none", reason: "nothing_pending" });
		expect(readSessionStopActionSync(world.db, action.stop_action_id)?.receivers.find((receiver) => receiver.conversation_id === "conversation_captain"))
			.toMatchObject({ summary: "exhausted", attempts: 3 });
	});

	it("is counted as delivered while its Turn is still running, and is not attached to a Turn that is over or to a Conversation that is not held back", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		const stranger = await openIdleWorld(STOP_CLOCK);
		const strange = addTurn(stranger, CAPTAIN_HANDLE, "no_stop_here");
		expect(attach(stranger, strange)).toEqual({ kind: "none", reason: "nothing_pending" });
		const done = addTurn(world, CAPTAIN_HANDLE, "captain_done");
		terminalizeTurn(world.db, { turn_id: done, status: "completed", terminal_at: world.tick() });
		expect(attach(world, done)).toEqual({ kind: "none", reason: "turn_not_open" });
		expect(attach(world, "turn_missing")).toEqual({ kind: "none", reason: "turn_not_open" });
		expect(deferred(world, "conversation_captain")).toBe(true);
	});
});

/** The Nimbling's round ends with a final answer, as a real one does (the summary reads it from the last model call). */
function endChildWithAnswer(world: IdleWorld, childTurnId: string, tag: string, answer: string): void {
	startTurn(world.db, childTurnId, world.tick());
	startModelCall(world.db, { model_call_id: `model_answer_${tag}`, turn_id: childTurnId, provider_id: "fixture", model_id: "deterministic", created_at: world.tick() });
	completeModelCall(world.db, { model_call_id: `model_answer_${tag}`, responses: [{ item_id: `item_answer_${tag}`, item_kind: "assistant_output", text_body: answer }], outcome: "success", terminal_at: world.tick() });
	terminalizeTurn(world.db, { turn_id: childTurnId, status: "completed", terminal_at: world.tick() });
}

describe("the background agents a Stop ended", () => {
	const summaryText = (world: IdleWorld, itemId: string) =>
		(JSON.parse((one(world, "SELECT json_body FROM conversation_items WHERE item_id=?", itemId) as { json_body: string }).json_body) as { text: string }).text;

	it("are told in the summary of the Conversation that started them, with the task and the tool call, and nothing is queued for them", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const adaNimbling = spawnNotifyChild(world, sw.ada, sw.adaTurn, "ada_bg_nimbling");
		startTurn(world.db, adaNimbling.childTurnId, world.tick());
		stop(world);
		const captainNext = addTurn(world, CAPTAIN_HANDLE, "captain_next_c2");
		const captainSummary = attach(world, captainNext);
		if (captainSummary.kind !== "attached") throw new Error("Captain summary not attached");
		const captainText = summaryText(world, captainSummary.item_id);
		expect(captainText).toContain("Background agents you started that this ended");
		expect(captainText).toContain(sw.captainNimbling.agentSpawnId);
		expect(captainText).toContain("Task captain_bg_nimbling");
		// Only what that Conversation started: Captain's summary does not name Ada's Nimbling.
		expect(captainText).not.toContain(adaNimbling.agentSpawnId);
		const adaNext = addTurn(world, sw.ada, "ada_next_c2");
		const adaSummary = attach(world, adaNext);
		if (adaSummary.kind !== "attached") throw new Error("Ada summary not attached");
		const adaText = summaryText(world, adaSummary.item_id);
		expect(adaText).toContain(adaNimbling.agentSpawnId);
		expect(adaText).toContain("Task ada_bg_nimbling");
		expect(adaText).not.toContain(sw.captainNimbling.agentSpawnId);
		// Neither Captain nor Ada is owed a result, and Ada is not busy for one, once the summary has reached them.
		terminalizeTurn(world.db, { turn_id: adaNext, status: "completed", terminal_at: world.tick() });
		terminalizeTurn(world.db, { turn_id: captainNext, status: "completed", terminal_at: world.tick() });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(readTeammateBusyReasonsSync(world.db, ["ada"], noHost).get("ada")?.map((reason) => reason.kind) ?? []).not.toContain("notice_owed");
	});

	it("do not owe the notice a stopped notice Turn was reading: the summary tells the result, and it is not sent again (Captain and Teammate)", async () => {
		for (const who of ["captain", "teammate"] as const) {
			const world = await openIdleWorld(STOP_CLOCK);
			const owner = who === "captain" ? CAPTAIN_HANDLE : addTeammate(world, "ada");
			// A round that ended before the Stop; its caller's Turn is over, so the notice became a new Turn that the Stop ends before the model answered it.
			const spawner = addTurn(world, owner, `spawner_${who}`);
			const early = spawnNotifyChild(world, owner, spawner, `early_${who}`);
			finishTurn(world, spawner, owner.conversationId);
			endChild(world, early.childTurnId);
			const noticeTurn = addTurn(world, owner, `notice_${who}`);
			deliverNotice(world, noticeTurn, early.agentSpawnId);
			stop(world);
			const next = addTurn(world, owner, `next_${who}`);
			const attached = attach(world, next);
			if (attached.kind !== "attached") throw new Error("summary not attached");
			const text = summaryText(world, attached.item_id);
			expect(text).toContain(early.agentSpawnId);
			expect(text).toContain(`Task early_${who}`);
			terminalizeTurn(world.db, { turn_id: next, status: "completed", terminal_at: world.tick() });
			expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, who)).toEqual([]);
			if (who === "teammate") expect(readTeammateBusyReasonsSync(world.db, ["ada"], noHost).get("ada")?.map((reason) => reason.kind) ?? []).not.toContain("notice_owed");
		}
	});

	it("still report a round that ended on its own, was stopped on its own, or began after the Stop", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const earlyDone = spawnNotifyChild(world, CAPTAIN_HANDLE, sw.captainTurn, "done_before");
		endChild(world, earlyDone.childTurnId);
		stop(world);
		const next = addTurn(world, CAPTAIN_HANDLE, "captain_after");
		attach(world, next);
		terminalizeTurn(world.db, { turn_id: next, status: "completed", terminal_at: world.tick() });
		// Ended before the Stop and not read yet: owed as before.
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain").map((notice) => notice.agent_spawn_id)).toEqual([earlyDone.agentSpawnId]);
		// A round started after the Stop and then stopped on its own is reported too.
		const later = addTurn(world, CAPTAIN_HANDLE, "captain_later");
		const laterNimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, later, "after_stop");
		endChild(world, laterNimbling.childTurnId, "cancelled");
		terminalizeTurn(world.db, { turn_id: later, status: "completed", terminal_at: world.tick() });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain").map((notice) => notice.agent_spawn_id)).toContain(laterNimbling.agentSpawnId);
	});
	it("says where a result is when the summary's size limit is used up, and still sends no notice for it", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const spawner = addTurn(world, CAPTAIN_HANDLE, "spawner_budget");
		const early = spawnNotifyChild(world, CAPTAIN_HANDLE, spawner, "early_budget");
		finishTurn(world, spawner, CAPTAIN_HANDLE.conversationId);
		endChildWithAnswer(world, early.childTurnId, "budget", "RESULT-BUDGET-TEXT");
		const noticeTurn = addTurn(world, CAPTAIN_HANDLE, "notice_budget");
		deliverNotice(world, noticeTurn, early.agentSpawnId);
		const action = stop(world);
		const read = (remaining: number) => describeBackgroundRoundsOfAction(world.db, action.stop_action_id, "conversation_captain", { remaining }).join("\n");
		// One total is shared by every action a summary reports: an earlier action used it all up.
		expect(read(10_000)).toContain("RESULT-BUDGET-TEXT");
		const exhausted = read(0);
		expect(exhausted).not.toContain("RESULT-BUDGET-TEXT");
		expect(exhausted).toContain(early.agentSpawnId);
		expect(exhausted).toContain(`Task early_budget`);
		expect(exhausted).toContain("left out, the summary reached its size limit");
		expect(exhausted).toContain(`Turn ${early.childTurnId}`);
		// The result is still stored under that reference, and nothing is queued to tell it again.
		expect(one(world, "SELECT status FROM turns WHERE turn_id=?", early.childTurnId)).toEqual({ status: "completed" });
		const next = addTurn(world, CAPTAIN_HANDLE, "next_budget");
		attach(world, next);
		terminalizeTurn(world.db, { turn_id: next, status: "completed", terminal_at: world.tick() });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
	});

	it("tells what a Kill cut off the same way: the unread notice's result is in the summary and is not sent again", async () => {
		const world = await openIdleWorld(STOP_CLOCK);
		const spawner = addTurn(world, CAPTAIN_HANDLE, "spawner_kill");
		const early = spawnNotifyChild(world, CAPTAIN_HANDLE, spawner, "early_kill");
		finishTurn(world, spawner, CAPTAIN_HANDLE.conversationId);
		endChildWithAnswer(world, early.childTurnId, "kill", "RESULT-KILL-TEXT");
		const noticeTurn = addTurn(world, CAPTAIN_HANDLE, "notice_kill");
		deliverNotice(world, noticeTurn, early.agentSpawnId);
		stop(world, "kill");
		const next = addTurn(world, CAPTAIN_HANDLE, "next_kill");
		const attached = attach(world, next);
		if (attached.kind !== "attached") throw new Error("summary not attached");
		const text = summaryText(world, attached.item_id);
		expect(text).toContain("Kill");
		expect(text).toContain(early.agentSpawnId);
		expect(text).toContain("Task early_kill");
		expect(text).toContain("RESULT-KILL-TEXT");
		terminalizeTurn(world.db, { turn_id: next, status: "completed", terminal_at: world.tick() });
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
	});

});
