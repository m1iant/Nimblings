import { afterEach, describe, expect, it } from "vitest";

import { getSessionStopPreviewRoute, postSessionKillRetryRoute, postSessionStopRoute, type AppServerContext } from "../../../../../server";
import { teammateIdleRuntimeOf, readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import { recoverSessionKillAtStartup } from "../../../../../server/sessions/sessionKillCleanup";
import { readSessionPageStopActions } from "../../../../../server/sessions/sessionStopCommands";
import { resetShellProcessRuntimeStateForTests, setShellProcessHostStartedAtForTests } from "../../../../../server/operations/shellProcessRuntimeState";
import { shellStopFacts } from "../../../../../execution";
import {
	completeSessionKillInTx,
	confirmShellProcessEnded,
	readSessionStopActionSync,
	recordSessionStopStepInTx,
	submitCommand,
	submitSessionStop,
	type SessionDbHandle,
	type SessionStopActionDto,
} from "../../../../../storage";
import { killBody, openKillHarness, stepResults, until, type KillHarness } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { endShell } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { one, openStopWorld } from "../../../../support/fixtures/storage/sessionStopFixture";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// Clock: 2030-01-01 (the Session clock stamps everything; nothing here
// uses the real time). The restarted host "started" in 2031.

let current: KillHarness | undefined;
afterEach(() => { current?.dispose(); current = undefined; });
async function harness(): Promise<KillHarness> { current = await openKillHarness(); return current; }
const kill = (h: KillHarness, id: string) => postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "kill" }, killBody(id));
const stopsOf = (h: KillHarness, ref: string) => h.log.filter((entry) => entry.startsWith(`stop:${ref}:`));

describe("RV2-A decision 5: a Kill takes the commands that ended logically but that the host still holds", () => {
	it("a first Kill left a command stop_failed: the next Kill is not nothing_to_kill, its preview and transaction agree, and the controller is asked again", async () => {
		const h = await harness();
		const ada = h.sw.adaShell.processRef;
		h.modes.set(ada, "fail");
		await kill(h, "kill_first");
		await h.settle();
		expect(h.killAction().phase).toBe("completed_with_failures");
		expect(shellStopFacts.failure(ada)).toMatchObject({ status: "kill_failed" });
		expect(h.held.has(ada)).toBe(true);
		expect(stopsOf(h, ada).length).toBe(2);
		// Nothing else is left: only the command the host still holds.
		const preview = await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "kill" });
		expect(preview.body).toMatchObject({ status: "ok", background_shells: 1, process_refs: [ada] });
		h.modes.delete(ada);
		const second = await kill(h, "kill_second");
		expect(second.body.status).toBe("applied");
		if (second.body.status !== "applied") return;
		expect(second.body.action.scope.process_refs).toEqual([ada]);
		expect(second.body.action.scope.counts.processes).toBe(1);
		await h.settle();
		expect(stopsOf(h, ada).length).toBe(3);
		expect(h.held.has(ada)).toBe(false);
		const action = h.actions().find((entry) => entry.client_command_id === "kill_second")!;
		expect(action.phase).toBe("completed");
		expect(stepResults(action)[`process:${ada}`]).toBe("done");
	});

	it("a command a single Stop could not stop (logically ended, host holds it) is taken by a Kill together with the live work", async () => {
		const h = await harness();
		const ada = h.sw.adaShell.processRef;
		endShell(h.world, ada, { code: "shell_stop_requested", observation_kind: "stop_fence", status: "stop_requested" });
		shellStopFacts.recordFailure(ada, { status: "kill_failed", at: h.world.tick() });
		const preview = await getSessionStopPreviewRoute(h.context, { sessionId: h.context.sessionId, kind: "kill" });
		if (preview.body.status !== "ok") throw new Error("preview did not read");
		expect(preview.body.process_refs).toEqual([ada, h.sw.captainShell.processRef].sort());
		const applied = await kill(h, "kill_with_failed_stop");
		if (applied.body.status !== "applied") throw new Error(`not applied: ${applied.body.status}`);
		expect(applied.body.action.scope.process_refs).toEqual(preview.body.process_refs);
		expect(applied.body.action.scope.counts.processes).toBe(preview.body.background_shells);
		await h.settle();
		expect(stopsOf(h, ada).length).toBe(1);
		expect(stepResults(h.killAction())[`process:${ada}`]).toBe("done");
	});

	it("a command the host no longer holds after a restart stays unknown: it is not in the Kill's scope and nothing is signalled", async () => {
		const h = await harness();
		const ada = h.sw.adaShell.processRef;
		const captainProcessRef = h.sw.captainShell.processRef;
		// Both ended logically (Stop marks) and neither is held now: the old host's facts, nobody here can signal them.
		endShell(h.world, ada, { code: "shell_stop_requested", observation_kind: "stop_fence", status: "stop_requested" });
		endShell(h.world, captainProcessRef, { code: "shell_stop_requested", observation_kind: "stop_fence", status: "stop_requested" });
		h.held.clear();
		await kill(h, "kill_over_unknown");
		await h.settle();
		const action = h.killAction();
		expect(action.scope.process_refs).toEqual([]);
		expect(h.log.filter((entry) => entry.startsWith("stop:"))).toEqual([]);
		expect(one(h.world, "SELECT COUNT(*) AS n FROM session_stop_action_steps WHERE step_key LIKE 'process:%'")).toEqual({ n: 0 });
	});
});

describe("RV2-A decision 6: every Agent is told to stop before the Flow's commands are waited for", () => {
	it("with the Flow runtime's cleanup held, the Captain, the Teammate and the background Nimbling were already aborted, and no command was asked yet", async () => {
		const h = await harness();
		const release = h.gateFlowAbort();
		const killing = kill(h, "kill_barrier");
		await until(() => h.log.some((entry) => entry.startsWith("flow_abort_start:")), "the Flow runtime's cleanup to begin");
		// The cleanup of the Flow's commands is hanging: the Agents outside the Flow had to be told already.
		expect(h.log).toContain(`abort_captain:${h.sw.captainTurn}`);
		expect(h.log).toContain(`abort_agent:${h.sw.adaTurn}`);
		expect(h.log).toContain(`abort_agent:${h.sw.captainNimbling.childTurnId}`);
		expect(h.log.some((entry) => entry.startsWith("flow_abort_end:"))).toBe(false);
		const firstFlow = h.log.findIndex((entry) => entry.startsWith("flow_abort_start:"));
		for (const turn of [`abort_captain:${h.sw.captainTurn}`, `abort_agent:${h.sw.adaTurn}`, `abort_agent:${h.sw.captainNimbling.childTurnId}`])
			expect(h.log.indexOf(turn), turn).toBeLessThan(firstFlow);
		// The Kill is not finished while the Flow's cleanup hangs, and the other commands wait behind it.
		expect(h.killAction().phase).toBe("recorded");
		release();
		await killing;
		await h.settle();
		expect(h.killAction().phase).toBe("completed");
		expect(h.log.some((entry) => entry.startsWith("flow_abort_end:"))).toBe(true);
	});

	it("the Flow's cleanup runs once, before the commands outside the Flow are asked to stop and before the reminders are removed", async () => {
		const h = await harness();
		await kill(h, "kill_order");
		await h.settle();
		const starts = h.log.filter((entry) => entry.startsWith("flow_abort_start:"));
		expect(starts).toEqual([`flow_abort_start:${h.sw.flowRunId}`]);
		const firstStop = h.log.findIndex((entry) => entry.startsWith("stop:"));
		expect(h.log.findIndex((entry) => entry.startsWith("flow_abort_end:"))).toBeLessThan(firstStop);
		expect(h.killAction().phase).toBe("completed");
	});

	it("a Stop (not a Kill) still cancels the Flow's commands from the route, as before", async () => {
		const h = await harness();
		await postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "stop" }, killBody("stop_flow"));
		expect(h.log.some((entry) => entry.startsWith("flow_abort_end:"))).toBe(true);
		expect(h.log.some((entry) => entry.startsWith("stop:"))).toBe(false);
	});
});

describe("RV2-A decision 7: a command that ended by itself after the Kill's fence is confirmed ended", () => {
	it("is recorded already_ended with a system confirmation, so after a restart its Teammate is idle and not unknown", async () => {
		const h = await harness();
		const ada = h.sw.adaShell.processRef;
		// The command ended by itself after the Kill's fence: the host no longer holds it when the cleanup gets to it.
		h.held.delete(ada);
		h.held.delete(h.sw.captainShell.processRef);
		await kill(h, "kill_self_ended");
		await h.settle();
		const action = h.killAction();
		expect(stepResults(action)[`process:${ada}`]).toBe("already_ended");
		expect(h.log.filter((entry) => entry.startsWith("stop:"))).toEqual([]);
		expect(one(h.world, `SELECT COUNT(*) AS n FROM events WHERE event_type='shell_process.end_confirmed' AND operation_id='${ada}'`)).toEqual({ n: 1 });
		// The same file, a new host that started in 2031.
		const db = await reopenTempSessionDb(h.world.db);
		(h.world as { db: SessionDbHandle }).db = db;
		resetShellProcessRuntimeStateForTests();
		setShellProcessHostStartedAtForTests(Date.parse("2031-01-01T00:00:00.000Z"));
		const context = { sessionId: db.session.session_id, db, shellProcessController: { snapshot: () => undefined, heldProcessRefs: () => [] as string[] } } as unknown as AppServerContext;
		expect(teammateIdleRuntimeOf(context.shellProcessController)).toEqual({ heldProcessRefs: new Set() });
		const idle = readTeammateIdleReports(context, ["ada"])[0]!;
		expect(idle.reasons).toEqual([]);
		expect(idle.idle).toBe(true);
	});

	it("a Retry that finds a failed command no longer held, failed after this host started, records the same confirmation", async () => {
		const h = await harness();
		const ada = h.sw.adaShell.processRef;
		h.modes.set(ada, "fail");
		await kill(h, "kill_then_exit");
		await h.settle();
		expect(stepResults(h.killAction())[`process:${ada}`]).toBe("failed");
		expect(one(h.world, `SELECT COUNT(*) AS n FROM events WHERE event_type='shell_process.end_confirmed' AND operation_id='${ada}'`)).toEqual({ n: 0 });
		h.held.delete(ada);
		const retried = await postSessionKillRetryRoute(h.context, { sessionId: h.context.sessionId, stopActionId: h.killAction().stop_action_id }, { client_command_id: "retry_exit", payload: { requested_by: { actor_id: "actor_captain" } } });
		expect(retried.body).toMatchObject({ status: "retry_started", retried: 1 });
		expect(stepResults(h.killAction())[`process:${ada}`]).toBe("already_ended");
		expect(one(h.world, `SELECT COUNT(*) AS n FROM events WHERE event_type='shell_process.end_confirmed' AND operation_id='${ada}'`)).toEqual({ n: 1 });
	});
});

describe("RV2-A decision 8: a failing write during the cleanup does not lock the Session", () => {
	/** Makes the nth `db.transaction` after the first command's stop throw once (a full disk, a busy file); the cleanup's own writes are these. */
	function failWritesAfterFirstStop(h: KillHarness, failing: number[]) {
		const db = h.world.db as unknown as { transaction: (work: never) => unknown };
		const real = db.transaction.bind(db);
		const controller = h.context.shellProcessController as unknown as { stop: (input: never) => Promise<unknown> };
		const realStop = controller.stop.bind(controller);
		let armed = false;
		let seen = 0;
		controller.stop = async (input) => { const result = await realStop(input); armed = true; return result; };
		db.transaction = (work) => {
			if (armed) { seen += 1; if (failing.includes(seen)) throw new Error("disk full"); }
			return real(work as never);
		};
	}

	it("one failing write: the Kill still completes with failures, the Session is let go, and Retry finishes the commands it did not reach", async () => {
		const h = await harness();
		const ada = h.sw.adaShell.processRef;
		const captainProcessRef = h.sw.captainShell.processRef;
		// After ada's stop: write 1 is the end confirmation of the stop, write 2 is ada's step.
		failWritesAfterFirstStop(h, [2]);
		await kill(h, "kill_write_fails");
		await h.settle();
		const action = h.killAction();
		expect(action.phase).toBe("completed_with_failures");
		const results = stepResults(action);
		// Ada was really stopped (only the write of its step failed), so its step says `done`, not a failure; root was never reached.
		expect(results[`process:${ada}`]).toBe("done");
		expect(action.steps.find((step) => step.step_key === `process:${ada}`)?.detail).toMatchObject({ reason: "cleanup_write_failed", stop_called: true });
		expect(results[`process:${captainProcessRef}`]).toBe("failed");
		expect(action.steps.find((step) => step.step_key === `process:${captainProcessRef}`)?.detail).toMatchObject({ code: "cleanup_write_failed" });
		expect(action.steps.at(-1)).toMatchObject({ step_key: "complete", result: "completed_with_failures" });
		// The Session is let go: a Run is not refused because of the Kill.
		const run = submitCommand(h.world.db, { client_command_id: "run_after_write_failure", command_type: "graph.run", graph_id: "graph_flow_main", now: h.world.tick() });
		expect(run.kind).not.toBe("rejected");
		// Retry: ada is done and is not asked again; root is still held and is asked.
		const retried = await postSessionKillRetryRoute(h.context, { sessionId: h.context.sessionId, stopActionId: action.stop_action_id }, { client_command_id: "retry_wf", payload: { requested_by: { actor_id: "actor_captain" } } });
		expect(retried.body).toMatchObject({ status: "retry_started", retried: 1, outcome: "completed" });
		expect(stepResults(h.killAction())).toMatchObject({ [`process:${ada}`]: "done", [`process:${captainProcessRef}`]: "done" });
	});

	it("the failure handling's own write fails too: the Kill stays recorded, nothing runs, and Retry runs the cleanup again", async () => {
		const h = await harness();
		failWritesAfterFirstStop(h, [2, 3]);
		await kill(h, "kill_write_fails_twice");
		await h.settle();
		expect(h.killAction().phase).toBe("recorded");
		const retried = await postSessionKillRetryRoute(h.context, { sessionId: h.context.sessionId, stopActionId: h.killAction().stop_action_id }, { client_command_id: "retry_again", payload: { requested_by: { actor_id: "actor_captain" } } });
		expect(retried.body).toMatchObject({ status: "retry_started" });
		await h.settle();
		expect(h.killAction().phase === "completed" || h.killAction().phase === "completed_with_failures").toBe(true);
		expect(h.held.size).toBe(0);
	});
});

describe("RV2-A decision 9: the Kill's steps say what is resolved and what can be retried now", () => {
	const HOST_START = Date.parse("2031-01-01T00:00:00.000Z");
	const nobody = { heldProcessRefs: new Set<string>(), hostStartedAtMs: HOST_START };
	async function killedAndRestarted() {
		const sw = await openStopWorld();
		const applied = submitSessionStop(sw.world.db, { kind: "kill", client_command_id: "kill_view", requested_by: { kind: "user" }, now: sw.world.tick() });
		if (applied.kind !== "applied") throw new Error("not applied");
		const db = await reopenTempSessionDb(sw.world.db);
		(sw.world as { db: SessionDbHandle }).db = db;
		resetShellProcessRuntimeStateForTests();
		setShellProcessHostStartedAtForTests(HOST_START);
		recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		return { sw, db, id: applied.action.stop_action_id, refs: applied.action.scope.process_refs };
	}
	afterEachReset();

	it("a restart left the commands unknown: unresolved with the confirm entry, and resolved once a person confirmed them ended, history untouched", async () => {
		const { db, id, refs } = await killedAndRestarted();
		const before = readSessionStopActionSync(db, id, nobody) as SessionStopActionDto;
		const processSteps = before.steps.filter((step) => step.step_key.startsWith("process:"));
		expect(processSteps.length).toBe(refs.length);
		for (const step of processSteps) expect(step, step.step_key).toMatchObject({ result: "unknown_after_restart", resolved: false, retryable: false, confirm_ended_available: true });
		expect(before.resolution).toMatchObject({ unresolved: refs.length, retryable: 0, needs_confirmation: refs.length });
		for (const ref of refs) confirmShellProcessEnded(db, { process_ref: ref, at: "2031-02-01T00:00:00.000Z" });
		const after = readSessionStopActionSync(db, id, nobody) as SessionStopActionDto;
		for (const step of after.steps.filter((entry) => entry.step_key.startsWith("process:"))) expect(step, step.step_key).toMatchObject({ result: "unknown_after_restart", resolved: true, retryable: false, confirm_ended_available: false });
		expect(after.resolution).toMatchObject({ unresolved: 0, retryable: 0, needs_confirmation: 0 });
		// The record itself is as it was written.
		expect(after.phase).toBe("completed_with_failures");
		expect(after.steps.at(-1)).toMatchObject({ step_key: "complete", result: "completed_with_failures" });
		expect(after.steps.map((step) => [step.step_key, step.attempt, step.result])).toEqual(before.steps.map((step) => [step.step_key, step.attempt, step.result]));
	});

	it("an old failed step whose command nobody holds any more is not retryable and points to 'confirm ended'; one the host holds is retryable", async () => {
		const sw = await openStopWorld();
		const applied = submitSessionStop(sw.world.db, { kind: "kill", client_command_id: "kill_failed_view", requested_by: { kind: "user" }, now: sw.world.tick() });
		if (applied.kind !== "applied") throw new Error("not applied");
		const [first, second] = applied.action.scope.process_refs as [string, string];
		sw.world.db.transaction((tx) => {
			for (const turnId of applied.action.scope.turn_ids) recordSessionStopStepInTx(tx, { stop_action_id: applied.action.stop_action_id, step_key: `turn:${turnId}`, result: "done", at: sw.world.tick() });
			for (const ref of [first, second]) recordSessionStopStepInTx(tx, { stop_action_id: applied.action.stop_action_id, step_key: `process:${ref}`, result: "failed", at: "2030-01-02T00:00:00.000Z" });
		});
		// The reminders and the completion, as the cleanup writes them.
		sw.world.db.transaction((tx) => {
			recordSessionStopStepInTx(tx, { stop_action_id: applied.action.stop_action_id, step_key: "reminders", result: "done", at: sw.world.tick() });
			completeSessionKillInTx(tx, applied.action.stop_action_id, sw.world.tick());
		});
		const view = readSessionStopActionSync(sw.world.db, applied.action.stop_action_id, { heldProcessRefs: new Set([second]), hostStartedAtMs: HOST_START }) as SessionStopActionDto;
		const step = (ref: string) => view.steps.find((entry) => entry.step_key === `process:${ref}`);
		// Failed in 2030, before this host started (2031), not held: the host cannot say what became of it.
		expect(step(first)).toMatchObject({ result: "failed", resolved: false, retryable: false, confirm_ended_available: true });
		// The host holds it: a Retry asks it again.
		expect(step(second)).toMatchObject({ result: "failed", resolved: false, retryable: true, confirm_ended_available: false });
		expect(view.resolution).toMatchObject({ unresolved: 2, retryable: 1, needs_confirmation: 1 });
		confirmShellProcessEnded(sw.world.db, { process_ref: first, at: "2031-02-01T00:00:00.000Z" });
		const confirmed = readSessionStopActionSync(sw.world.db, applied.action.stop_action_id, { heldProcessRefs: new Set([second]), hostStartedAtMs: HOST_START }) as SessionStopActionDto;
		expect(confirmed.steps.find((entry) => entry.step_key === `process:${first}`)).toMatchObject({ result: "failed", resolved: true, retryable: false });
		expect(confirmed.resolution).toMatchObject({ unresolved: 1, retryable: 1, needs_confirmation: 0 });
	});

	it("the Session page's actions carry the same view, read with this host's facts", async () => {
		const h = await harness();
		h.modes.set(h.sw.adaShell.processRef, "fail");
		await kill(h, "kill_page_view");
		await h.settle();
		const [action] = readSessionPageStopActions(h.context) as [SessionStopActionDto];
		expect(action.steps.find((step) => step.step_key === `process:${h.sw.adaShell.processRef}`)).toMatchObject({ result: "failed", resolved: false, retryable: true });
		expect(action.steps.find((step) => step.step_key === `process:${h.sw.captainShell.processRef}`)).toMatchObject({ result: "done", resolved: true, retryable: false });
		expect(action.resolution).toMatchObject({ unresolved: 1, retryable: 1, needs_confirmation: 0 });
	});
});

function afterEachReset() { afterEach(() => resetShellProcessRuntimeStateForTests()); }
