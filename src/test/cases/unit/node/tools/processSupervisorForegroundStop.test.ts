import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellProcessSupervisor } from "../../../../../tools/shell/processSupervisor";
import type { ShellCancellationReason, ShellSupervisorResult } from "../../../../../tools/shell/types";
import { waitUntil } from "../../../../support/common/wait";
import { createRealShellToolHandlers } from "../../../../../tools/builtins/shellTools";
import { createToolInvocationService } from "../../../../../tools/invocationService";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { createToolRegistry } from "../../../../../tools/registry";
import { createToolCancellationController } from "../../../../../tools/cancellation";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: mocks.spawn }));
afterEach(() => { vi.restoreAllMocks(); mocks.spawn.mockReset(); });

function controlledChild() {
	const child = Object.assign(new EventEmitter(), {
		pid: 1987654321, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
		stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
	});
	let alive = true;
	const signals: (number | string | undefined)[] = [];
	let onKill: (() => void) | undefined;
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (Math.abs(pid) !== child.pid) throw new Error(`Unexpected test pid: ${pid}`);
		if (signal === 0 && !alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
		signals.push(signal);
		if (signal === "SIGKILL") onKill?.();
		return true;
	});
	mocks.spawn.mockReturnValue(child);
	const listeners: Array<(reason: ShellCancellationReason) => void> = [];
	let reason: ShellCancellationReason | undefined;
	return {
		child, signals,
		signal: { get aborted() { return reason !== undefined; }, get reason() { return reason; }, onAbort(fn: (reason: ShellCancellationReason) => void) { listeners.push(fn); } },
		cancel(value: ShellCancellationReason = "cancelled") { reason = value; for (const fn of listeners) fn(value); },
		onKill(fn: () => void) { onKill = fn; },
		exit(code: number | null = 0, signal: NodeJS.Signals | null = null) { alive = false; child.exitCode = code; child.signalCode = signal; child.emit("exit", code, signal); },
		close() { alive = false; child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy(); child.emit("close", child.exitCode, child.signalCode); },
	};
}

async function within<T>(work: Promise<T>, ms = 500): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try { return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]); }
	finally { clearTimeout(timer); }
}

async function running(timeout?: number, ref: string | null = "process_foreground") {
	const control = controlledChild();
	const supervisor = new ShellProcessSupervisor({ killGraceMs: 5, ...{ foregroundKillWaitMs: 15 } });
	const work = supervisor.runForeground({ command: "test-owned controlled child", mode: "foreground", timeout_ms: timeout,
		output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 } }, { processRef: ref ?? undefined, cancellation: control.signal });
	await waitUntil(() => control.child.listenerCount("close") >= 2, "foreground close listeners");
	control.child.stdout.write("original output\n");
	return { control, supervisor, work };
}

describe("K33 foreground stop retains unconfirmed children", () => {
	for (const duringStart of [false, true]) it(`K13 P05: host close ${duringStart ? "during" : "before"} started persistence never spawns a command`, async () => {
		controlledChild();
		const cancellation = createToolCancellationController();
		const memory = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({ registry: createToolRegistry(createRealShellToolHandlers({ supervisor: new ShellProcessSupervisor() })), persistence: {
			allocateIds: (input) => memory.allocateIds(input),
			appendEvent(event) {
				memory.appendEvent(event);
				if (duringStart && event.event_type === "tools.tool_invocation.started") cancellation.abort("host_closing");
			},
		} });
		if (!duringStart) cancellation.abort("host_closing");
		const execution = await service.execute({ tool_id: "tool:shell.exec", input: { command: "must never spawn" }, surface: "captain_agent_tool_call", provenance: {}, cancellation });
		expect(mocks.spawn).not.toHaveBeenCalled();
		expect(execution.result.error?.code).toBe("cancelled");
		expect(JSON.stringify(execution.result)).not.toContain("host stopped");
		expect(memory.events.filter((event) => event.result)).toMatchObject([{ payload: { outcome: "cancelled" } }]);
	});

	for (const truncated of [false, true]) it(`K13 P01/P06: a confirmed foreground shutdown retains ${truncated ? "truncated" : "complete"} actual output`, async () => {
		const control = controlledChild();
		const cancellation = createToolCancellationController();
		const supervisor = new ShellProcessSupervisor({ killGraceMs: 5, foregroundKillWaitMs: 15 });
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({ registry: createToolRegistry(createRealShellToolHandlers({ supervisor })), persistence });
		const work = service.execute({ tool_id: "tool:shell.exec", input: { command: "controlled host-close command", output_limit: { max_stdout_bytes: truncated ? 32 : 1024, max_stderr_bytes: 1024 } },
			surface: "captain_agent_tool_call", provenance: {}, tool_invocation_id: "host_close", operation_id: "host_close", cancellation });
		try {
			await waitUntil(() => control.child.listenerCount("close") >= 2, "the started foreground command");
			control.child.stdout.write(truncated ? "BEGIN\n" + "x".repeat(2048) + "\nEND\n" : "BEFORE-HOST-CLOSE\n");
			cancellation.abort("host_closing");
			control.exit(null, "SIGTERM"); control.close();
			const execution = await work;
			expect(execution.result).toMatchObject({ ok: false, error: { code: "shell_host_closing" }, structured: { exit_code: null, signal: "SIGTERM", stdout_truncated: truncated } });
			expect(execution.result.modelText).toContain("The host stopped this shell command while it was shutting down. The command was not started again.");
			if (truncated) {
				expect(execution.result.modelText).toContain("the middle is omitted.");
				expect(execution.result.modelText).toContain("END");
				expect(execution.result.modelText!.length).toBeLessThan(1024);
			} else expect(execution.result.modelText).toContain("BEFORE-HOST-CLOSE");
			expect(persistence.events.filter((event) => event.result)).toMatchObject([{ event_type: "tools.tool_invocation.failed", payload: { outcome: "failure" } }]);
			expect(supervisor.listHeldProcessRefs()).toEqual([]);
		} finally { control.exit(); control.close(); await work; }
	});

	it("K13 P03: a shutdown before spawn never claims that the host stopped a command", async () => {
		const control = controlledChild();
		control.cancel("host_closing");
		const supervisor = new ShellProcessSupervisor();
		const result = await supervisor.runForeground({ command: "must not spawn", mode: "foreground", output_limit: { max_stdout_bytes: 1000, max_stderr_bytes: 1000 } }, { cancellation: control.signal });
		expect(mocks.spawn).not.toHaveBeenCalled();
		expect(result).toMatchObject({ error: { code: "tool_cancelled" } });
		expect(result.error?.message).not.toContain("host stopped");
	});

	it("K13 P04: storage failure retains the original confirmed result without a generic fallback", async () => {
		const control = controlledChild();
		const cancellation = createToolCancellationController();
		const supervisor = new ShellProcessSupervisor({ killGraceMs: 5, foregroundKillWaitMs: 15 });
		const memory = createInMemoryToolInvocationPersistence();
		const attempts: Array<string | undefined> = [];
		let allow = false;
		const service = createToolInvocationService({ registry: createToolRegistry(createRealShellToolHandlers({ supervisor })), persistence: {
			allocateIds: (input) => memory.allocateIds(input),
			appendEvent(event) {
				if (event.result) { attempts.push(event.result.error?.code); if (!allow) throw new Error("controlled confirmed-result write failure"); }
				memory.appendEvent(event);
			},
		} });
		const work = service.execute({ tool_id: "tool:shell.exec", input: { command: "controlled confirmed stop" }, surface: "captain_agent_tool_call", provenance: {}, tool_invocation_id: "confirmed_write", operation_id: "confirmed_write", cancellation });
		try {
			await waitUntil(() => control.child.listenerCount("close") >= 2, "the confirmed-write command");
			cancellation.abort("host_closing"); control.exit(null, "SIGTERM"); control.close();
			expect((await work).result.error?.code).toBe("tool_terminal_persistence_failed");
			expect(service.hasPendingTerminalPersistenceCleanups!()).toBe(true);
			expect((await service.retryPendingTerminalPersistenceCleanups()).pending).toMatchObject([{ resource_kind: "host_closing_shell_result", resource_id: "confirmed_write" }]);
			expect(attempts.every((code) => code === "shell_host_closing")).toBe(true);
			allow = true;
			expect((await service.retryPendingTerminalPersistenceCleanups()).pending).toEqual([]);
			expect(memory.events.filter((event) => event.result)).toMatchObject([{ result: { error: { code: "shell_host_closing" }, structured: { signal: "SIGTERM" } } }]);
		} finally { allow = true; control.exit(); control.close(); await work; await service.retryPendingTerminalPersistenceCleanups(); }
	});

	for (const reason of ["timeout", "cancelled", "interrupted", "host_closing"] as const) it(`F01/F02: ${reason} returns a bounded failure and retains the exact child`, async () => {
		const { control, supervisor, work } = await running(reason === "timeout" ? 20 : undefined);
		try {
			if (reason !== "timeout") control.cancel(reason);
			const result = await within(work);
			expect(result, "must return after SIGKILL even when no close arrives").toBeDefined();
			const cause = reason === "timeout" ? "timed out after 20 ms" : reason === "host_closing" ? "host closing" : "cancelled";
			expect(result).toMatchObject({ mode: "foreground", status: "failed", exit_code: null, signal: null,
				stdout: { text: "original output\n" }, error: { code: "shell_close_unconfirmed", message: `No confirmation that the process closed was received within 15 ms after SIGKILL was requested (${cause}). The host still holds this command; whether it has stopped is not confirmed.` } });
			expect(control.signals).toContain("SIGTERM");
			expect(control.signals).toContain("SIGKILL");
			expect(supervisor.listHeldProcessRefs()).toEqual(["process_foreground"]);
			expect(supervisor.snapshot("process_foreground")).toMatchObject({ exit_code: null, signal: null, stdout: { text: "" } });
			control.child.stdout.write("late output must be discarded");
			expect(supervisor.snapshot("process_foreground")?.stdout.text).toBe("");
			const stopped = await supervisor.stop("process_foreground");
			expect(stopped.status).toBe("kill_failed");
			expect(supervisor.listHeldProcessRefs()).toEqual(["process_foreground"]);
		} finally { control.exit(null, "SIGKILL"); control.close(); await work; }
		expect(supervisor.listHeldProcessRefs()).toEqual([]);
	});

	it("F02: close before the deadline retains the ordinary cancellation result", async () => {
		const { control, supervisor, work } = await running();
		try {
			control.onKill(() => { control.exit(null, "SIGKILL"); control.close(); });
			control.cancel("interrupted");
			expect(await within(work)).toMatchObject({ error: { code: "tool_interrupted" }, signal: "SIGKILL" });
			expect(supervisor.listHeldProcessRefs()).toEqual([]);
		} finally { control.close(); await work; }
	});

	for (const closeFirst of [true, false]) it(`F03/F04: ${closeFirst ? "close" : "deadline"} wins one result; late close cannot create a background notice`, async () => {
		const { control, supervisor, work } = await running();
		const results: ShellSupervisorResult[] = [];
		void work.then((result) => results.push(result));
		const natural = vi.fn();
		const unsubscribe = supervisor.subscribeNaturalExits(natural);
		let late: ReturnType<typeof setTimeout> | undefined;
		try {
			const close = () => { control.exit(null, "SIGKILL"); control.close(); };
			control.onKill(() => {
				const schedule = () => { late = setTimeout(close, 15); };
				if (closeFirst) schedule(); else queueMicrotask(schedule);
			});
			control.cancel();
			const result = await within(work);
			expect(result).toBeDefined();
			expect(result?.error?.code).toBe(closeFirst ? "tool_cancelled" : "shell_close_unconfirmed");
			const original = JSON.stringify(result);
			await waitUntil(() => control.child.exitCode !== null || control.child.signalCode !== null, "late child exit");
			control.close();
			expect(results).toHaveLength(1);
			expect(JSON.stringify(result)).toBe(original);
			expect(natural).not.toHaveBeenCalled();
			expect(supervisor.listExitedProcesses()).toEqual([]);
			expect(supervisor.listHeldProcessRefs()).toEqual([]);
		} finally { clearTimeout(late); unsubscribe(); control.close(); await work; }
	});

	it("F05: an observed exit with open pipes stays held until cleanup destroys only those pipes", async () => {
		const { control, supervisor, work } = await running();
		try {
			control.exit(0);
			control.cancel();
			expect(await within(work)).toMatchObject({ error: { code: "shell_close_unconfirmed" }, exit_code: 0, signal: null });
			expect(supervisor.listHeldProcessRefs()).toEqual(["process_foreground"]);
			expect(await supervisor.stop("process_foreground")).toMatchObject({ found: true, status: "exited", exit_code: 0 });
			expect(control.child.stdout.destroyed).toBe(true);
			expect(control.child.stderr.destroyed).toBe(true);
			expect(supervisor.listHeldProcessRefs()).toEqual([]);
		} finally { control.close(); await work; }
	});

	it("F01: a direct call without a ref still has a cleanup owner", async () => {
		const { control, supervisor, work } = await running(undefined, null);
		try {
			control.cancel();
			expect(await within(work)).toMatchObject({ error: { code: "shell_close_unconfirmed" } });
			expect(supervisor.listHeldProcessRefs()).toHaveLength(1);
		} finally { control.exit(); control.close(); await work; }
		expect(supervisor.listHeldProcessRefs()).toEqual([]);
	});

	it("F07: failed primary and fallback terminal writes retain the real supervisor's child and a retryable cleanup obligation", async () => {
		const control = controlledChild();
		const supervisor = new ShellProcessSupervisor({ killGraceMs: 5, foregroundKillWaitMs: 15 });
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({ registry: createToolRegistry(createRealShellToolHandlers({ supervisor })), persistence: {
			allocateIds: (input) => persistence.allocateIds(input),
			appendEvent: (event) => {
				if (event.event_type !== "tools.tool_invocation.started") throw new Error("controlled terminal storage failure");
				return persistence.appendEvent(event);
			},
		} });
		const work = service.execute({ tool_id: "tool:shell.exec", input: { command: "controlled command", timeout_ms: 20 },
			surface: "captain_agent_tool_call", provenance: {}, tool_invocation_id: "write_failure", operation_id: "write_failure" });
		try {
			expect((await within(work))?.result).toMatchObject({ ok: false, error: { code: "tool_terminal_persistence_failed" } });
			expect(supervisor.listHeldProcessRefs()).toEqual(["process_write_failure"]);
			expect(service.hasPendingTerminalPersistenceCleanups!()).toBe(true);
			expect((await service.retryPendingTerminalPersistenceCleanups()).pending).toMatchObject([{ resource_id: "process_write_failure", status: "retained" }]);
			control.exit(null, "SIGKILL"); control.close();
			expect((await service.retryPendingTerminalPersistenceCleanups()).pending).toEqual([]);
			expect(supervisor.listHeldProcessRefs()).toEqual([]);
		} finally { control.exit(); control.close(); await work; }
	});
});
