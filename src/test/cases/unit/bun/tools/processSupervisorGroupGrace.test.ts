import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createShellProcessCleanupService } from "../../../../../execution";
import { markManagedShellRunning, startManagedShell } from "../../../../../storage";
import { ShellProcessSupervisor } from "../../../../../tools";
import type { ProcessSupervisorObservedChild } from "../../../../../tools/shell/processSupervisor";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { addTurn, finishTool, openIdleWorld, CAPTAIN_HANDLE, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { nodeCommand, shellQuote } from "../../../../support/harnesses/toolsHarness";

const processRef = "process_group_grace";
const outputLimit = { max_stdout_bytes: 1024, max_stderr_bytes: 1024 };

function groupAlive(pgid: number): boolean {
	try { process.kill(-pgid, 0); return true; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

async function withGroup(
	mode: "shell_exited" | "shell_waiting" | "term_ignored" | "foreground",
	run: (group: {
		supervisor: ShellProcessSupervisor;
		command: string;
		ready(): Promise<void>;
		control(): ProcessSupervisorObservedChild;
		completed(): boolean;
		received(): boolean;
		track<T>(work: Promise<T>): Promise<T>;
	}) => Promise<void>,
	options: { killGraceMs?: number } = {},
): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-item20-"));
	const readyPath = join(root, "ready");
	const receivedPath = join(root, "term-received");
	const completedPath = join(root, "term-completed");
	let child: ProcessSupervisorObservedChild | undefined;
	let shellClosed = false;
	const pending: Promise<unknown>[] = [];
	const supervisor = new ShellProcessSupervisor({
		killGraceMs: options.killGraceMs ?? testTime(2000),
		spawnObserver: { prepareSpawn: () => ({
			environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			spawned: (value) => { child = value; },
			exited: () => { shellClosed = true; },
		}) },
	});
	const worker = nodeCommand(`
		const { writeFileSync } = require("node:fs");
		process.on("SIGTERM", () => {
			writeFileSync(${JSON.stringify(receivedPath)}, "SIGTERM");
			if (${JSON.stringify(mode)} === "term_ignored") return;
			setTimeout(() => {
				writeFileSync(${JSON.stringify(completedPath)}, "cleanup completed");
				process.exit(0);
			}, ${testTime(150)});
		});
		setInterval(() => {}, ${testTime(1000)});
		writeFileSync(${JSON.stringify(readyPath)}, String(process.pid));
	`);
	// Redirecting the background worker's pipes lets the shell's close be observed independently of that worker.
	const background = `${worker} > /dev/null 2>&1 &`;
	const command = mode === "shell_exited"
		? `${background} while [ ! -f ${shellQuote(readyPath)} ]; do sleep 0.01; done; exit 0`
		: mode === "shell_waiting"
			// Let the child's handler start before the shell closes; its delayed cleanup must still get the remaining grace.
			? `trap ${shellQuote(`while [ ! -f ${shellQuote(receivedPath)} ]; do sleep 0.01; done; exit 0`)} TERM; ${background} wait`
			: mode === "term_ignored"
				? `trap '' TERM; ${background} wait`
				: `${worker} & wait`;
	const control = () => {
		if (!child) throw new Error("Supervisor did not publish the real child control.");
		return child;
	};
	try {
		await run({
			supervisor, command, control,
			completed: () => existsSync(completedPath),
			received: () => existsSync(receivedPath),
			track: (work) => { pending.push(work); return work; },
			async ready() {
				await waitUntil(() => existsSync(readyPath) && readFileSync(readyPath, "utf8").trim() !== "", "the child installs its SIGTERM handler");
				const workerPid = Number(readFileSync(readyPath, "utf8"));
				const pgid = Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(workerPid)], { encoding: "utf8" }).trim());
				expect(pgid).toBe(control().pid);
				expect(control().process_group_id).toBe(pgid);
				expect(groupAlive(pgid)).toBe(true);
				if (mode === "shell_exited") await waitUntil(() => shellClosed, "the shell exits before stopping its surviving group");
				else expect(shellClosed).toBe(false);
				console.info(`item20 fixture: root=${root} shell=${control().pid} child=${workerPid} pgid=${pgid} shellClosed=${shellClosed}`);
			},
		});
	} finally {
		try {
			const pgid = child?.pid;
			if (pgid !== undefined && groupAlive(pgid)) {
				try { process.kill(-pgid, "SIGKILL"); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
			}
			if (pgid !== undefined) await waitUntil(() => !groupAlive(pgid), "the exact test-owned process group disappears");
			await Promise.allSettled(pending);
			expect(child?.isTreeAlive() ?? false).toBe(false);
			console.info(`item20 cleanup: root=${root} pgid=${child?.pid ?? "not spawned"} groupGone=true`);
		} finally {
			rmSync(root, { recursive: true, force: true });
			expect(existsSync(root)).toBe(false);
		}
	}
}

describe.skipIf(process.platform === "win32")("SIGTERM grace belongs to the entire owned process group", () => {
	it.each(["shell_exited", "shell_waiting"] as const)("background stop lets the child finish cleanup when %s", async (mode) => {
		await withGroup(mode, async (group) => {
			const started = await group.supervisor.startAsync({ command: group.command, mode: "background", readiness: { kind: "process_started" }, output_limit: outputLimit }, { processRef });
			expect(started.status).toBe("ready");
			await group.ready();
			const result = await group.supervisor.stop(processRef);
			expect.soft(group.completed(), "the child must write its cleanup completion marker during SIGTERM grace").toBe(true);
			expect.soft(group.received(), "the surviving child must receive SIGTERM").toBe(true);
			expect(result.found).toBe(true);
			expect(result.status).not.toBe("kill_failed");
			expect(group.control().isTreeAlive()).toBe(false);
			expect(group.supervisor.snapshot(processRef)).toBeUndefined();
		});
	});

	it("session-close shell cleanup gives a surviving background child its SIGTERM grace", async () => {
		const world = await openIdleWorld();
		await withGroup("shell_exited", async (group) => {
			const turn = addTurn(world, CAPTAIN_HANDLE, "group_grace");
			const toolId = startTool(world, turn, "group_grace", "tool:shell.exec", { command: group.command, mode: "background" });
			const started = await group.supervisor.startAsync({ command: group.command, mode: "background", readiness: { kind: "process_started" }, output_limit: outputLimit }, { processRef });
			expect(started.status).toBe("ready");
			finishTool(world, toolId, { process_ref: processRef });
			startManagedShell(world.db, { process_ref: processRef, origin_tool_invocation_id: toolId, command: group.command, created_at: world.tick() });
			markManagedShellRunning(world.db, processRef, { started_at: world.tick() });
			await group.ready();
			// The same cleanup service and reason used by closeProductSessionRuntime, backed by real stored command facts.
			const cleanup = createShellProcessCleanupService({ db: world.db, now: world.tick, shellProcessController: {
				snapshot: (ref) => group.supervisor.snapshot(ref),
				stop: ({ processRef, signal }) => group.supervisor.stop(processRef, (signal ?? "SIGTERM") as NodeJS.Signals),
			} });
			const result = await cleanup.cleanupManagedProcesses({ reason: "session_close" });
			expect.soft(group.completed(), "session close must allow the child's SIGTERM cleanup marker").toBe(true);
			expect.soft(group.received()).toBe(true);
			expect(result.failures ?? []).toEqual([]);
			// The shell itself had already exited, so the existing stop status stays "exited"; only the rest of its group was stopped.
			expect(result.observations).toContainEqual(expect.objectContaining({ processRef, status: "exited" }));
			expect(group.control().isTreeAlive()).toBe(false);
			expect(group.supervisor.listHeldProcessRefs()).toEqual([]);
		});
	});

	it("the observer stop callback without a process ref waits for the surviving child, too", async () => {
		await withGroup("shell_exited", async (group) => {
			const result = await group.supervisor.runForeground({ command: group.command, mode: "foreground", output_limit: outputLimit });
			expect(result.exit_code).toBe(0);
			await group.ready();
			expect(group.control().process_ref).toBeNull();
			await group.control().stop();
			expect.soft(group.completed(), "observer cleanup must wait for the child's SIGTERM completion marker").toBe(true);
			expect.soft(group.received()).toBe(true);
			expect(group.control().isTreeAlive()).toBe(false);
		});
	});

	it("escalates to SIGKILL after grace when group members ignore SIGTERM and confirms the whole group is gone", async () => {
		const killGraceMs = testTime(200);
		await withGroup("term_ignored", async (group) => {
			const started = await group.supervisor.startAsync({ command: group.command, mode: "background", readiness: { kind: "process_started" }, output_limit: outputLimit }, { processRef });
			expect(started.status).toBe("ready");
			await group.ready();
			const before = performance.now();
			const result = await group.supervisor.stop(processRef);
			const elapsedMs = performance.now() - before;
			expect(group.received(), "the child handles SIGTERM without exiting").toBe(true);
			expect(group.completed()).toBe(false);
			// Allow a small timer-resolution margin while rejecting escalation as soon as TERM is sent.
			expect(elapsedMs).toBeGreaterThanOrEqual(killGraceMs - testTime(5));
			expect(result).toMatchObject({ found: true, stop_signal: "SIGTERM", escalated: true, signal: "SIGKILL" });
			expect(result.status).not.toBe("kill_failed");
			expect(group.control().isTreeAlive()).toBe(false);
			expect(group.supervisor.snapshot(processRef)).toBeUndefined();
			console.info(`item20 escalation: graceMs=${killGraceMs} elapsedMs=${elapsedMs.toFixed(1)} status=${result.status} escalated=${result.escalated} signal=${result.signal}`);
		}, { killGraceMs });
	});

	it("foreground timeout already gives the child time to finish its SIGTERM cleanup", async () => {
		await withGroup("foreground", async (group) => {
			const work = group.track(group.supervisor.runForeground({ command: group.command, mode: "foreground", timeout_ms: testTime(300), output_limit: outputLimit }));
			await group.ready();
			const result = await work;
			expect(group.received()).toBe(true);
			expect(group.completed()).toBe(true);
			expect(result.timed_out).toBe(true);
			expect(result.error).toBeUndefined();
			await waitUntil(() => !group.control().isTreeAlive(), "the foreground command's whole group disappears");
		});
	});
});
