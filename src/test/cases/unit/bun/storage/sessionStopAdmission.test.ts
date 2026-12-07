import { describe, expect, it } from "vitest";

import {
	applyQueuedCommand,
	completeSessionKillInTx,
	deliverFlowRunTerminalAsCaptainInput,
	deliverFlowRunTerminalsIntoCaptainTurn,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	submitCommand,
	terminalizeTurn,
} from "../../../../../storage";
import { sessionExecutionAdmissionRejection } from "../../../../../storage/sessions/sessionExecutionControl";
import type { CommandRequest } from "../../../../../storage/commands/commandTypes";
import {
	attachStopSummaryInTx,
	countNoticesAwaitingNextMessageSync,
	readSessionKillInProgressSync,
	submitSessionStop,
} from "../../../../../storage/sessions/sessionStopFactOwner";
import {
	addTeammate,
	addTurn,
	endChild,
	endShell,
	finishTurn,
	spawnNotifyChild,
	CAPTAIN_HANDLE,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedShellNotice } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { openStopWorld, pauseSession, STOP_CLOCK } from "../../../../support/fixtures/storage/sessionStopFixture";

// Storage half: a Kill that is under way holds off every new start; the notice scans
// obey it; the summary goes in before a notice reaches a Turn. Clock: 2030-01-01.

let counter = 0;
function act(world: IdleWorld, kind: "stop" | "kill") {
	const result = submitSessionStop(world.db, { kind, client_command_id: `admission_${kind}_${(counter += 1)}`, requested_by: { kind: "user" }, now: world.tick() });
	if (result.kind !== "applied") throw new Error(`expected an applied ${kind}: ${JSON.stringify(result)}`);
	return result.action;
}
const finishKill = (world: IdleWorld, stopActionId: string) => world.db.transaction((tx) => completeSessionKillInTx(tx, stopActionId, world.tick()));
const admission = (world: IdleWorld, request: CommandRequest) => world.db.transaction((tx) => sessionExecutionAdmissionRejection(tx, request));

const STARTS: CommandRequest[] = [
	{ client_command_id: "start_run", command_type: "graph.run", graph_id: "graph_x" },
	{ client_command_id: "start_restart", command_type: "flow.restart", flow_run_id: "flow_main" },
	{ client_command_id: "start_retry", command_type: "turn.retry_interrupted", conversation_id: "conversation_captain", turn_id: "turn_x" },
];

describe("a Kill that is under way holds off new starts", () => {
	it("rejects Run, Restart and retry with session_kill_in_progress", async () => {
		const { world } = await openStopWorld();
		const kill = act(world, "kill");
		expect(readSessionKillInProgressSync(world.db)?.stop_action_id).toBe(kill.stop_action_id);
		for (const request of STARTS) {
			expect(admission(world, request), request.command_type).toMatchObject({ code: "session_kill_in_progress" });
		}
		// Not a start: a plain message, a pause and a Stop of a Turn go on as before.
		expect(admission(world, { client_command_id: "plain", command_type: "captain.send_message", conversation_id: "conversation_captain", input: { text: "hi" } })).toBeUndefined();
	});

	it("lets the same starts in once the cleanup wrote its completion step, and a Stop never holds them off", async () => {
		const stopWorld = await openStopWorld();
		act(stopWorld.world, "stop");
		for (const request of STARTS) expect(admission(stopWorld.world, request), request.command_type).toBeUndefined();

		const { world } = await openStopWorld();
		const kill = act(world, "kill");
		expect(finishKill(world, kill.stop_action_id)).toBe("completed");
		expect(readSessionKillInProgressSync(world.db)).toBeNull();
		for (const request of STARTS) expect(admission(world, request), request.command_type).toBeUndefined();
	});

	it("rejects a Run through the real submit with the same code and writes no command", async () => {
		const { world } = await openStopWorld();
		const kill = act(world, "kill");
		const before = (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n;
		const result = submitCommand(world.db, { client_command_id: "run_during_kill", command_type: "graph.run", graph_id: "graph_flow_main", now: world.tick() });
		expect(result).toMatchObject({ kind: "rejected", code: "session_kill_in_progress" });
		expect((world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n).toBe(before);
		finishKill(world, kill.stop_action_id);
	});

	it("leaves a Session pause alone: a paused Session stays paused after a Kill and still answers session_execution_paused", async () => {
		const { world } = await openStopWorld();
		pauseSession(world);
		const kill = act(world, "kill");
		expect(kill.session_paused).toBe(true);
		finishKill(world, kill.stop_action_id);
		const state = world.db.sqlite.prepare("SELECT command_type FROM commands WHERE queue_scope='session:execution-control' AND status='applied' ORDER BY queue_seq DESC LIMIT 1").get();
		expect(state).toEqual({ command_type: "session.pause" });
		expect(admission(world, STARTS[0] as CommandRequest)).toMatchObject({ code: "session_execution_paused" });
	});

	it("keeps a message sent while the Kill is under way queued, and starts it once the Kill is complete", async () => {
		const { world } = await openStopWorld();
		const kill = act(world, "kill");
		// The Captain queue was empty, so the Kill wrote no hold: only the Kill itself keeps the message from starting.
		const sent = submitCommand(world.db, {
			client_command_id: "client_after_kill", command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: "after the kill" }, server_ids: { command_id: "command_after_kill", input_item_id: "item_after_kill" }, now: world.tick(),
		});
		if (sent.kind !== "accepted") throw new Error("message not accepted");
		const held = applyQueuedCommand(world.db, "command_after_kill", { turn_id: "turn_after_kill" }, world.tick());
		expect(held.status).toBe("queued");
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE turn_id='turn_after_kill'").get()).toEqual({ n: 0 });
		finishKill(world, kill.stop_action_id);
		const started = applyQueuedCommand(world.db, "command_after_kill", { turn_id: "turn_after_kill" }, world.tick());
		expect(started.status).toBe("applied");
	});
});

describe("the notice scans obey a Kill that is under way", () => {
	/** Bob is nobody's receiver: he was not running anything, so the Kill's own deferral does not cover him. */
	async function bobWithOwedNotices() {
		const sw = await openStopWorld();
		const { world } = sw;
		const bob = addTeammate(world, "bob");
		const ended = endedShellNotice(world, bob, "bob_shell");
		const turn = addTurn(world, bob, "bob_spawner");
		const nimbling = spawnNotifyChild(world, bob, turn, "bob_nimbling");
		endChild(world, nimbling.childTurnId, "completed");
		finishTurn(world, turn, bob.conversationId);
		return { sw, world, bob, ended, nimbling };
	}

	it("queue no notice Turn for a Conversation the Kill did not touch until the Kill is complete", async () => {
		const { sw, world, ended, nimbling } = await bobWithOwedNotices();
		void sw;
		// Before the Kill: both are owed and eligible.
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)).toEqual([ended.noticeId]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		const kill = act(world, "kill");
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate")).toEqual([]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain")).toEqual([]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain")).toEqual([]);
		finishKill(world, kill.stop_action_id);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)).toEqual([ended.noticeId]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});

	it("does not queue a Flow end for Captain, even with Captain's Conversation not deferred, until the Kill is complete", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		// A Flow that ended before the Kill, with Captain idle: a plain Flow end is queued as Captain's own notice Turn.
		const kill = act(world, "kill");
		// The Kill itself cancelled flow_main; Captain is a receiver and so deferred anyway. Make the Kill the only reason:
		// the summary reaches Captain, the Turn that carried it ends, and the Kill is still under way.
		const next = addTurn(world, CAPTAIN_HANDLE, "captain_after_kill_flow");
		world.db.transaction((tx) => attachStopSummaryInTx(tx, next, world.tick()));
		terminalizeTurn(world.db, { turn_id: next, status: "completed", terminal_at: world.tick() });
		const render = () => "Flow flow_main ended.";
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: sw.flowRunId, render, now: world.tick() })).toEqual({ kind: "skipped", reason: "kill_in_progress" });
		finishKill(world, kill.stop_action_id);
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: sw.flowRunId, render, now: world.tick() }).kind).toBe("queued");
	});
});

describe("a notice does not reach a Turn before the summary", () => {
	it("holds a Flow end back from a Captain Turn the summary has not reached, then gives it after the summary Item", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		const action = act(world, "stop");
		const next = addTurn(world, CAPTAIN_HANDLE, "captain_in_turn");
		const render = () => "Flow flow_main ended.";
		// Not attached yet: the Conversation is still held back, so nothing joins the Turn.
		expect(deliverFlowRunTerminalsIntoCaptainTurn(world.db, { turn_id: next, render, at: world.tick() })).toEqual([]);
		const attached = world.db.transaction((tx) => attachStopSummaryInTx(tx, next, world.tick()));
		if (attached.kind !== "attached") throw new Error("summary not attached");
		expect(attached.stop_action_ids).toEqual([action.stop_action_id]);
		expect(deliverFlowRunTerminalsIntoCaptainTurn(world.db, { turn_id: next, render, at: world.tick() })).toEqual([sw.flowRunId]);
		const items = world.db.sqlite.prepare("SELECT item_id, json_extract(json_body,'$.kind') AS kind, text_body FROM conversation_items WHERE producer_turn_id=? ORDER BY item_ordinal").all(next) as Array<{ item_id: string; kind: string | null; text_body: string | null }>;
		expect(items.map((item) => item.kind ?? item.text_body)).toEqual(["session_stop_summary", "Flow flow_main ended."]);
	});

	it("gives a Turn the result of a Nimbling it started after the Stop at once: only what existed before the Stop waits for the summary", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		act(world, "stop");
		const next = addTurn(world, CAPTAIN_HANDLE, "captain_own_spawn");
		const nimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, next, "next_nimbling");
		endChild(world, nimbling.childTurnId, "completed");
		// This Nimbling began after the Stop, so the Stop does not hold its result back.
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, next).map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		// The Nimbling the Stop ended was started by an earlier Turn: it waits for the summary (the queue scan sees nothing yet).
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain").map((notice) => notice.agent_spawn_id)).not.toContain(sw.captainNimbling.agentSpawnId);
	});
});

describe("the number of notices waiting for the next message", () => {
	it("counts what is owed to the held-back Conversations and falls to zero once the summary reached them", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		expect(countNoticesAwaitingNextMessageSync(world.db)).toEqual({ total: 0, conversations: {} });
		act(world, "stop");
		endShell(world, sw.captainShell.processRef);
		endShell(world, sw.adaShell.processRef);
		const counts = countNoticesAwaitingNextMessageSync(world.db);
		// Captain: its command's end and the cancelled Flow (the Nimbling the Stop ended is told in the summary, not counted); Ada: her command's end.
		expect(counts.conversations).toEqual({ conversation_captain: 2, [sw.ada.conversationId]: 1 });
		expect(counts.total).toBe(3);
		const next = addTurn(world, sw.ada, "ada_after_stop");
		world.db.transaction((tx) => attachStopSummaryInTx(tx, next, world.tick()));
		expect(countNoticesAwaitingNextMessageSync(world.db).conversations).toEqual({ conversation_captain: 2 });
	});
});

void STOP_CLOCK;
