import { afterEach, describe, expect, it } from "vitest";

import { postSessionStopRoute } from "../../../../../server";
import type { AppServerContext } from "../../../../../server";
import { createSessionKillCleanupService } from "../../../../../server/sessions/sessionKillCleanup";
import { resetShellProcessRuntimeStateForTests, setShellProcessHostStartedAtForTests } from "../../../../../server/operations/shellProcessRuntimeState";
import { shellStopFacts } from "../../../../../execution";
import { listSessionStopActionsSync, readShellProcessEndConfirmationSync, readSessionStopActionSync, submitSessionStop, type SessionStopActionDto } from "../../../../../storage";
import { ShellProcessSupervisor, type ProcessSupervisorObservedChild } from "../../../../../tools/shell/processSupervisor";
import { nodeCommand } from "../../../../support/harnesses/toolsHarness";
import { killBody, stepResults, until } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { openStopWorld, type StopWorld } from "../../../../support/fixtures/storage/sessionStopFixture";

// The Kill's cleanup kills real operating-system processes
// through the real ProcessSupervisor. The Session facts are real rows (the two commands the fixture records), each backed by a real
// Node child; the model and the Agents' runtimes are not involved. Every child is started by the test, recorded, and killed again at
// the end of the test whatever happened (the afterEach asserts none is left). Clock: 2030-01-01.

const children: ProcessSupervisorObservedChild[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

afterEach(() => {
	const leftover = children.filter((child) => alive(child.pid));
	for (const child of leftover) { try { process.kill(child.process_group_id ? -child.process_group_id : child.pid, "SIGKILL"); } catch { /* already gone */ } }
	children.length = 0;
	shellStopFacts.reset();
	resetShellProcessRuntimeStateForTests();
	expect(leftover.map((child) => child.pid), "a test child process was still alive at the end of the test").toEqual([]);
});

async function realWorld(options: { script?: Record<string, string> } = {}) {
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
	const sw: StopWorld = await openStopWorld();
	const supervisor = new ShellProcessSupervisor({
		killGraceMs: 300,
		spawnObserver: { prepareSpawn: () => ({ environment: {}, spawned: (child) => { children.push(child); } }) },
	});
	const scripts = options.script ?? {};
	for (const ref of [sw.adaShell.processRef, sw.captainShell.processRef]) {
		const started = await supervisor.startAsync(
			{ command: `exec ${nodeCommand(scripts[ref] ?? "setInterval(() => {}, 1000);")}`, mode: "background", ui_visibility: "visible", readiness: { kind: "process_started" }, output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 } },
			{ processRef: ref },
		);
		expect(started.status, `start ${ref}`).not.toBe("failed");
	}
	const pids = new Map(children.map((child) => [child.process_ref as string, child.pid]));
	const context = {
		sessionId: sw.world.db.session.session_id,
		db: sw.world.db,
		now: () => sw.world.tick(),
		shellProcessController: {
			snapshot: (ref: string) => supervisor.snapshot(ref),
			heldProcessRefs: () => supervisor.listHeldProcessRefs(),
			hasTerminalStopReceipt: (ref: string) => supervisor.hasTerminalStopReceipt(ref),
			stop: ({ processRef, signal }: { processRef: string; signal?: string }) => supervisor.stop(processRef, (signal ?? "SIGTERM") as NodeJS.Signals),
		},
	} as unknown as AppServerContext;
	const runs: Promise<void>[] = [];
	const real = createSessionKillCleanupService(context);
	context.sessionKillCleanupService = { run: (id) => { const work = real.run(id); runs.push(work); return work; }, retry: (id) => real.retry(id) };
	return { sw, supervisor, context, pids, settle: () => Promise.all(runs) };
}

const read = (sw: StopWorld, id: string) => readSessionStopActionSync(sw.world.db, id) as SessionStopActionDto;

describe("Session Kill cleanup with real processes", () => {
	it("kills both real background processes, leaves the host holding nothing, and writes done with an end confirmation", async () => {
		const w = await realWorld();
		for (const pid of w.pids.values()) expect(alive(pid)).toBe(true);
		await postSessionStopRoute(w.context, { sessionId: w.context.sessionId, action: "kill" }, killBody("kill_real"));
		await w.settle();
		const action = listSessionStopActionsSync(w.sw.world.db)[0] as SessionStopActionDto;
		expect(action.phase).toBe("completed");
		for (const [ref, pid] of w.pids) {
			await until(() => !alive(pid), `process ${ref} to be gone`);
			expect(stepResults(action)[`process:${ref}`]).toBe("done");
			expect(readShellProcessEndConfirmationSync(w.sw.world.db, ref)).toMatchObject({ confirmed_by: "system" });
		}
		expect(w.supervisor.listHeldProcessRefs()).toEqual([]);
	});

	it("kills a process that ignores the polite signal (it is escalated) and still records done", async () => {
		const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
		// The fixture's two commands have these fixed refs.
		const w = await realWorld({ script: { process_captain_bg_shell: stubborn, process_ada_bg_shell: stubborn } });
		await postSessionStopRoute(w.context, { sessionId: w.context.sessionId, action: "kill" }, killBody("kill_stubborn"));
		await w.settle();
		const action = listSessionStopActionsSync(w.sw.world.db)[0] as SessionStopActionDto;
		expect(action.phase).toBe("completed");
		for (const pid of w.pids.values()) await until(() => !alive(pid), "the stubborn process to be gone");
		for (const ref of w.pids.keys()) expect(stepResults(action)[`process:${ref}`]).toBe("done");
	});

	it("records already_ended for a process that ended by itself after the Kill's transaction, and still kills the other one", async () => {
		const w = await realWorld();
		// The Kill's transaction (which fences every command) is committed by the route's storage call; the cleanup runs after the
		// process went away on its own and the host's exit observer let go of it.
		const result = submitSessionStop(w.sw.world.db, { kind: "kill", client_command_id: "kill_natural", requested_by: { kind: "user" }, now: w.sw.world.tick() });
		expect(result.kind).toBe("applied");
		const endedRef = w.sw.adaShell.processRef;
		process.kill(w.pids.get(endedRef) as number, "SIGKILL");
		await until(() => !alive(w.pids.get(endedRef) as number), "the process to end by itself");
		await until(() => w.supervisor.snapshot(endedRef)?.status === "exited", "the supervisor to see the exit");
		w.supervisor.forgetExitedProcess(endedRef);
		expect(w.supervisor.snapshot(endedRef)).toBeUndefined();
		const id = (result as { action: SessionStopActionDto }).action.stop_action_id;
		await w.context.sessionKillCleanupService!.run(id);
		const action = read(w.sw, id);
		expect(action.phase).toBe("completed");
		expect(stepResults(action)[`process:${endedRef}`]).toBe("already_ended");
		expect(stepResults(action)[`process:${w.sw.captainShell.processRef}`]).toBe("done");
		expect(alive(w.pids.get(w.sw.captainShell.processRef) as number)).toBe(false);
	});
});
