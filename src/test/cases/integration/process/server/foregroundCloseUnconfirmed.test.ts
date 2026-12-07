import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { confirmShellProcessEndedCommand, stopShellProcessCommand } from "../../../../../server/operations/operationShell";
import { materializeToolResult, readNormalizedToolResultItemSync } from "../../../../../storage";
import { shellProcessRefForToolInvocation } from "../../../../../tools/shell/processSupervisor";
import { waitUntil } from "../../../../support/common/wait";
import { keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { withRestartHost, isAlive } from "../../../../support/fixtures/server/restartHost.support";
import { RESTART_PID_DIR } from "../../../../support/fixtures/server/restartHostScenarios.support";
import { nodeCommand } from "../../../../support/harnesses/toolsHarness";
import { createGraphFixtureBuilder } from "../../../../support";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try { return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]); }
	finally { clearTimeout(timer); }
}

describe("K33 foreground failure and product close", () => {
	for (const caller of ["Captain", "Flow node"] as const) it(`F06/F08/F09: ${caller}'s exited child with inherited pipes returns failure; Stop and Confirm refuse; close releases its pipes`, async () => {
		await withRestartHost("smoke_close", async (run) => {
			const pidDir = join(run.workspaceRoot, RESTART_PID_DIR);
			mkdirSync(pidDir, { recursive: true });
			const pidFile = join(pidDir, "escaped.pid");
			const grandchild = `require('fs').writeFileSync(${JSON.stringify(pidFile)},process.pid+' '+require('child_process').spawnSync('ps',['-o','pgid=','-p',String(process.pid)],{encoding:'utf8'}).stdout.trim());process.stdout.write('ESCAPED-READY\\n');setTimeout(()=>process.exit(0),40000);`;
			const script = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{detached:true,stdio:['ignore',1,2]}).unref();process.stdout.write('ORIGINAL-OUTPUT\\n');process.exit(0);`;
			const command = `exec ${nodeCommand(script)}`;
			const host = await run.startNextHost((call) => caller === "Captain" && call.index === 0
				? { tools: [{ tool_call_id: "fg_inherited_pipes", tool_id: "tool:shell.exec", arguments_json: { command, timeout_ms: 1500 } }] }
				: { text: "I received the foreground failure." });
			let pending: Promise<unknown>;
			if (caller === "Captain") pending = run.sendCaptain("Run the bounded pipe fixture", "foreground_inherited_pipes");
			else {
				const version = "foreground_pipe_flow";
				await persistCompiledGraph(host.db!, version, createGraphFixtureBuilder().start("start")
					.shellNode("work", { command, timeout_ms: 1500 }).end("end").edge("s", "start", "work").edge("e", "work", "end").build());
				const started = await host.context!.flowRunService!.startGraphVersionRun({ graphVersionId: version, graphId: testGraphIdForVersion(version), clientCommandId: "foreground_pipe_run", requestedBy: { actorId: "actor_captain" } });
				expect(started.status).toBe("accepted");
				pending = host.context!.flowRuntimeService!.kick({ flowRunId: started.flowRunId });
			}
			let grandchildPid = 0;
			try {
				await waitUntil(() => existsSync(pidFile), "the escaped grandchild's own pid/pgid record", { timeoutMs: 10_000 });
				grandchildPid = Number(readFileSync(pidFile, "utf8").split(/\s+/)[0]);
				expect(await within(pending, 12_000), "foreground call must hand back despite inherited pipes").toBeDefined();
				const db = host.db!;
				const tool = db.sqlite.prepare("SELECT tool.tool_invocation_id, tool.result_item_id, tool.result_json, tool.error_json, operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:shell.exec'").get() as { tool_invocation_id: string; result_item_id: string | null; result_json: string; error_json: string; outcome: string };
				// Direct node failures persist error_json; model-origin failures also own a normalized ConversationItem.
				const result = caller === "Captain" ? materializeToolResult(db, readNormalizedToolResultItemSync(db, tool.result_item_id!))
					: { ok: tool.outcome === "success", structured: undefined, error: JSON.parse(tool.error_json), modelText: undefined };
				expect(result).toMatchObject({ ok: false, error: { code: "shell_close_unconfirmed" } });
				expect(result.error?.message).toContain("The host still holds this command; whether it has stopped is not confirmed.");
				if (caller === "Captain") {
					expect(result.structured).toMatchObject({ exit_code: 0, signal: null, stdout_preview: expect.stringContaining("ORIGINAL-OUTPUT") });
					expect(keepRequestText(run.model!.requests[1]!)).toContain(result.modelText!);
				}
				const ref = shellProcessRefForToolInvocation(tool.tool_invocation_id);
				const controller = host.context!.shellProcessController!;
				expect(controller.heldProcessRefs!()).toContain(ref);
				expect(controller.snapshot?.(ref)).toMatchObject({ exit_code: 0, signal: null });
				expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM shell_processes").get()).toEqual({ n: 0 });
				expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocation_detachments").get()).toEqual({ n: 0 });
				expect((await run.processes()).processes).toEqual([]);
				const input = { operationId: tool.tool_invocation_id, clientCommandId: "cannot_stop_untracked", requestedBy: { actorId: "actor_captain" } };
				expect(await stopShellProcessCommand(host.context!, input)).toMatchObject({ status: "failed", error: { code: "shell_process_not_found" } });
				expect(await confirmShellProcessEndedCommand(host.context!, { ...input, clientCommandId: "cannot_confirm_untracked" })).toMatchObject({ status: "failed", error: { code: "shell_process_not_found" } });
				expect(host.context!.shellProcessController!.heldProcessRefs!()).toContain(ref);
				run.assertSound();
				expect(await within(host.close().then(() => true), 10_000)).toBe(true);
				expect(controller.heldProcessRefs!()).toEqual([]);
				// It escaped the child's group: the host owns the pipes, the fixture owns this grandchild.
				expect(isAlive(grandchildPid)).toBe(true);
			} finally {
				if (grandchildPid > 0 && isAlive(grandchildPid)) process.kill(-grandchildPid, "SIGKILL");
				await within(pending, 10_000);
			}
		});
	}, testTime(60_000));

	for (const owner of ["held process", "pending result"] as const) it(`F09: close rechecks a ${owner} published as the last Captain writer leaves`, async () => {
		await withRestartHost("smoke_close", async (run) => {
			const host = await run.startNextHost((call) => call.index === 0
				? { tools: [{ tool_call_id: "finished_shell", tool_id: "tool:shell.exec", arguments_json: { command: "echo FINISHED" } }] }
				: { text: "Finished." });
			await run.sendCaptain("Run once", "late_close_owner");
			const context = host.context!;
			await context.captainInteractionService!.waitForIdle!();
			const tool = host.db!.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").get() as { tool_invocation_id: string };
			const ref = shellProcessRefForToolInvocation(tool.tool_invocation_id);
			let publish!: () => void;
			const boundary = new Promise<void>((resolve) => { publish = resolve; });
			let late = false;
			let insideManagedCleanup = false;
			let outerRetryReturned = false;
			let firstPassChecked = false;
			let lateAtFirstCheck: boolean | undefined;
			const idle = context.captainInteractionService!.waitForIdle!.bind(context.captainInteractionService);
			const retry = context.toolInvocationService!.retryPendingTerminalPersistenceCleanups.bind(context.toolInvocationService);
			const held = context.shellProcessController!.heldProcessRefs!.bind(context.shellProcessController);
			const managedCleanup = context.shellProcessCleanupService!.cleanupManagedProcesses.bind(context.shellProcessCleanupService);
			// Controlled lifecycle failures: no claim that a real process resists SIGKILL.
			const wait = vi.spyOn(context.captainInteractionService!, "waitForIdle").mockImplementation(async () => { await idle(); await boundary; late = true; });
			const cleanupSpy = vi.spyOn(context.shellProcessCleanupService!, "cleanupManagedProcesses").mockImplementation(async (input) => {
				insideManagedCleanup = true;
				try { return await managedCleanup(input); }
				finally { insideManagedCleanup = false; }
			});
			const retrySpy = vi.spyOn(context.toolInvocationService!, "retryPendingTerminalPersistenceCleanups").mockImplementation(async () => {
				const result = await retry();
				if (!insideManagedCleanup) outerRetryReturned = true;
				return owner === "pending result" && late ? { ...result, pending: [{ resource_kind: "test_owned_result", resource_id: tool.tool_invocation_id, status: "retained", attempts: 1 }] } : result;
			});
			const heldSpy = vi.spyOn(context.shellProcessController!, "heldProcessRefs").mockImplementation(() => {
				const refs = held();
				if (outerRetryReturned && !firstPassChecked) {
					// The managed cleanup also retries results. Release the last writer only
					// after the outer retry and this pass's final held-ref snapshot are done.
					firstPassChecked = true;
					lateAtFirstCheck = late;
					publish();
				}
				return owner === "held process" && late ? [...refs, ref] : refs;
			});
			const stop = vi.spyOn(context.shellProcessController!, "stop").mockResolvedValue({ process_ref: ref, found: true, status: "kill_failed", stop_signal: "SIGTERM", escalated: true,
				exit_code: null, signal: null, stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 1 });
			try {
				await expect(host.close()).rejects.toThrow(/(held|cleanup|persistence|owner)/i);
				expect(firstPassChecked).toBe(true);
				expect(lateAtFirstCheck).toBe(false);
				expect(late).toBe(true);
				expect(host.db!.sqlite.prepare("SELECT 1 AS readable").get()).toEqual({ readable: 1 });
				run.assertSound();
				expect(retrySpy.mock.calls.length).toBeGreaterThanOrEqual(2);
				if (owner === "held process") expect(stop).toHaveBeenCalledWith(expect.objectContaining({ processRef: ref }));
			} finally {
				publish(); wait.mockRestore(); cleanupSpy.mockRestore(); retrySpy.mockRestore(); heldSpy.mockRestore(); stop.mockRestore();
				await host.close();
			}
		});
	}, testTime(60_000));
});
