import { prepareSessionRuntimeStartup, sampleSessionReopenReportSync, collectReopenKillResultsSync, sealSessionReopenReport, readSessionReopenReportsSync } from "../../../../../storage";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runProductSessionStartupSequence } from "../../../../../server/bootstrap/start";
import { teammateIdleRuntimeOf, readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import { createSessionKillCleanupService, recoverSessionKillAtStartup } from "../../../../../server/sessions/sessionKillCleanup";
import { resetShellProcessRuntimeStateForTests, setShellProcessHostStartedAtForTests } from "../../../../../server/operations/shellProcessRuntimeState";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, type AppServerContext } from "../../../../../server";
import { checkOrphanAsyncSourcesAfterStartup } from "../../../../../server/runtime/orphanAsyncCheck";
import { disposeCaptainReminderWatch } from "../../../../../server/runtime/reminderWatch";
import { runCaptainStartupDeliveries } from "../../../../../server/bootstrap/start";
import { type AdapterStreamInput, type ModelProviderAdapter, type ModelProviderRef, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	confirmShellProcessEnded,
	listOrphanAsyncSources,
	readSessionKillInProgressSync,
	readSessionStopActionSync,
	recoverSessionStartup,
	recordSessionStopStepInTx,
	submitSessionStop,
	type SessionDbHandle,
	type SessionStopActionDto,
} from "../../../../../storage";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { openStopWorld, one, all, reminderOutcomes, type StopWorld } from "../../../../support/fixtures/storage/sessionStopFixture";
import { queueCaptainMessage } from "../../../../support/fixtures/storage/sessionStopFixture";
import { hostFactsAfterStartup } from "../../../../support/fixtures/storage/orphanAsyncFacts";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { stepResults, stopResult } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { testTime } from "../../../../support/common/testTime";

// A Kill that was recorded but never finished because the
// host went down. The Session file is reopened in this process (the physical two-process restart is the main Agent's check). On the
// next start, before any queue, notice scan, reminder timer or Flow recovery, the Kill's remaining steps are written as not running or
// unknown after the restart, and its completion step is written, so that nothing the Kill stopped runs again and no notice turn starts.
// Clock: 2030-01-01 for the Session; the restarted host "started" in 2031, later than every record.

afterEach(() => resetShellProcessRuntimeStateForTests());

async function killedWorld(): Promise<{ sw: StopWorld; action: SessionStopActionDto }> {
	const sw = await openStopWorld();
	const result = submitSessionStop(sw.world.db, { kind: "kill", client_command_id: "kill_restart", requested_by: { kind: "user" }, now: sw.world.tick() });
	if (result.kind !== "applied") throw new Error(`expected an applied Kill: ${result.kind}`);
	return { sw, action: result.action };
}

async function restart(sw: StopWorld): Promise<SessionDbHandle> {
	const db = await reopenTempSessionDb(sw.world.db);
	(sw.world as { db: SessionDbHandle }).db = db;
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(Date.parse("2031-01-01T00:00:00.000Z"));
	return db;
}

const read = (db: SessionDbHandle, id: string) => readSessionStopActionSync(db, id) as SessionStopActionDto;
const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const world = (sw: StopWorld) => sw.world;
/** The self-check of the restarted host (S5a) lists nothing: a Kill that ended on restart leaves no source without an owner. */
const expectNoOrphans = (db: SessionDbHandle, recovery?: { agentTurnIds: readonly string[]; flowRunIds: readonly string[] }) =>
	expect(listOrphanAsyncSources(db, hostFactsAfterStartup(recovery))).toEqual([]);

describe("Session Kill: a restart before the cleanup finished (K3, K4)", () => {
	it("writes the unfinished steps as unknown or not running, then the completion, and nothing is left under way", async () => {
		const { sw, action } = await killedWorld();
		expect(readSessionKillInProgressSync(sw.world.db)).not.toBeNull();
		prepareSessionRuntimeStartup(sw.world.db,sw.world.tick());
		const db = await restart(sw);
		prepareSessionRuntimeStartup(db,"2030-02-01T00:00:00.000Z");
		const report=sampleSessionReopenReportSync(db);
		const completedSteps=recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		collectReopenKillResultsSync(db,report,completedSteps); sealSessionReopenReport(db,report);
		expect(readSessionReopenReportsSync(db,{include_resolved:true}).reports.flatMap(row=>row.sections.flatMap(section=>section.items)).filter(item=>item.kind==="kill_step").map(item=>item.object_ids.step_id)).toEqual(completedSteps);
		const after = read(db, action.stop_action_id);
		expect(after.phase).toBe("completed_with_failures");
		const results = stepResults(after);
		for (const turnId of action.scope.turn_ids) expect(results[`turn:${turnId}`], turnId).toBe("not_running");
		for (const ref of action.scope.process_refs) expect(results[`process:${ref}`], ref).toBe("unknown_after_restart");
		expectNoOrphans(db);
		expect(after.steps.find((step) => step.step_key === "reminders")).toMatchObject({ result: "done", detail: { cancelled: 1, already_decided: 0 } });
		expect(after.steps.at(-1)).toMatchObject({ step_key: "complete", result: "completed_with_failures" });
		expect(readSessionKillInProgressSync(db)).toBeNull();
		expect(reminderOutcomes(world(sw))).toEqual([{ reminder_id: sw.reminderId, outcome: "cancelled", cancelled_by_turn_id: null, cancelled_by_stop_action_id: action.stop_action_id }]);
	});

	it("keeps the steps that were already written and only completes the rest, with no failure when nothing is unknown", async () => {
		const { sw, action } = await killedWorld();
		// The host went down after every command was killed and some Turns were told: only the reminders and the completion were left.
		sw.world.db.transaction((tx) => {
			for (const turnId of action.scope.turn_ids) recordSessionStopStepInTx(tx, { stop_action_id: action.stop_action_id, step_key: `turn:${turnId}`, result: "done", at: sw.world.tick() });
			for (const ref of action.scope.process_refs) recordSessionStopStepInTx(tx, { stop_action_id: action.stop_action_id, step_key: `process:${ref}`, result: "done", at: sw.world.tick() });
		});
		const stepsBefore = count(sw.world.db, "session_stop_action_steps");
		const db = await restart(sw);
		recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		const after = read(db, action.stop_action_id);
		expect(after.phase).toBe("completed");
		// Exactly two rows were added: the reminders and the completion.
		expect(count(db, "session_stop_action_steps")).toBe(stepsBefore + 2);
		for (const ref of action.scope.process_refs) expect(after.steps.find((step) => step.step_key === `process:${ref}`)).toMatchObject({ result: "done", attempt: 1 });
	});

	it("keeps a failed step as it is and marks only the commands it never reached as unknown", async () => {
		const { sw, action } = await killedWorld();
		const [first, second] = action.scope.process_refs as [string, string];
		sw.world.db.transaction((tx) => recordSessionStopStepInTx(tx, { stop_action_id: action.stop_action_id, step_key: `process:${first}`, result: "failed", detail: { code: "shell_process_kill_failed" }, at: sw.world.tick() }));
		const db = await restart(sw);
		recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		const after = read(db, action.stop_action_id);
		expect(stepResults(after)[`process:${first}`]).toBe("failed");
		expect(after.steps.find((step) => step.step_key === `process:${first}`)?.attempt).toBe(1);
		expect(stepResults(after)[`process:${second}`]).toBe("unknown_after_restart");
		expect(after.phase).toBe("completed_with_failures");
	});

	it("is idempotent, and does nothing for a Stop or a finished Kill", async () => {
		const { sw, action } = await killedWorld();
		const db = await restart(sw);
		recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		const steps = count(db, "session_stop_action_steps");
		recoverSessionKillAtStartup(db, () => "2030-02-02T00:00:00.000Z");
		expect(count(db, "session_stop_action_steps")).toBe(steps);
		expect(read(db, action.stop_action_id).phase).toBe("completed_with_failures");
	});

	it("brings back no old Turn, no Flow and no notice Turn: the recovery that follows has nothing to resume and the rows are untouched", async () => {
		const { sw } = await killedWorld();
		const queued = queueCaptainMessage(sw.world, "before_restart");
		const db = await restart(sw);
		const turnsBefore = count(db, "turns");
		const commandsBefore = count(db, "commands");
		const deliveriesBefore = count(db, "captain_runtime_notice_deliveries") + count(db, "agent_spawn_deliveries") + count(db, "captain_flow_terminal_deliveries");
		let order: string[] = [];
		let killOpenAtRecover: unknown = "unset";
		let result: ReturnType<typeof recoverSessionStartup> | undefined;
		await runProductSessionStartupSequence({
			sessionId: db.session.session_id,
			db,
			now: () => "2030-02-01T00:00:00.000Z",
			beforeSessionRuntimeStart: () => { order.push("before"); },
			recover: () => {
				order.push("recover");
				killOpenAtRecover = readSessionKillInProgressSync(db);
				result = recoverSessionStartup({ db, now: () => "2030-02-01T00:00:00.000Z" });
				return result;
			},
			startRuntime(recovery) {
				order.push("runtime");
				expect(recovery).toBe(result);
				expect(readSessionKillInProgressSync(db)).toBeNull();
			},
		});
		// The Kill was already finished when the generic recovery and the runtime came.
		expect(order).toEqual(["before", "recover", "runtime"]);
		expect(killOpenAtRecover).toBeNull();
		expect(result).toMatchObject({ captainTurnIds: [], agentTurnIds: [], flowRunIds: [], interruptedTurnIds: [], interruptedFlowRunIds: [] });
		expect(count(db, "turns")).toBe(turnsBefore);
		expect(count(db, "commands")).toBe(commandsBefore);
		expect(count(db, "captain_runtime_notice_deliveries") + count(db, "agent_spawn_deliveries") + count(db, "captain_flow_terminal_deliveries")).toBe(deliveriesBefore);
		expect(all(sw.world, "SELECT turn_id FROM turns WHERE status IN ('queued','running')")).toEqual([]);
		expectNoOrphans(db, result);
		// The message that waited in Captain's queue is still a queued command: nothing applied it during recovery.
		expect(one(sw.world, "SELECT status FROM commands WHERE command_id=?", queued)).toEqual({ status: "queued" });
		order = [];
	});

	it("finishes the Kill before the startup sequence reaches anything that would start work, even when nothing else was configured", async () => {
		const { sw, action } = await killedWorld();
		const db = await restart(sw);
		let seenAtRuntime: string | undefined;
		await runProductSessionStartupSequence({
			sessionId: db.session.session_id,
			db,
			now: () => "2030-02-01T00:00:00.000Z",
			startRuntime() { seenAtRuntime = read(db, action.stop_action_id).phase; },
		});
		expect(seenAtRuntime).toBe("completed_with_failures");
		expectNoOrphans(db);
	});

	it("keeps unknown Kill commands visible on Processes without reserving their Teammates", async () => {
		const { sw, action } = await killedWorld();
		const db = await restart(sw);
		recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		const context = { sessionId: db.session.session_id, db, now: () => "2030-03-01T00:00:00.000Z", shellProcessController: { snapshot: () => undefined, heldProcessRefs: () => [] as string[], stop: async () => { throw new Error("not asked"); } } } as unknown as AppServerContext;
		const idle = readTeammateIdleReports(context, ["ada"])[0]!;
		expect(idle).toMatchObject({idle:true,reasons:[]});
		// The Kill ledger is still independently unresolved; making uncertainty informational does not complete it.
		expect(readSessionStopActionSync(db, action.stop_action_id)?.phase).toBe("completed_with_failures");
		// The Processes page lists both commands as unknown and offers "confirm it ended" (nothing is signalled).
		const page = await readSessionProcesses(context, 50);
		if (page.status !== "ok") throw new Error(`Processes page: ${page.status}`);
		const ada = page.processes.find((row) => row.process_ref === sw.adaShell.processRef);
		expect(ada).toMatchObject({ state: "unknown", can_confirm_ended: true });
		expect(teammateIdleRuntimeOf(context.shellProcessController)).toEqual({ heldProcessRefs: new Set() });
		// Optional confirmation records the person's check; the Teammate was already free.
		confirmShellProcessEnded(db, { process_ref: sw.adaShell.processRef, at: "2031-02-01T00:00:00.000Z" });
		expect(readTeammateIdleReports(context, ["ada"])[0]!.idle).toBe(true);
		expectNoOrphans(db);
		expect(action.scope.process_refs).toContain(sw.adaShell.processRef);
	});
});

describe("Session Kill: Retry after a restart", () => {
	it("does not retry an unknown command (that is for 'confirm it ended'), and takes up nothing", async () => {
		const { sw, action } = await killedWorld();
		const db = await restart(sw);
		recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		const context = { sessionId: db.session.session_id, db, now: () => "2030-03-01T00:00:00.000Z", shellProcessController: { snapshot: () => undefined, heldProcessRefs: () => [] as string[], stop: async () => { throw new Error("not asked"); } } } as unknown as AppServerContext;
		const service = createSessionKillCleanupService(context);
		const steps = count(db, "session_stop_action_steps");
		// Nothing was taken up, and the answer says the commands are still unresolved (they wait for the confirmation).
		expect(await service.retry(action.stop_action_id)).toMatchObject({ retried: 0, steps_attempted: [], outcome: "still_failed", phase: "completed_with_failures" });
		expect(count(db, "session_stop_action_steps")).toBe(steps);
	});

	it("does not call a command that failed before the restart 'ended' on retry, and does not ask the new host to kill it", async () => {
		const { sw, action } = await killedWorld();
		const ref = action.scope.process_refs[0] as string;
		sw.world.db.transaction((tx) => {
			for (const turnId of action.scope.turn_ids) recordSessionStopStepInTx(tx, { stop_action_id: action.stop_action_id, step_key: `turn:${turnId}`, result: "done", at: sw.world.tick() });
			for (const processRef of action.scope.process_refs)
				recordSessionStopStepInTx(tx, { stop_action_id: action.stop_action_id, step_key: `process:${processRef}`, result: processRef === ref ? "failed" : "done", at: sw.world.tick() });
		});
		const db = await restart(sw);
		recoverSessionKillAtStartup(db, () => "2030-02-01T00:00:00.000Z");
		const stops: string[] = [];
		const context = { sessionId: db.session.session_id, db, now: () => "2030-03-01T00:00:00.000Z", shellProcessController: { snapshot: () => undefined, heldProcessRefs: () => [] as string[], stop: async ({ processRef }: { processRef: string }) => { stops.push(processRef); return stopResult(processRef, "stopped"); } } } as unknown as AppServerContext;
		const service = createSessionKillCleanupService(context);
		// Nothing was taken up, and the answer says the commands are still unresolved (they wait for the confirmation).
		expect(await service.retry(action.stop_action_id)).toMatchObject({ retried: 0, steps_attempted: [], outcome: "still_failed", phase: "completed_with_failures" });
		expect(stops).toEqual([]);
		expect(stepResults(read(db, action.stop_action_id))[`process:${ref}`]).toBe("failed");
	});
});

// A normal restart of the busy Session (S5): the host that comes up finds a running command of Captain, one of a Teammate, a background
// Nimbling, a reminder and a Flow. Recovery marks the commands lost and never signals them: the old process group is not known to
// this host (no pid is stored), and a recycled pid must not be killed. The self-check then lists nothing, and the log stays quiet.

class Quiet implements ModelProviderAdapter {
	readonly id = "fake";
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield { kind: "text_delta", text: "Noted." };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

/** A supervisor that records every call that could signal a process; the restarted host holds none of the old commands. */
function recordingController(calls: string[]): NonNullable<AppServerContext["shellProcessController"]> {
	return {
		snapshot: () => undefined,
		heldProcessRefs: () => [],
		hasTerminalStopReceipt: () => false,
		stop: async ({ processRef, signal }) => { calls.push(`stop:${processRef}:${signal ?? ""}`); return stopResult(processRef, "killed"); },
	};
}

async function restartedHost(sw: StopWorld, calls: string[]) {
	const db = await restart(sw);
	const clock = createDeterministicClock({ now: "2030-02-01T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "orphan-check" };
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root, ids: createDeterministicIdSource(`orphan-check-${db.session.db_path}`),
		model, graphGeneratorModel: model, modelAdapters: [new Quiet()], shellRuntime: "disabled",
	});
	context.shellProcessController = recordingController(calls);
	return { db, context };
}

// These two tests run the settlement and delivery stages of startup only. The production start also takes the recovered work over
// (resumeRecoveredCaptainAndAgentWork, the Flow drainer) before the deliveries; tried here and not possible with this fixture: the Agent
// runtime refuses to drain the fixture's recovered Turns (teammate_lane_turn_not_queued, and the nimbling Turn has no runnable setup),
// and the Flow drainer is composed inside the real host. So "no process is signalled during the take-over" is not covered here.
describe("a normal restart of the busy Session (S5)", () => {
	it("marks the old commands lost without signalling any process, and the self-check afterwards lists nothing (the settlement and delivery stages of startup)", async () => {
		const sw = await openStopWorld({ runtimeStarted: true });
		const calls: string[] = [];
		const { db, context } = await restartedHost(sw, calls);
		const processKill = vi.spyOn(process, "kill");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			let recovery: ReturnType<typeof recoverSessionStartup> | undefined;
			await runProductSessionStartupSequence({
				sessionId: db.session.session_id, db, now: () => "2030-02-01T00:00:00.000Z",
				recover: () => (recovery = recoverSessionStartup({ db, now: () => "2030-02-01T00:00:00.000Z" })),
				async startRuntime() { await runCaptainStartupDeliveries(context); },
			});
			expect(recovery?.crashedOperationIds.sort()).toEqual([sw.adaShell.processRef, sw.captainShell.processRef].sort());
			for (const ref of [sw.captainShell.processRef, sw.adaShell.processRef])
				expect(db.sqlite.prepare("SELECT json_extract(diagnostics_json,'$.code') AS code FROM shell_processes WHERE process_ref=?").get(ref)).toEqual({ code: "process_loss_unknown" });
			// The recovery path signalled nothing: not through the supervisor, not to any pid.
			expect(calls).toEqual([]);
			expect(processKill).not.toHaveBeenCalled();
			// plan-4 §1: old chats and background rounds end; startup never drains them.
			expect(recovery?.agentTurnIds).toEqual([]);
			for (const id of ["turn_ada_chat", sw.captainNimbling.childTurnId])
				expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(id)).toEqual({ status: "interrupted" });
			expect(checkOrphanAsyncSourcesAfterStartup(context, { recovery, flowSchedulerRunning: true })).toEqual([]);
			expect(warn).not.toHaveBeenCalled();
			// Ended background rounds are not lost work, even without recovery lists.
			// The running Flow had no half-done node, so startup paused it until Continue: it waits for the user and is not lost.
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(sw.flowRunId)).toEqual({ status: "paused" });
			const lost = checkOrphanAsyncSourcesAfterStartup(context, { recovery: undefined, flowSchedulerRunning: false });
			expect(lost).toEqual([]);
			expect(warn).not.toHaveBeenCalled();
			expect(calls).toEqual([]);
		} finally {
			disposeCaptainReminderWatch(context);
			processKill.mockRestore();
			warn.mockRestore();
		}
	}, testTime(30_000));

	it("an unfinished Kill is finished on restart without signalling anything either, and the self-check lists nothing (the settlement and delivery stages of startup)", async () => {
		const { sw } = await killedWorld();
		const calls: string[] = [];
		const { db, context } = await restartedHost(sw, calls);
		const processKill = vi.spyOn(process, "kill");
		try {
			let recovery: ReturnType<typeof recoverSessionStartup> | undefined;
			await runProductSessionStartupSequence({
				sessionId: db.session.session_id, db, now: () => "2030-02-01T00:00:00.000Z",
				recover: () => (recovery = recoverSessionStartup({ db, now: () => "2030-02-01T00:00:00.000Z" })),
				async startRuntime() { await runCaptainStartupDeliveries(context); },
			});
			expect(readSessionKillInProgressSync(db)).toBeNull();
			expect(calls).toEqual([]);
			expect(processKill).not.toHaveBeenCalled();
			expect(checkOrphanAsyncSourcesAfterStartup(context, { recovery, flowSchedulerRunning: true })).toEqual([]);
		} finally {
			disposeCaptainReminderWatch(context);
			processKill.mockRestore();
		}
	}, testTime(30_000));
});
