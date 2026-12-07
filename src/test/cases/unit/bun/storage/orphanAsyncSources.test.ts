import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { describe, expect, it } from "vitest";

import {
	deliverFlowRunTerminalAsCaptainInput,
	listOrphanAsyncSources,
	readCommandQueueStateSync,
	readSessionKillInProgressSync,
	recoverSessionStartup,
	submitQueueManagementCommand,
	submitSessionStop,
	type OrphanAsyncHostFacts,
	type OrphanAsyncSource,
} from "../../../../../storage";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { addTeammate, addTurn, endShell, openIdleWorld, CAPTAIN_HANDLE, startAsyncShell } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { hostFactsAfterStartup } from "../../../../support/fixtures/storage/orphanAsyncFacts";
import { openStopWorld, pauseSession, type StopWorld } from "../../../../support/fixtures/storage/sessionStopFixture";

// The startup self-check (cleanup step S5a): after the host finished its startup it lists the async sources that no one holds any
// more. Read only: it returns a list for the log and writes nothing. Only a source that physically lost its owner is listed:
//  - a background command with no end fact whose process the host does not hold;
//  - a background Nimbling Turn still queued or running that nobody has admitted and recovery did not hand back;
//  - a Flow the scheduler would run (queued, running, waiting for an Agent) while the scheduler does not run and recovery did not hand it back;
//  - a reminder with no outcome while the host's timer is not armed;
//  - a Flow end Captain is owed with nothing that explains why it was not told (no running Captain Turn, no waiting graph.run, no Stop
//    summary ahead of it, no Kill under way) after the startup deliveries ran.
// The Session clock is 2030-01-01 (the fixtures), so nothing depends on the real time.

const kinds = (list: OrphanAsyncSource[]) => list.map((source) => `${source.kind}:${source.id}`).sort();
const list = (sw: StopWorld, host: OrphanAsyncHostFacts) => listOrphanAsyncSources(sw.world.db, host);

/** Everything the busy Session's host would hold after its startup. */
function allHeld(sw: StopWorld, over: Partial<OrphanAsyncHostFacts> = {}): OrphanAsyncHostFacts {
	return hostFactsAfterStartup(undefined, {
		heldProcessRefs: new Set([sw.captainShell.processRef, sw.adaShell.processRef]),
		holdsChildTurn: (turnId) => turnId === sw.captainNimbling.childTurnId,
		...over,
	});
}

describe("a source that lost its owner is listed", () => {
	it("a background command with no end fact that the host does not hold (a crashed host left it)", async () => {
		const sw = await openStopWorld();
		expect(kinds(list(sw, allHeld(sw, { heldProcessRefs: new Set([sw.adaShell.processRef]) })))).toEqual([`background_command:${sw.captainShell.processRef}`]);
		expect(kinds(list(sw, allHeld(sw, { heldProcessRefs: new Set() })))).toEqual([`background_command:${sw.adaShell.processRef}`, `background_command:${sw.captainShell.processRef}`]);
	});

	it("a background Nimbling Turn that is running and that nobody admitted or got back from recovery", async () => {
		const sw = await openStopWorld();
		expect(kinds(list(sw, allHeld(sw, { holdsChildTurn: () => false })))).toEqual([`background_agent_turn:${sw.captainNimbling.childTurnId}`]);
	});

	it("a Flow nobody schedules: queued or running, the scheduler not running, recovery did not hand it back", async () => {
		const sw = await openStopWorld();
		expect(kinds(list(sw, allHeld(sw, { flowSchedulerRunning: false })))).toEqual([`flow_run:${sw.flowRunId}`]);
	});

	it("a reminder with no outcome while the host's timer is not armed", async () => {
		const sw = await openStopWorld();
		expect(kinds(list(sw, allHeld(sw, { reminderTimerArmed: false })))).toEqual([`reminder:${sw.reminderId}`]);
	});

	it("a Flow end Captain is owed after the startup deliveries, with nothing that explains it", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		endedFlow(world, "flow_done");
		expect(kinds(listOrphanAsyncSources(world.db, hostFactsAfterStartup()))).toEqual(["flow_end_notice:flow_done"]);
	});

	it("every kind at once, each named by its own id, and the call writes nothing", async () => {
		const sw = await openStopWorld();
		const before = JSON.stringify(sw.world.db.sqlite.prepare("SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM operations WHERE operation_status IN ('starting','running')) AS open_ops, (SELECT COUNT(*) FROM reminders WHERE outcome IS NOT NULL) AS outcomes").get());
		const found = list(sw, hostFactsAfterStartup(undefined, { flowSchedulerRunning: false, reminderTimerArmed: false }));
		expect(kinds(found)).toEqual([
			`background_agent_turn:${sw.captainNimbling.childTurnId}`,
			`background_command:${sw.adaShell.processRef}`,
			`background_command:${sw.captainShell.processRef}`,
			`flow_run:${sw.flowRunId}`,
			`reminder:${sw.reminderId}`,
		]);
		for (const source of found) expect(source.reason.length).toBeGreaterThan(10);
		expect(JSON.stringify(sw.world.db.sqlite.prepare("SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM operations WHERE operation_status IN ('starting','running')) AS open_ops, (SELECT COUNT(*) FROM reminders WHERE outcome IS NOT NULL) AS outcomes").get())).toBe(before);
	});

	it("a command or a Turn that began after this host started belongs to this host and is not an older host's leftover", async () => {
		const sw = await openStopWorld();
		const host = allHeld(sw, { heldProcessRefs: new Set(), holdsChildTurn: () => false });
		// The fixtures are written in 2030; a host that started in 2029 made them itself.
		expect(list(sw, { ...host, hostStartedAtMs: Date.parse("2029-01-01T00:00:00.000Z") })).toEqual([]);
		expect(kinds(list(sw, { ...host, hostStartedAtMs: Date.parse("2031-01-01T00:00:00.000Z") }))).toHaveLength(3);
	});
});

describe("a source that is not lost is never listed", () => {
	it("everything the host holds: the processes, the child Turn, the scheduler and the timer", async () => {
		const sw = await openStopWorld();
		expect(list(sw, allHeld(sw))).toEqual([]);
	});

	it("work that recovery handed back is waiting to be taken over, held or not yet", async () => {
		const sw = await openStopWorld();
		const host = hostFactsAfterStartup({ agentTurnIds: [sw.captainNimbling.childTurnId], flowRunIds: [sw.flowRunId] }, {
			heldProcessRefs: new Set([sw.captainShell.processRef, sw.adaShell.processRef]), flowSchedulerRunning: false,
		});
		expect(list(sw, host)).toEqual([]);
	});

	it("before the startup deliveries finish nothing is judged: lazy startup, or the time between recovery and the settlement", async () => {
		const sw = await openStopWorld();
		const nothing = hostFactsAfterStartup(undefined, { phase: "recovered", flowSchedulerRunning: false, reminderTimerArmed: false });
		expect(list(sw, nothing)).toEqual([]);
		const idle = await openIdleWorld("2030-01-01T00:00:00.000Z");
		endedFlow(idle, "flow_done");
		expect(listOrphanAsyncSources(idle.db, nothing)).toEqual([]);
	});

	it("a Settings Apply (the same host with a new context) hands its processes, timers and Turns over: the held facts of the old context still count", async () => {
		const sw = await openStopWorld();
		const carried = allHeld(sw);
		expect(list(sw, carried)).toEqual([]);
		// Had the new context dropped what the old one held, the self-check would call those commands lost.
		expect(kinds(list(sw, { ...carried, heldProcessRefs: new Set() }))).toEqual([`background_command:${sw.adaShell.processRef}`, `background_command:${sw.captainShell.processRef}`]);
	});

	it("the Session is paused: nothing is lost, the host still holds all of it", async () => {
		const sw = await openStopWorld();
		pauseSession(sw.world);
		expect(list(sw, allHeld(sw))).toEqual([]);
	});

	it("a Kill under way fences the reminders' timer: an unarmed timer is not a loss", async () => {
		const sw = await openStopWorld();
		const result = submitSessionStop(sw.world.db, { kind: "kill", client_command_id: "kill_fence", requested_by: { kind: "user" }, now: sw.world.tick() });
		expect(result.kind).toBe("applied");
		expect(list(sw, allHeld(sw, { reminderTimerArmed: false }))).toEqual([]);
	});

	it("a command that ended and whose notice is still owed is an owed notice, not a lost command", async () => {
		const sw = await openStopWorld();
		endShell(sw.world, sw.captainShell.processRef);
		expect(list(sw, allHeld(sw, { heldProcessRefs: new Set([sw.adaShell.processRef]) }))).toEqual([]);
	});

	it("a reminder that came due and has no delivery yet is an owed notice: once fired it is not listed", async () => {
		const sw = await openStopWorld();
		sw.world.db.sqlite.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=?").run("2030-01-02T00:00:00.000Z", sw.reminderId);
		expect(list(sw, allHeld(sw, { reminderTimerArmed: false }))).toEqual([]);
	});
});

describe("a Flow end that Captain is owed", () => {
	it("is not lost while Captain's Turn is running: that Turn reads it before its next request", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		addTurn(world, CAPTAIN_HANDLE, "captain_busy");
		endedFlow(world, "flow_done");
		expect(listOrphanAsyncSources(world.db, hostFactsAfterStartup())).toEqual([]);
	});

	it("is not lost under a Pause or a Queue Hold: it was queued as a Captain input and its delivery row is written", async () => {
		const paused = await openIdleWorld("2030-01-01T00:00:00.000Z");
		endedFlow(paused, "flow_done");
		pauseSession(paused);
		expect(deliverFlowRunTerminalAsCaptainInput(paused.db, { flow_run_id: "flow_done", render: () => "The Flow ended." })).toMatchObject({ kind: "queued" });
		expect(listOrphanAsyncSources(paused.db, hostFactsAfterStartup())).toEqual([]);

		const held = await openIdleWorld("2030-01-01T00:00:00.000Z");
		endedFlow(held, "flow_done");
		const scope = "conversation:conversation_captain";
		expect(submitQueueManagementCommand(held.db, {
			command_type: "queue.hold", client_command_id: "hold_captain", queue_scope: scope, now: held.tick(),
			expected_snapshot_event_seq: readCommandQueueStateSync(held.db, scope).snapshot_event_seq,
		} as never)).toMatchObject({ kind: "accepted" });
		expect(deliverFlowRunTerminalAsCaptainInput(held.db, { flow_run_id: "flow_done", render: () => "The Flow ended." })).toMatchObject({ kind: "queued" });
		expect(listOrphanAsyncSources(held.db, hostFactsAfterStartup())).toEqual([]);
	});

	it("is not lost while a Kill is under way: that Kill holds every new start, a notice Turn included", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		endedFlow(world, "flow_done");
		// Something for the Kill to stop (a Teammate's background command), so that the Kill is recorded and stays under way.
		const shell = startAsyncShell(world, addTurn(world, addTeammate(world, "ada"), "ada_chat"), "ada_bg_shell");
		expect(submitSessionStop(world.db, { kind: "kill", client_command_id: "kill_hold", requested_by: { kind: "user" }, now: world.tick() }).kind).toBe("applied");
		expect(readSessionKillInProgressSync(world.db)).not.toBeNull();
		expect(listOrphanAsyncSources(world.db, hostFactsAfterStartup(undefined, { heldProcessRefs: new Set([shell.processRef]) }))).toEqual([]);
	});
});

describe("the legal state between the recovery transaction and the startup settlement", () => {
	it("after the recovery a restarted host that holds nothing yet lists nothing once the lists recovery returned are counted", async () => {
		const sw = await openStopWorld({ runtimeStarted: true });
		sw.world.db = await reopenTempSessionDb(sw.world.db);
		prepareSessionRuntimeStartup(sw.world.db, "2030-06-01T00:00:00.000Z");
		const recovery = recoverSessionStartup({ db: sw.world.db, now: () => "2030-06-01T00:00:00.000Z" });
		// plan-4 §1: sampled chats and background rounds are interrupted; only explicit user action opens new work.
		expect(recovery.agentTurnIds).toEqual([]);
		for (const id of ["turn_ada_chat", sw.captainNimbling.childTurnId])
			expect(sw.world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(id)).toEqual({ status: "interrupted" });
		expect(listOrphanAsyncSources(sw.world.db, hostFactsAfterStartup(recovery))).toEqual([]);
		expect(listOrphanAsyncSources(sw.world.db, hostFactsAfterStartup(recovery, { phase: "recovered", reminderTimerArmed: false, flowSchedulerRunning: false }))).toEqual([]);
	});

	it("without the recovery the same leftovers are listed: the check is what tells them apart", async () => {
		const sw = await openStopWorld();
		sw.world.db = await reopenTempSessionDb(sw.world.db);
		expect(kinds(listOrphanAsyncSources(sw.world.db, hostFactsAfterStartup(undefined, { flowSchedulerRunning: false })))).toEqual([
			`background_agent_turn:${sw.captainNimbling.childTurnId}`,
			`background_command:${sw.adaShell.processRef}`,
			`background_command:${sw.captainShell.processRef}`,
			`flow_run:${sw.flowRunId}`,
		]);
	});
});
