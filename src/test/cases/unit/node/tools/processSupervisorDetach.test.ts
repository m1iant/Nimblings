import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ShellProcessSupervisor } from "../../../../../tools";
import type { ShellExecInput } from "../../../../../tools";
import { testTime } from "../../../../support/common/testTime";

type ShellCancellationReason = "cancelled" | "interrupted";

// A running foreground command can be released into a managed background process.

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		// A test that failed halfway leaves its command waiting for a barrier that will never come: end it.
		try { const pid = Number(readFileSync(join(dir, "pid"), "utf8").trim()); if (alive(pid)) { try { process.kill(-pid, "SIGKILL"); } catch { process.kill(pid, "SIGKILL"); } } } catch { /* no command was started, or it ended */ }
		rmSync(dir, { recursive: true, force: true });
	}
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (condition: () => boolean, label: string, timeoutMs = 5000) => {
	const deadline = Date.now() + testTime(timeoutMs);
	while (!condition()) { if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`); await new Promise((resolve) => setTimeout(resolve, 10)); }
};
function workspace() {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-supervisor-detach-"));
	dirs.push(dir);
	return dir;
}
const input = (dir: string, extra: Partial<ShellExecInput> = {}): ShellExecInput => ({
	command: `sh -c 'echo $$ > ${dir}/pid; while [ ! -f ${dir}/barrier ]; do sleep 0.05; done; echo late > ${dir}/sentinel'`,
	mode: "foreground", output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 }, ...extra,
});
function abortable() {
	const listeners: Array<(reason: ShellCancellationReason) => void> = [];
	let reason: ShellCancellationReason | undefined;
	return {
		signal: { get aborted() { return reason !== undefined; }, get reason() { return reason; }, onAbort(listener: (value: ShellCancellationReason) => void) { listeners.push(listener); } },
		abort(value: ShellCancellationReason) { reason = value; for (const listener of listeners) listener(value); },
	};
}

describe("ProcessSupervisor.detachForeground", () => {
	it("releases a running foreground command as a managed process; the call's promise returns an async-style result", async () => {
		const dir = workspace();
		const supervisor = new ShellProcessSupervisor();
		const run = supervisor.runForeground(input(dir), { processRef: "process_t1" });
		await until(() => existsSync(join(dir, "pid")), "the command to start");
		const pid = Number(readFileSync(join(dir, "pid"), "utf8").trim());
		let before = 0;
		expect(supervisor.detachForeground("process_t1", () => { before += 1; return true; })).toBe("detached");
		expect(before).toBe(1);
		const result = await run;
		expect(result).toMatchObject({ mode: "background", process_ref: "process_t1", status: "ready", moved_to_background: true });
		expect(supervisor.snapshot("process_t1")).toMatchObject({ process_ref: "process_t1", status: "ready" });
		expect(supervisor.listHeldProcessRefs()).toContain("process_t1");
		expect(alive(pid)).toBe(true);
		// It is an ordinary managed process now: it ends by itself, and Stop works.
		writeFileSync(join(dir, "barrier"), "open");
		await until(() => existsSync(join(dir, "sentinel")), "the command to finish");
		await until(() => supervisor.snapshot("process_t1")?.status === "exited", "the exit to be seen");
		expect(supervisor.listExitedProcesses().map((entry) => entry.process_ref)).toContain("process_t1");
	});

	it("is not stopped by a later cancellation or by the foreground time limit, but Stop still stops it", async () => {
		const dir = workspace();
		const supervisor = new ShellProcessSupervisor();
		const cancel = abortable();
		const run = supervisor.runForeground(input(dir, { timeout_ms: 300 }), { processRef: "process_t2", cancellation: cancel.signal });
		await until(() => existsSync(join(dir, "pid")), "the command to start");
		const pid = Number(readFileSync(join(dir, "pid"), "utf8").trim());
		expect(supervisor.detachForeground("process_t2", () => true)).toBe("detached");
		await run;
		cancel.abort("interrupted");
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(alive(pid)).toBe(true);
		expect(supervisor.snapshot("process_t2")?.status).toBe("ready");
		const stopped = await supervisor.stop("process_t2");
		expect(["stopped", "killed"]).toContain(stopped.status);
		await until(() => !alive(pid), "the process to end");
		writeFileSync(join(dir, "barrier"), "open");
	});

	it("does nothing for a command that is not a running foreground command, and does not release when the callback says no", async () => {
		const dir = workspace();
		const supervisor = new ShellProcessSupervisor();
		expect(supervisor.detachForeground("process_none", () => true)).toBe("not_foreground");
		const run = supervisor.runForeground(input(dir), { processRef: "process_t3" });
		await until(() => existsSync(join(dir, "pid")), "the command to start");
		const pid = Number(readFileSync(join(dir, "pid"), "utf8").trim());
		expect(supervisor.detachForeground("process_t3", () => false)).toBe("refused");
		expect(supervisor.snapshot("process_t3")).toBeUndefined();
		// Still a foreground command: it ends with the barrier and returns its ordinary exit result.
		writeFileSync(join(dir, "barrier"), "open");
		expect(await run).toMatchObject({ mode: "foreground", exit_code: 0 });
		expect(supervisor.detachForeground("process_t3", () => true)).toBe("not_foreground");
		expect(alive(pid)).toBe(false);
	});

	it("a command that is already stopping cannot be released", async () => {
		const dir = workspace();
		const supervisor = new ShellProcessSupervisor();
		const cancel = abortable();
		const run = supervisor.runForeground(input(dir), { processRef: "process_t4", cancellation: cancel.signal });
		await until(() => existsSync(join(dir, "pid")), "the command to start");
		cancel.abort("interrupted");
		expect(supervisor.detachForeground("process_t4", () => true)).toBe("not_foreground");
		expect(await run).toMatchObject({ mode: "foreground", error: { code: "tool_interrupted" } });
	});
});
