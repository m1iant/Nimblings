import { describe, expect, it } from "vitest";

import {
	deliverFlowRunTerminalAsCaptainInput,
	deliverFlowRunTerminalsIntoCaptainTurn,
	readTeammateBusyReasonsSync,
	readUndeliveredAgentSpawnNoticesForTurnSync,
	readUndeliveredAgentSpawnNoticesForQueueSync,
	readUndeliveredRuntimeNoticesForQueueSync,
	recordDueRemindersFiredSync,
} from "../../../../../storage";
import { countHeldBackFlowRunTerminalsSync } from "../../../../../storage/notices/captainFlowTerminalDeliveryFactOwner";
import { countNoticesAwaitingNextMessageSync, submitSessionStop } from "../../../../../storage/sessions/sessionStopFactOwner";
import {
	addTurn,
	endChild,
	endShell,
	finishTurn,
	shellExitNoticeId,
	CAPTAIN_HANDLE,
	spawnNotifyChild,
	startAsyncShell,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { openStopWorld, scheduleReminder } from "../../../../support/fixtures/storage/sessionStopFixture";

// A Stop or Kill holds back only what already existed when it was pressed.
// What began after it (a Flow the person started on the page, a command or a Nimbling of a Turn that began after it) is told as usual;
// a reminder established later is also told as usual. The Conversation's summary has not reached it in any of these tests.
// Clock: 2030-01-01 (one second per fact), so nothing depends on the real time.

const noHost = { heldProcessRefs: new Set<string>() };
let counter = 0;
function stop(world: IdleWorld, kind: "stop" | "kill" = "stop") {
	const result = submitSessionStop(world.db, { kind, client_command_id: `source_${kind}_${(counter += 1)}`, requested_by: { kind: "user" }, now: world.tick() });
	if (result.kind !== "applied") throw new Error(`expected an applied ${kind}: ${JSON.stringify(result)}`);
	return result.action;
}
const render = (flowRun: { flow_run_id: string }) => `Flow ${flowRun.flow_run_id} ended.`;

describe("what a Stop holds back is what existed before it", () => {
	it("tells Captain the end of a Flow that began after the Stop (the person pressed Run), and still holds back the ones from before", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		endedFlow(world, "flow_after_stop");
		// The Flow of before the Stop (cancelled by it) waits for Captain's next message; the new one does not.
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: sw.flowRunId, render, now: world.tick() })).toEqual({ kind: "skipped", reason: "deferred" });
		expect(countHeldBackFlowRunTerminalsSync(world.db)).toEqual({ conversation_id: "conversation_captain", count: 1 });
		expect(deliverFlowRunTerminalAsCaptainInput(world.db, { flow_run_id: "flow_after_stop", render, now: world.tick() }).kind).toBe("queued");
	});

	it("hands a running Captain Turn the end of the new Flow only, before the summary arrived", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		endedFlow(world, "flow_after_stop");
		const turn = addTurn(world, CAPTAIN_HANDLE, "captain_after_stop");
		expect(deliverFlowRunTerminalsIntoCaptainTurn(world.db, { turn_id: turn, render, at: world.tick() })).toEqual(["flow_after_stop"]);
	});

	it("queues the exit notice of a command a Turn started after the Stop, and holds back the one of a command from before", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		const after = addTurn(world, CAPTAIN_HANDLE, "captain_after_stop");
		const shell = startAsyncShell(world, after, "after_shell");
		const noticeId = shellExitNoticeId(shell.toolInvocationId);
		finishTurn(world, after, CAPTAIN_HANDLE.conversationId);
		endShell(world, sw.captainShell.processRef);
		endShell(world, shell.processRef);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").map((notice) => notice.notice_id)).toEqual([noticeId]);
	});

	it("queues the result of a Nimbling a Turn started after the Stop, and holds back the one of the Nimbling the Stop ended", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		const after = addTurn(world, CAPTAIN_HANDLE, "captain_after_stop");
		const nimbling = spawnNotifyChild(world, CAPTAIN_HANDLE, after, "after_nimbling");
		endChild(world, nimbling.childTurnId);
		finishTurn(world, after, CAPTAIN_HANDLE.conversationId);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "captain").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
	});

	it("holds back the old reminder, but tells the one established after the Stop", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		const after = addTurn(world, CAPTAIN_HANDLE, "captain_after_stop");
		const reminder = scheduleReminder(world, after, "after_reminder", 1);
		finishTurn(world, after, CAPTAIN_HANDLE.conversationId);
		expect(recordDueRemindersFiredSync(world.db, "2030-02-01T00:00:00.000Z")).toContain(reminder);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "captain").filter((notice) => notice.source_kind === "reminder").map((notice) => notice.reminder_id)).toEqual([reminder]);
	});

	it("reads the same sources in every reader: a Teammate's idle check, the queue scans and the page's count agree", async () => {
		const sw = await openStopWorld();
		const { world } = sw;
		stop(world);
		// Before: Ada's Stopped Turn started a command and a Nimbling; both end now. After: a new Turn of hers starts the same things.
		endShell(world, sw.adaShell.processRef);
		const adaAfter = addTurn(world, sw.ada, "ada_after_stop");
		const shell = startAsyncShell(world, adaAfter, "ada_after_shell");
		const shellNotice = shellExitNoticeId(shell.toolInvocationId);
		const nimbling = spawnNotifyChild(world, sw.ada, adaAfter, "ada_after_nimbling");
		endChild(world, nimbling.childTurnId);
		endShell(world, shell.processRef);
		// The running Turn reads its own Nimbling's result.
		expect(readUndeliveredAgentSpawnNoticesForTurnSync(world.db, adaAfter).map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		finishTurn(world, adaAfter, sw.ada.conversationId);
		expect(readUndeliveredRuntimeNoticesForQueueSync(world.db, "teammate").map((notice) => notice.notice_id)).toEqual([shellNotice]);
		expect(readUndeliveredAgentSpawnNoticesForQueueSync(world.db, "teammate").map((notice) => notice.agent_spawn_id)).toEqual([nimbling.agentSpawnId]);
		const reasons = readTeammateBusyReasonsSync(world.db, ["ada"], noHost).get("ada") ?? [];
		expect(reasons.map((reason) => `${reason.kind}:${reason.object_id}`).sort()).toEqual([`notice_owed:${nimbling.agentSpawnId}`, `notice_owed:${shellNotice}`].sort());
		// The page counts only what is held back: of Ada's, the one command of before the Stop (not the two that began after it).
		expect(countNoticesAwaitingNextMessageSync(world.db).conversations[sw.ada.conversationId]).toBe(1);
	});
});
