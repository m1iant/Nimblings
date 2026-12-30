import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createRealShellToolHandlers, ShellProcessSupervisor, withAgentShellDefaultTimeout } from "../../../../../tools";
import type { ShellExecInput, ToolExecutionContext } from "../../../../../tools";

// Handback. A foreground shell.exec with handback_seconds (30 to 1000) is handed back as a
// background command when that time has passed and it is still running. It reuses the "move to background" release.

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		try { const pid = Number(readFileSync(join(dir, "pid"), "utf8").trim()); try { process.kill(-pid, "SIGKILL"); } catch { process.kill(pid, "SIGKILL"); } } catch { /* never started, or ended */ }
		rmSync(dir, { recursive: true, force: true });
	}
});
const until = async (condition: () => boolean, label: string, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) { if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`); await new Promise((resolve) => setTimeout(resolve, 10)); }
};
function workspace() {
	const dir = mkdtempSync(join(tmpdir(), "nimblings-handback-"));
	dirs.push(dir);
	return dir;
}
const waitingCommand = (dir: string) => `sh -c 'echo $$ > ${dir}/pid; while [ ! -f ${dir}/barrier ]; do sleep 0.05; done; echo done > ${dir}/sentinel'`;
const context = (id = "tool_invocation_hb"): ToolExecutionContext => ({ tool_invocation_id: id, operation_id: `operation_${id}`, surface: "captain_agent_tool_call", provenance: {} });

/** A timer the test fires by hand, so nothing waits 30 real seconds. */
function manualTimer() {
	const armed: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
	return {
		armed,
		schedule: (run: () => void, delayMs: number) => { const entry = { run, delayMs, cancelled: false }; armed.push(entry); return () => { entry.cancelled = true; }; },
	};
}

describe("shell.exec handback_seconds", () => {
	it("is in the schema and the description of the real shell, and takes only whole seconds from 30 to 1000", () => {
		const [handler] = createRealShellToolHandlers();
		const properties = (handler!.spec.input_schema as { properties: Record<string, unknown> }).properties;
		expect(properties.handback_seconds).toMatchObject({ type: "integer" });
		expect(handler!.spec.description).toContain("handback_seconds");
		expect(handler!.validate?.({ command: "x", handback_seconds: 30 }, context())).toMatchObject({ handback_seconds: 30 });
		expect(handler!.validate?.({ command: "x", handback_seconds: 1000 }, context())).toMatchObject({ handback_seconds: 1000 });
		for (const bad of [29, 1001, 60.5, "60", null, true])
			expect(() => handler!.validate?.({ command: "x", handback_seconds: bad } as never, context())).toThrow(expect.objectContaining({ code: "tool_input_invalid" }));
		expect(() => handler!.validate?.({ command: "x", mode: "background", handback_seconds: 60 }, context())).toThrow(expect.objectContaining({ code: "tool_input_invalid" }));
	});

	it("is refused when the call is made, before anything starts, where a background command is refused", async () => {
		const dir = workspace();
		const seen: unknown[] = [];
		const [handler] = createRealShellToolHandlers({
			backgroundDenial: (ignoredContext, what) => { seen.push(what); return { code: "background_not_allowed_in_graph", message: "handback_seconds is not available inside a graph node." }; },
			handback: { record: () => true },
		});
		const input = handler!.validate?.({ command: waitingCommand(dir), handback_seconds: 60 }, context()) as ShellExecInput;
		const result = await handler!.execute(input, context());
		expect(result).toMatchObject({ ok: false, error: { code: "background_not_allowed_in_graph" } });
		expect(seen).toEqual(["handback"]);
		expect(existsSync(join(dir, "pid"))).toBe(false);
	});

	it("says so correctably when the host has no way to record a handback", async () => {
		const dir = workspace();
		const [handler] = createRealShellToolHandlers();
		const input = handler!.validate?.({ command: waitingCommand(dir), handback_seconds: 60 }, context()) as ShellExecInput;
		expect(await handler!.execute(input, context())).toMatchObject({ ok: false, error: { code: "handback_unavailable" } });
		expect(existsSync(join(dir, "pid"))).toBe(false);
	});

	it("hands a still-running command back as a background command when the time is up, and says what happened", async () => {
		const dir = workspace();
		const supervisor = new ShellProcessSupervisor();
		const timer = manualTimer();
		const recorded: string[] = [];
		const [handler] = createRealShellToolHandlers({
			supervisor,
			handback: { record: (ctx) => { recorded.push(ctx.tool_invocation_id); return true; }, schedule: timer.schedule },
		});
		const call = context("tool_invocation_hb1");
		const input = handler!.validate?.({ command: waitingCommand(dir), handback_seconds: 300 }, call) as ShellExecInput;
		const running = handler!.execute(input, call);
		await until(() => existsSync(join(dir, "pid")) && timer.armed.length === 1, "the command and the timer");
		expect(timer.armed[0]!.delayMs).toBe(300_000);
		timer.armed[0]!.run();
		const result = await running;
		expect(recorded).toEqual(["tool_invocation_hb1"]);
		expect(result).toMatchObject({ ok: true, structured: { mode: "background", moved_to_background: true, handed_back: true, process_ref: "process_tool_invocation_hb1" } });
		const text = (result as { modelText: string }).modelText;
		expect(text).toContain("300 seconds");
		expect(text).toContain("process_tool_invocation_hb1");
		expect(text).toContain("runtime notice");
		expect(text).not.toContain("The user moved");
		// The process was not stopped: it is a managed background process now, and ends by itself.
		expect(supervisor.listHeldProcessRefs()).toContain("process_tool_invocation_hb1");
		writeFileSync(join(dir, "barrier"), "open");
		await until(() => existsSync(join(dir, "sentinel")), "the command to finish on its own");
	});

	it("does nothing when the command ends first (the timer is cancelled), and does not hand back when the fact cannot be recorded", async () => {
		const dir = workspace();
		const timer = manualTimer();
		const [handler] = createRealShellToolHandlers({ handback: { record: () => true, schedule: timer.schedule } });
		const call = context("tool_invocation_hb2");
		const quick = handler!.validate?.({ command: "echo FAST", handback_seconds: 60 }, call) as ShellExecInput;
		const result = await handler!.execute(quick, call);
		expect(result).toMatchObject({ ok: true });
		expect(JSON.stringify(result)).toContain("FAST");
		expect(timer.armed).toHaveLength(1);
		expect(timer.armed[0]!.cancelled).toBe(true);

		// A fact that cannot be written (the call changed meanwhile): the command stays in the foreground.
		const refusing = manualTimer();
		const supervisor = new ShellProcessSupervisor();
		const [second] = createRealShellToolHandlers({ supervisor, handback: { record: () => false, schedule: refusing.schedule } });
		const call2 = context("tool_invocation_hb3");
		const waiting = second!.validate?.({ command: waitingCommand(dir), handback_seconds: 60 }, call2) as ShellExecInput;
		const running = second!.execute(waiting, call2);
		await until(() => existsSync(join(dir, "pid")) && refusing.armed.length === 1, "the command and the timer");
		refusing.armed[0]!.run();
		writeFileSync(join(dir, "barrier"), "open");
		const finished = await running;
		expect(finished).toMatchObject({ ok: true });
		expect((finished as { structured?: Record<string, unknown> }).structured?.moved_to_background).toBeUndefined();
	});

	it("does not apply the five-minute default timeout to a command that has a handback time", () => {
		const base: ShellExecInput = { command: "x", mode: "foreground", output_limit: { max_stdout_bytes: 1, max_stderr_bytes: 1 } };
		expect(withAgentShellDefaultTimeout(base, "captain_agent_tool_call").timeout_ms).toBe(300_000);
		expect(withAgentShellDefaultTimeout({ ...base, handback_seconds: 300 }, "captain_agent_tool_call").timeout_ms).toBeUndefined();
		expect(withAgentShellDefaultTimeout({ ...base, handback_seconds: 300, timeout_ms: 90_000 }, "captain_agent_tool_call").timeout_ms).toBe(90_000);
	});
});
