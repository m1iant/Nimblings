import { afterEach, describe, expect, it, vi } from "vitest";

import { postSessionKillRetryRoute, postSessionStopRoute } from "../../../../../server";
import { teammateIdleRuntimeOf, readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import { checkCaptainReminders, isCaptainReminderTimerArmed } from "../../../../../server/runtime/reminderWatch";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import { shellStopFacts } from "../../../../../execution";
import { addTurn, finishTurn, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { countNoticesAwaitingNextMessageSync, readShellProcessEndConfirmationSync, readSessionKillInProgressSync, submitCommand } from "../../../../../storage";
import {
	killBody,
	openKillHarness,
	stepResults,
	until,
	type KillHarness,
} from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { all, interruptedFlowWithFailedNode, one, scheduleReminder, reminderOutcomes } from "../../../../support/fixtures/storage/sessionStopFixture";

// The physical cleanup of a Session
// Kill. The Session facts are real rows; only the host is controllable (which Turns still run in memory, which commands it holds, how
// a stop of a command ends). Clock: 2030-01-01 (the cleanup stamps with the Session's clock).

let current: KillHarness | undefined;
afterEach(() => { current?.dispose(); current = undefined; });
async function harness(): Promise<KillHarness> { current = await openKillHarness(); return current; }

const kill = (h: KillHarness, id = "kill_one") => postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "kill" }, killBody(id));
const retry = (h: KillHarness) => postSessionKillRetryRoute(h.context, { sessionId: h.context.sessionId, stopActionId: h.killAction().stop_action_id }, { client_command_id: "retry", payload: { requested_by: { actor_id: "actor_captain" } } });
const count = (h: KillHarness, table: string) => (one(h.world, `SELECT COUNT(*) AS n FROM ${table}`) as { n: number }).n;
const phase = (h: KillHarness) => h.killAction().phase;

describe("Session Kill cleanup: the normal run (K1)", () => {
	it("stops the running Agents, kills both commands, removes the reminder, then completes, in that order", async () => {
		const h = await harness();
		await kill(h);
		await h.settle();
		const action = h.killAction();
		expect(action.phase).toBe("completed");
		const keys = action.steps.map((step) => step.step_key);
		const processSteps = keys.filter((key) => key.startsWith("process:"));
		const turnSteps = keys.filter((key) => key.startsWith("turn:"));
		expect(turnSteps.sort()).toEqual(action.scope.turn_ids.map((id) => `turn:${id}`).sort());
		expect(processSteps.sort()).toEqual([`process:${h.sw.adaShell.processRef}`, `process:${h.sw.captainShell.processRef}`].sort());
		// Turns first, then commands, then the reminders, then the completion.
		const lastTurn = Math.max(...turnSteps.map((key) => keys.indexOf(key)));
		const firstProcess = Math.min(...processSteps.map((key) => keys.indexOf(key)));
		expect(lastTurn).toBeLessThan(firstProcess);
		expect(keys.slice(-2)).toEqual(["reminders", "complete"]);
		expect(keys.indexOf("reminders")).toBeGreaterThan(Math.max(...processSteps.map((key) => keys.indexOf(key))));
		const results = stepResults(action);
		// The Turns the host still ran in memory are done; the rest were not running.
		expect(results[`turn:${h.sw.captainTurn}`]).toBe("done");
		expect(results[`turn:${h.sw.adaTurn}`]).toBe("done");
		expect(results[`turn:${h.sw.captainNimbling.childTurnId}`]).toBe("done");
		for (const turnId of action.scope.turn_ids)
			if (![h.sw.captainTurn, h.sw.adaTurn, h.sw.captainNimbling.childTurnId].includes(turnId)) expect(results[`turn:${turnId}`]).toBe("not_running");
		expect(results[`process:${h.sw.captainShell.processRef}`]).toBe("done");
		expect(results[`process:${h.sw.adaShell.processRef}`]).toBe("done");
		expect(action.steps.find((step) => step.step_key === "reminders")).toMatchObject({ result: "done", detail: { cancelled: 1, already_decided: 0 } });
		// The reminder is cancelled by this Kill, once.
		expect(reminderOutcomes(h.world)).toEqual([{ reminder_id: h.sw.reminderId, outcome: "cancelled", cancelled_by_turn_id: null, cancelled_by_stop_action_id: action.stop_action_id }]);
		// Each command was asked to stop with the Kill's reason, and its end is on record so a later restart does not read it as unknown.
		expect(h.log.filter((entry) => entry.startsWith("stop:")).sort()).toEqual([`stop:${h.sw.adaShell.processRef}:session_kill`, `stop:${h.sw.captainShell.processRef}:session_kill`]);
		for (const ref of [h.sw.captainShell.processRef, h.sw.adaShell.processRef])
			expect(readShellProcessEndConfirmationSync(h.world.db, ref)).toMatchObject({ confirmed_by: "system" });
		expect(readSessionKillInProgressSync(h.world.db)).toBeNull();
	});

	it("tells every Agent to stop before it asks the host for the first command, and starts no Turn and no notice while it works", async () => {
		const h = await harness();
		const turnsBefore = count(h, "turns");
		const commandsBefore = count(h, "commands");
		const deliveriesBefore = count(h, "captain_runtime_notice_deliveries") + count(h, "agent_spawn_deliveries");
		await kill(h);
		await h.settle();
		const firstStop = h.log.findIndex((entry) => entry.startsWith("stop:"));
		const lastAbort = h.log.map((entry, index) => (entry.startsWith("abort_") ? index : -1)).reduce((a, b) => Math.max(a, b), -1);
		expect(firstStop).toBeGreaterThan(-1);
		expect(lastAbort).toBeLessThan(firstStop);
		expect(count(h, "turns")).toBe(turnsBefore);
		expect(count(h, "commands")).toBe(commandsBefore);
		expect(count(h, "captain_runtime_notice_deliveries") + count(h, "agent_spawn_deliveries")).toBe(deliveriesBefore);
		// No Turn the Kill ended came back.
		expect(all(h.world, "SELECT status FROM turns WHERE status IN ('queued','running')")).toEqual([]);
	});

	it("holds off a Run and a queued message until the completion step is written, and lets them in at once after", async () => {
		const h = await harness();
		const release = h.gate(h.sw.captainShell.processRef);
		await kill(h);
		await until(() => h.log.some((entry) => entry.startsWith("stop:")), "the first command's stop");
		expect(phase(h)).toBe("recorded");
		const during = submitCommand(h.world.db, { client_command_id: "run_during", command_type: "graph.run", graph_id: "graph_flow_main", now: h.world.tick() });
		expect(during).toMatchObject({ kind: "rejected", code: "session_kill_in_progress" });
		expect(h.log).not.toContain("kick:root");
		release();
		await h.settle();
		expect(phase(h)).toBe("completed");
		const after = submitCommand(h.world.db, { client_command_id: "run_after", command_type: "graph.run", graph_id: "graph_flow_main", now: h.world.tick() });
		expect(after.kind).not.toBe("rejected");
	});

	it("writes the completion first and only then kicks the Captain queue, the Agents' queues and the notice and reminder scans", async () => {
		const h = await harness();
		const release = h.gate(h.sw.adaShell.processRef);
		await kill(h);
		await until(() => h.log.some((entry) => entry.includes(h.sw.adaShell.processRef)), "the stop of the gated command");
		// Under way: nobody was kicked yet, because the entries would only answer empty.
		expect(h.log.filter((entry) => entry.startsWith("kick:"))).toEqual([]);
		release();
		await h.settle();
		expect(h.log.filter((entry) => entry.startsWith("kick:")).sort()).toEqual(expect.arrayContaining(["kick:agents", "kick:root"]));
		// The kicks came after the completion: by then the Kill was no longer in progress.
		expect(readSessionKillInProgressSync(h.world.db)).toBeNull();
	});

	it("really continues work after the Kill: a message sent during the Kill is handed out, and a reminder that came due is fired", async () => {
		const h = await harness();
		const release = h.gate(h.sw.captainShell.processRef);
		await kill(h);
		await until(() => h.log.some((entry) => entry.startsWith("stop:")), "the first stop");
		const sent = submitCommand(h.world.db, {
			client_command_id: "client_during_kill", command_type: "captain.send_message", conversation_id: "conversation_captain",
			input: { text: "sent during the kill" }, server_ids: { command_id: "command_during_kill", input_item_id: "item_during_kill" }, now: h.world.tick(),
		});
		expect(sent.kind).toBe("accepted");
		expect(one(h.world, "SELECT status FROM commands WHERE command_id='command_during_kill'")).toEqual({ status: "queued" });
		// A reminder that is already due while the Kill is under way is not fired by the timer (the Kill fences it)...
		const lateTurn = addTurn(h.world, CAPTAIN_HANDLE, "late_captain");
		const lateReminder = scheduleReminder(h.world, lateTurn, "late_reminder", 1);
		expect(checkCaptainReminders(h.context)).toEqual([]);
		expect(reminderOutcomes(h.world).map((row) => row.reminder_id)).not.toContain(lateReminder);
		release();
		await h.settle();
		// The Captain queue's own dispatcher was told, and the command is no longer held by the Kill (a real dispatcher would start it now).
		expect(h.log).toContain("kick:root");
		expect(readSessionKillInProgressSync(h.world.db)).toBeNull();
		// ...and the cleanup's kick of the reminder check fires it as soon as the Kill is complete.
		expect(reminderOutcomes(h.world).find((row) => row.reminder_id === lateReminder)).toMatchObject({ outcome: "fired" });
	});

	it("leaves a paused Session paused: the Kill finishes, nothing is kicked into running, and the pause stays the newest control", async () => {
		const h = await harness();
		const state = one(h.world, `SELECT COALESCE(MAX(queue_seq), 0) AS seq FROM commands WHERE queue_scope='session:execution-control' AND status='applied'`) as { seq: number };
		const paused = submitCommand(h.world.db, { client_command_id: "pause_one", command_type: "session.pause", expected_control_sequence: state.seq, now: h.world.tick() });
		expect(paused.kind).toBe("accepted");
		await kill(h);
		await h.settle();
		expect(phase(h)).toBe("completed");
		expect(h.killAction().session_paused).toBe(true);
		expect(one(h.world, "SELECT command_type FROM commands WHERE queue_scope='session:execution-control' AND status='applied' ORDER BY queue_seq DESC LIMIT 1")).toEqual({ command_type: "session.pause" });
		// A paused Session starts nothing: no dispatcher is kicked to run work.
		expect(h.log.filter((entry) => entry === "kick:root" || entry === "kick:agents")).toEqual([]);
	});
});

describe("Session Kill cleanup: a command that cannot be killed (K2)", () => {
	it("records failed, finishes with failures, lets the Session start again, and keeps the failure where the pages read it", async () => {
		const h = await harness();
		h.modes.set(h.sw.adaShell.processRef, "fail");
		await kill(h);
		await h.settle();
		const action = h.killAction();
		expect(action.phase).toBe("completed_with_failures");
		const failed = action.steps.find((step) => step.step_key === `process:${h.sw.adaShell.processRef}`);
		expect(failed).toMatchObject({ result: "failed", attempt: 1, detail: { code: "shell_process_kill_failed" } });
		expect(stepResults(action)[`process:${h.sw.captainShell.processRef}`]).toBe("done");
		// The hold on new starts is gone even though one command is still held.
		const run = submitCommand(h.world.db, { client_command_id: "run_after_failed", command_type: "graph.run", graph_id: "graph_flow_main", now: h.world.tick() });
		expect(run.kind).not.toBe("rejected");
		// The host's own failure fact (the one the Processes page reads) is there, so the process stays stop_failed and askable again.
		expect(shellStopFacts.failure(h.sw.adaShell.processRef)).toMatchObject({ status: "kill_failed" });
		const idle = readTeammateIdleReports(h.context, ["ada"])[0]!;
		expect(idle.idle).toBe(false);
		expect(idle.reasons.some((reason) => reason.kind === "process_unsettled")).toBe(true);
		// The completed ones were not asked again; the failed one only once so far.
		expect(h.log.filter((entry) => entry.startsWith("stop:") && entry.includes(h.sw.adaShell.processRef)).length).toBe(2);
	});

	it("turns an exploding controller into a failed step with the same code, and keeps going with the other command", async () => {
		const h = await harness();
		h.modes.set(h.sw.captainShell.processRef, "throw");
		await kill(h);
		await h.settle();
		const action = h.killAction();
		expect(action.phase).toBe("completed_with_failures");
		expect(stepResults(action)).toMatchObject({ [`process:${h.sw.captainShell.processRef}`]: "failed", [`process:${h.sw.adaShell.processRef}`]: "done" });
		expect(shellStopFacts.failure(h.sw.captainShell.processRef)).toMatchObject({ status: "error" });
	});

	it("retries only the failed command as the next attempt, never kills a done one again, and a repeated Retry is idempotent", async () => {
		const h = await harness();
		h.modes.set(h.sw.adaShell.processRef, "fail");
		await kill(h);
		await h.settle();
		const captainStops = () => h.log.filter((entry) => entry.includes(`stop:${h.sw.captainShell.processRef}`)).length;
		expect(captainStops()).toBe(1);
		// Still failing: the retry is a second failed attempt.
		const stillFailing = await retry(h);
		expect(stillFailing.body).toMatchObject({ status: "retry_started", retried: 1 });
		expect(h.killAction().steps.find((step) => step.step_key === `process:${h.sw.adaShell.processRef}`)).toMatchObject({ result: "failed", attempt: 2 });
		// The host lets go now: the third attempt is done, and Ada is free.
		h.modes.set(h.sw.adaShell.processRef, "ok");
		const fixed = await retry(h);
		expect(fixed.body).toMatchObject({ status: "retry_started", retried: 1 });
		const step = h.killAction().steps.find((entry) => entry.step_key === `process:${h.sw.adaShell.processRef}`);
		expect(step).toMatchObject({ result: "done", attempt: 3 });
		expect(shellStopFacts.failure(h.sw.adaShell.processRef)).toBeUndefined();
		expect(readTeammateIdleReports(h.context, ["ada"])[0]!.idle).toBe(true);
		expect(readShellProcessEndConfirmationSync(h.world.db, h.sw.adaShell.processRef)).toMatchObject({ confirmed_by: "system" });
		// Nothing is left to retry: asking again takes up nothing and writes nothing.
		const stepsBefore = count(h, "session_stop_action_steps");
		const again = await retry(h);
		expect(again.body).toMatchObject({ status: "retry_started", retried: 0 });
		expect(count(h, "session_stop_action_steps")).toBe(stepsBefore);
		expect(captainStops()).toBe(1);
		// The Kill itself still reads completed_with_failures: the completion step is written once.
		expect(phase(h)).toBe("completed_with_failures");
	});

	it("takes two tabs' retries at the same time as one: the command is asked once, both answers agree", async () => {
		const h = await harness();
		h.modes.set(h.sw.adaShell.processRef, "fail");
		await kill(h);
		await h.settle();
		h.modes.set(h.sw.adaShell.processRef, "ok");
		const release = h.gate(h.sw.adaShell.processRef);
		const before = h.log.filter((entry) => entry.includes(h.sw.adaShell.processRef)).length;
		const first = retry(h);
		const second = retry(h);
		await until(() => h.log.filter((entry) => entry.includes(h.sw.adaShell.processRef)).length > before, "the retry's stop");
		release();
		const [a, b] = await Promise.all([first, second]);
		expect(a.body).toMatchObject({ status: "retry_started" });
		expect(b.body).toMatchObject({ status: "retry_started" });
		expect(h.log.filter((entry) => entry.includes(h.sw.adaShell.processRef)).length - before).toBe(1);
		expect(h.killAction().steps.find((entry) => entry.step_key === `process:${h.sw.adaShell.processRef}`)).toMatchObject({ result: "done", attempt: 2 });
	});

	it("answers the retry of a command the host does not hold any more as already ended", async () => {
		const h = await harness();
		h.modes.set(h.sw.adaShell.processRef, "fail");
		await kill(h);
		await h.settle();
		// It ended by itself since: the host lets go of it.
		h.held.delete(h.sw.adaShell.processRef);
		await retry(h);
		expect(h.killAction().steps.find((entry) => entry.step_key === `process:${h.sw.adaShell.processRef}`)).toMatchObject({ result: "already_ended", attempt: 2 });
	});
});

describe("Session Kill cleanup: what happens while it runs (K5, K6)", () => {
	it("records already_ended for a command that ended by itself during the Kill, and does not ask the host to stop it", async () => {
		const h = await harness();
		// The host no longer holds the Captain's command: it ended naturally after the Kill's fence.
		h.held.delete(h.sw.captainShell.processRef);
		await kill(h);
		await h.settle();
		const action = h.killAction();
		expect(stepResults(action)[`process:${h.sw.captainShell.processRef}`]).toBe("already_ended");
		expect(stepResults(action)[`process:${h.sw.adaShell.processRef}`]).toBe("done");
		expect(h.log.some((entry) => entry.includes(`stop:${h.sw.captainShell.processRef}`))).toBe(false);
		// Nothing failed, so the Kill is simply completed.
		expect(action.phase).toBe("completed");
	});

	it("leaves a reminder that fired before the cleanup reached it as fired: one outcome, counted as already decided", async () => {
		const h = await harness();
		const release = h.gate(h.sw.captainShell.processRef);
		await kill(h);
		await until(() => h.log.some((entry) => entry.startsWith("stop:")), "the first stop");
		// The timer won the race (the changed-row count of UPDATE ... WHERE outcome IS NULL decides): the reminder's outcome is `fired` before the cleanup writes its own.
		h.world.db.sqlite.prepare("UPDATE reminders SET outcome='fired', outcome_at=? WHERE reminder_id=? AND outcome IS NULL").run(h.world.tick(), h.sw.reminderId);
		release();
		await h.settle();
		expect(reminderOutcomes(h.world)).toEqual([{ reminder_id: h.sw.reminderId, outcome: "fired", cancelled_by_turn_id: null, cancelled_by_stop_action_id: null }]);
		expect(h.killAction().steps.find((step) => step.step_key === "reminders")).toMatchObject({ result: "done", detail: { cancelled: 0, already_decided: 1 } });
		expect(phase(h)).toBe("completed");
	});

	it("takes the second tab's Kill, in any order, as refused while it runs and as a plain new action after it finished", async () => {
		const h = await harness();
		const release = h.gate(h.sw.captainShell.processRef);
		const first = await kill(h, "kill_tab_one");
		await until(() => h.log.some((entry) => entry.startsWith("stop:")), "the first stop");
		const second = await kill(h, "kill_tab_two");
		const stop = await postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "stop" }, killBody("stop_tab_two"));
		expect(first.body).toMatchObject({ status: "applied", cleanup: "started" });
		expect(second.body).toMatchObject({ status: "session_kill_in_progress" });
		expect(stop.body).toMatchObject({ status: "session_kill_in_progress" });
		release();
		await h.settle();
		// Resending the first tab's id is the same action; one Kill ran, once per command.
		const resent = await kill(h, "kill_tab_one");
		expect(resent.body).toMatchObject({ status: "already_applied" });
		expect(h.actions().filter((action) => action.kind === "kill").length).toBe(1);
		expect(h.log.filter((entry) => entry.startsWith("stop:")).length).toBe(2);
	});

	it("does not touch a Flow that ended and cancels no Flow twice: the Kill's cleanup leaves the Flow rows as the transaction wrote them", async () => {
		const h = await harness();
		await kill(h);
		await h.settle();
		expect(one(h.world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_main'")).toEqual({ status: "cancelled" });
		// The harness now carries the real Flow control service: the Flow is ended through its runtime cancellation, once (it used to be the wake spy).
		expect(h.log.filter((entry) => entry === "flow_abort_start:flow_main").length).toBe(1);
		expect(h.log.filter((entry) => entry === "wake_flow:flow_main").length).toBe(0);
	});
});

describe("Session Kill cleanup: what the pages read afterwards", () => {
	it("shows a failed command as stop_failed on the Processes page, askable again", async () => {
		const h = await harness();
		h.modes.set(h.sw.adaShell.processRef, "fail");
		await kill(h);
		await h.settle();
		const processes = await readSessionProcesses(h.context, 50);
		const row = JSON.stringify(processes);
		expect(row).toContain(h.sw.adaShell.processRef);
		expect(row).toContain("stop_failed");
		expect(teammateIdleRuntimeOf(h.context.shellProcessController).heldProcessRefs.has(h.sw.adaShell.processRef)).toBe(true);
	});
});

describe("Session Kill cleanup: Flows and their end notices", () => {
	it("leaves an already interrupted Flow with a failed node as it was: the cleanup does not touch it", async () => {
		const h = await harness();
		// Only one Flow may be running: a Stop ends the busy one first (it leaves the commands and the reminder for the Kill).
		await postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "stop" }, killBody("stop_before"));
		const flowRun = interruptedFlowWithFailedNode(h.world, "flow_recoverable");
		h.log.length = 0;
		await kill(h);
		await h.settle();
		expect(phase(h)).toBe("completed");
		expect(one(h.world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_recoverable'")).toEqual({ status: "interrupted" });
		expect(all(h.world, "SELECT 1 FROM events WHERE subject_id='flow_recoverable' AND event_type='flow_run.terminal'")).toHaveLength(1);
		expect(all(h.world, `SELECT 1 FROM events WHERE subject_id='${flowRun.nodeRunId}' AND event_type='node_run.recovery_abandoned'`)).toEqual([]);
		// It was never a Flow the Kill cancelled, so nobody woke it.
		expect(h.log).not.toContain("wake_flow:flow_recoverable");
		expect(h.killAction().scope.recovery_flow_run_ids).toEqual([]);
	});

	it("does not turn the cancelled Flow's end into a notice Turn when it kicks everything: the end waits for the next real message", async () => {
		const h = await harness();
		const commandsBefore = count(h, "commands");
		await kill(h);
		await h.settle();
		expect(one(h.world, "SELECT status FROM flow_runs WHERE flow_run_id='flow_main'")).toEqual({ status: "cancelled" });
		// The notice scans ran after the completion and found the end held back: no command, no delivery, Captain's queue never asked to start one.
		expect(count(h, "commands")).toBe(commandsBefore);
		expect(all(h.world, "SELECT 1 FROM captain_flow_terminal_deliveries WHERE flow_run_id='flow_main'")).toEqual([]);
		expect(h.log).not.toContain("kick:captain_queue");
		expect(countNoticesAwaitingNextMessageSync(h.world.db).total).toBeGreaterThan(0);
	});

	it("after a Stop, a Kill takes what the Stop left (the commands and the reminder), and the two actions stay as two records", async () => {
		const h = await harness();
		const stop = await postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "stop" }, killBody("stop_first"));
		expect(stop.body).toMatchObject({ status: "applied", kind: "stop" });
		// The Stop left both commands and the reminder alone.
		expect(h.log.some((entry) => entry.startsWith("stop:"))).toBe(false);
		await kill(h, "kill_after_stop");
		await h.settle();
		expect(h.actions().map((action) => action.kind).sort()).toEqual(["kill", "stop"]);
		const action = h.killAction();
		expect(action.phase).toBe("completed");
		expect(stepResults(action)[`process:${h.sw.captainShell.processRef}`]).toBe("done");
		expect(stepResults(action)[`process:${h.sw.adaShell.processRef}`]).toBe("done");
		// The Turns the Stop ended are not the Kill's: it had none left to stop.
		expect(action.scope.turn_ids).toEqual([]);
		expect(reminderOutcomes(h.world)).toEqual([{ reminder_id: h.sw.reminderId, outcome: "cancelled", cancelled_by_turn_id: null, cancelled_by_stop_action_id: action.stop_action_id }]);
	});
});

describe("Session Kill cleanup: the reminders' one timer while the Kill has no complete step", () => {
	const timerDelays = () => vi.mocked(globalThis.setTimeout).mock.calls.map((call) => call[1]);
	const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

	it("does not re-arm a 0 ms timer for a reminder that is already due, and drops a timer armed before the Kill", async () => {
		const h = await harness();
		// A timer armed for the reminder the world already has, before the Kill.
		checkCaptainReminders(h.context);
		expect(isCaptainReminderTimerArmed(h.context)).toBe(true);
		const release = h.gate(h.sw.captainShell.processRef);
		await kill(h);
		await until(() => h.log.some((entry) => entry.startsWith("stop:")), "the first stop");
		const lateTurn = addTurn(h.world, CAPTAIN_HANDLE, "spin_captain");
		const dueReminder = scheduleReminder(h.world, lateTurn, "spin_due", 1);
		// The clock is past that reminder's time, as a timer that is due would see it.
		h.world.tick(); h.world.tick();
		const spy = vi.spyOn(globalThis, "setTimeout");
		try {
			expect(checkCaptainReminders(h.context)).toEqual([]);
			// The old timer is gone and nothing is armed: the Kill, not the clock, decides these reminders.
			expect(isCaptainReminderTimerArmed(h.context)).toBe(false);
			await pause(60);
			// Only this test's own pause (60 ms) asked for a timer; the reminders' watcher did not (a 0 ms re-arm would show as delay 0 and repeat).
			expect(timerDelays().filter((delay) => delay !== 60)).toEqual([]);
			expect(isCaptainReminderTimerArmed(h.context)).toBe(false);
			expect(reminderOutcomes(h.world).map((row) => row.reminder_id)).not.toContain(dueReminder);
		} finally { spy.mockRestore(); }
		release();
		await h.settle();
		expect(readSessionKillInProgressSync(h.world.db)).toBeNull();
		// The reminder that was set while the Kill was under way was not in the Kill's scope: the cleanup's own check fires it once the Kill is complete.
		expect(reminderOutcomes(h.world).find((row) => row.reminder_id === dueReminder)).toMatchObject({ outcome: "fired" });
		// The watcher was not closed for good: after the Kill a reminder set through the normal path arms a timer and fires once.
		finishTurn(h.world, lateTurn, "conversation_captain");
		const afterTurn = addTurn(h.world, CAPTAIN_HANDLE, "spin_after");
		const afterReminder = scheduleReminder(h.world, afterTurn, "spin_after_m", 1);
		h.world.tick(); h.world.tick();
		expect(checkCaptainReminders(h.context)).toContain(afterReminder);
	});

	it("a Kill that completed with failures has lifted the hold: a due reminder is fired again", async () => {
		const h = await harness();
		h.modes.set(h.sw.captainShell.processRef, "fail");
		await kill(h);
		await h.settle();
		expect(stepResults(h.killAction())[`process:${h.sw.captainShell.processRef}`]).toBe("failed");
		expect(readSessionKillInProgressSync(h.world.db)).toBeNull();
		const turn = addTurn(h.world, CAPTAIN_HANDLE, "failed_kill_captain");
		const reminderId = scheduleReminder(h.world, turn, "failed_kill_m", 1);
		h.world.tick(); h.world.tick();
		expect(checkCaptainReminders(h.context)).toContain(reminderId);
	});
});
