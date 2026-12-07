import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { postCaptainUserMessageRoute } from "../../../../../server";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { closeSessionDb, createStorageToolInvocationPersistence, materializeToolResult, openSessionDb, readNormalizedToolResultItemSync, readExactRetryChildTurnIdSync } from "../../../../../storage";
import type { ToolInvocationPersistence, ToolInvocationPersistenceEvent } from "../../../../../tools";
import { waitUntil } from "../../../../support/common/wait";
import { keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { pidFileCommand, waitForPidFile } from "../../../../support/fixtures/server/restartHostScenarios.support";
import { isAlive, RESTART_SESSION_ID, withRestartHost, type RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

const stoppedText = "The host stopped this shell command while it was shutting down. The command was not started again.";

describe("K13 foreground shell close facts and pending result ownership", () => {
	for (const gate of ["pause", "hold"] as const) it(`R08: confirmed close preserves the existing ${gate} boundary`, async () => {
		await withRestartHost("smoke_close", async (run) => {
			const command = pidFileCommand("foreground-gate", "printf 'GATED-OUTPUT\\n'; printf 'START\\n' >> gated-starts.txt; sleep 45");
			const host = await run.startNextHost((call) => call.index === 0 ? { tools: [{ tool_call_id: "gated_shell", tool_id: "tool:shell.exec", arguments_json: { command } }] } : { text: "Unexpected before close." });
			const pending = run.sendCaptain("Run the command before applying the gate.", "gated_close").catch(() => undefined);
			const pid = await waitForPidFile(run.workspaceRoot, "foreground-gate");
			const turnId = run.model!.requests[0]!.turnId!;
			const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
			const queueScope = "conversation:conversation_captain";
			if (gate === "pause") {
				expect((await postSessionExecutionControlRoute(host.context!, { sessionId: RESTART_SESSION_ID, action: "pause" }, { client_command_id: "pause_before_close", payload: { expected_control_sequence: 0, requested_by: requestedBy } })).body).toMatchObject({ status: "completed" });
			} else {
				const page = getQueuePageRoute(host.context!, { sessionId: RESTART_SESSION_ID, queueScope });
				if (page.body.status !== "ok") throw new Error(JSON.stringify(page.body));
				expect((await postQueueManagementRoute(host.context!, { sessionId: RESTART_SESSION_ID, action: "hold" }, { client_command_id: "hold_before_close", payload: { queue_scope: queueScope, expected_snapshot_event_seq: page.body.snapshot_event_seq, requested_by: requestedBy } })).body).toMatchObject({ status: "completed" });
				await postCaptainUserMessageRoute(host.context!, { sessionId: RESTART_SESSION_ID }, { client_command_id: "later_held_message", payload: { message_text: "LATER-HELD-INPUT", conversation_id: "conversation_captain", requested_by: requestedBy } }, { completion: "admitted" });
			}
			await host.close(); await pending;
			expect(isAlive(pid)).toBe(false);
			run.host = undefined;
			const next = await run.startNextHost(() => ({ text: "Continue through the original gate." }));
			expect(run.model!.requests).toEqual([]);
			expect((await run.conversation()).pending_resume).toMatchObject({ source_turn_id: turnId, had_work: true, exit_kind: "closed" });
			if (gate === "pause") {
				expect((await postSessionExecutionControlRoute(next.context!, { sessionId: RESTART_SESSION_ID, action: "continue" }, { client_command_id: "continue_after_reopen", payload: { expected_control_sequence: 1, requested_by: requestedBy } })).body).toMatchObject({ status: "completed" });
				expect(run.model!.requests).toEqual([]);
				expect((await run.conversation()).pending_resume?.source_turn_id).toBe(turnId);
			}
			const retry = await resumeCaptain(run, turnId);
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.turnId).toBe(retry);
			if (gate === "hold") {
				// Resume applies only to the interrupted input; the queued input still needs Release.
				const page = getQueuePageRoute(next.context!, { sessionId: RESTART_SESSION_ID, queueScope });
				if (page.body.status !== "ok") throw new Error(JSON.stringify(page.body));
				expect(page.body.items).toHaveLength(1);
				expect(next.db!.sqlite.prepare("SELECT status,applied_turn_id FROM commands WHERE client_command_id='later_held_message'").get()).toEqual({ status: "queued", applied_turn_id: null });
				expect((await run.conversation()).reopen_state).toMatchObject({ queue_held: true });
				expect((await postQueueManagementRoute(next.context!, { sessionId: RESTART_SESSION_ID, action: "release" }, { client_command_id: "release_after_reopen", payload: { queue_scope: queueScope, expected_snapshot_event_seq: page.body.snapshot_event_seq, requested_by: requestedBy } })).body).toMatchObject({ status: "completed" });
			}
			await waitUntil(() => run.model!.requests.length === (gate === "pause" ? 1 : 2), "the work permitted by the original gate");
			if (gate === "hold") {
				const queued = next.db!.sqlite.prepare("SELECT status,applied_turn_id FROM commands WHERE client_command_id='later_held_message'").get() as { status: string; applied_turn_id: string };
				expect(queued.status).toBe("applied");
				expect(run.model!.requests[1]!.turnId).toBe(queued.applied_turn_id);
				expect(queued.applied_turn_id).not.toBe(retry);
				expect(keepRequestText(run.model!.requests[1]!)).toContain("LATER-HELD-INPUT");
			}
			expect(keepRequestText(run.model!.requests[0]!)).toContain(stoppedText);
			expect(readFileSync(join(run.workspaceRoot, "gated-starts.txt"), "utf8")).toBe("START\n");
			run.assertSound();
		});
	}, testTime(90_000));

	it("R06: a shell that completed before close keeps its original result", async () => {
		await withRestartHost("smoke_close", async (run) => {
			const host = await run.startNextHost((call) => call.index === 0 ? { tools: [{ tool_call_id: "natural_shell", tool_id: "tool:shell.exec", arguments_json: { command: "printf NATURAL-OUTPUT" } }] } : { text: "Completed normally." });
			await run.sendCaptain("Complete the command naturally.", "natural_before_close");
			const tool = host.db!.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").get() as { result_item_id: string };
			const result = materializeToolResult(host.db!, readNormalizedToolResultItemSync(host.db!, tool.result_item_id));
			expect(result).toMatchObject({ ok: true, structured: { exit_code: 0, signal: null } });
			await host.close();
			run.host = undefined;
			const next = await run.startNextHost(() => ({ text: "No model request is needed." }));
			expect(materializeToolResult(next.db!, readNormalizedToolResultItemSync(next.db!, tool.result_item_id))).toEqual(result);
			expect(JSON.stringify(result)).not.toContain(stoppedText);
			expect(run.model!.requests).toEqual([]);
			run.assertSound();
		});
	}, testTime(60_000));

	for (const failure of ["none", "before-commit", "after-commit"] as const) it(`R07/E04/E05: ${failure} keeps the real stop result and never reruns the command`, async () => {
		await withRestartHost("smoke_close", async (run) => {
			const command = pidFileCommand("foreground-close", "printf 'BEFORE-CLOSE\\n'; printf 'START\\n' >> shell-starts.txt; sleep 45");
			const host = await run.startNextHost((call) => call.index === 0
				? { tools: [{ tool_call_id: "close_shell", tool_id: "tool:shell.exec", arguments_json: { command } }] }
				: { text: "Unexpected continuation during close." });
			const db = host.db!;
			const context = host.context!;
			const persistence = createStorageToolInvocationPersistence({ db });
			const prototype = Object.getPrototypeOf(persistence) as ToolInvocationPersistence;
			const append = prototype.appendEvent;
			let allow = failure !== "before-commit";
			let committedThenThrew = false;
			let originalEvent: ToolInvocationPersistenceEvent | undefined;
			const seam = vi.spyOn(prototype, "appendEvent").mockImplementation(async function (this: ToolInvocationPersistence, event) {
				if (event.result?.error?.code === "shell_host_closing") {
					originalEvent ??= structuredClone(event);
					if (!allow) throw new Error("controlled original stop-result write failure");
					if (failure === "after-commit" && !committedThenThrew) {
						await append.call(this, event);
						committedThenThrew = true;
						throw new Error("controlled throw after the stop-result committed");
					}
				}
				await append.call(this, event);
			});
			const pending = run.sendCaptain("Run exactly one foreground command.", "real_foreground_close").catch(() => undefined);
			let turnId: string | undefined;
			try {
				const pid = await waitForPidFile(run.workspaceRoot, "foreground-close");
				turnId = run.model!.requests[0]!.turnId;
				expect(isAlive(pid)).toBe(true);
				if (failure === "before-commit") {
					await expect(host.close()).rejects.toThrow(/database stays open.*terminal-persistence/s);
					expect(isAlive(pid)).toBe(false);
					expect(originalEvent).toBeDefined();
					expect(db.sqlite.prepare("SELECT 1 AS open").get()).toEqual({ open: 1 });
					expect(context.toolInvocationService!.hasPendingTerminalPersistenceCleanups!()).toBe(true);
					expect(run.model!.requests).toHaveLength(1);
					allow = true;
					expect((await context.toolInvocationService!.retryPendingTerminalPersistenceCleanups()).pending).toEqual([]);
					// The exact original event is idempotent. Same error code with different
					// result facts must still be a conflict, inside the real transaction.
					await persistence.appendEvent(originalEvent!);
					for (const field of ["summary", "modelText", "error", "structured"] as const) {
						const changed = structuredClone(originalEvent!);
						const result = changed.result!;
						if (field === "summary" || field === "modelText") result[field] = `${result[field]} changed`;
						else if (field === "error") result.error = { ...result.error!, message: "different confirmed-stop result" };
						else result.structured = { ...(result.structured as Record<string, never>), signal: "SIGKILL" };
						await expect(persistence.appendEvent(changed)).rejects.toThrow();
					}
				}
				await host.close();
				await pending;
				expect(isAlive(pid)).toBe(false);
				expect(run.model!.requests).toHaveLength(1);
				if (failure === "after-commit") expect(committedThenThrew).toBe(true);
			} finally {
				allow = true;
				seam.mockRestore();
				await context.toolInvocationService!.retryPendingTerminalPersistenceCleanups();
			}
			const { db: closedDb } = await openSessionDb({ project_root: run.workspaceRoot, session_id: RESTART_SESSION_ID, create_if_missing: false });
			try {
				const tool = closedDb.sqlite.prepare("SELECT tool_invocation_id, result_item_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").get() as { tool_invocation_id: string; result_item_id: string };
				const result = materializeToolResult(closedDb, readNormalizedToolResultItemSync(closedDb, tool.result_item_id));
				expect(result).toMatchObject({ ok: false, error: { code: "shell_host_closing" } });
				const actual = result.structured as { exit_code: number | null; signal: string | null };
				expect(actual.exit_code !== null || actual.signal !== null).toBe(true);
				expect(result.modelText).toContain(stoppedText);
				expect(result.modelText).toContain("BEFORE-CLOSE");
				expect(closedDb.sqlite.prepare("SELECT operation_status, outcome FROM operations WHERE operation_id=?").get(tool.tool_invocation_id)).toEqual({ operation_status: "finished", outcome: "failure" });
				expect(closedDb.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE item_id=?").get(tool.result_item_id)).toEqual({ n: 1 });
			} finally { closeSessionDb(closedDb); }
			run.host = undefined;
			await run.startNextHost(() => ({ text: "Continue from the stored stop result." }));
			const retry = await resumeCaptain(run, turnId!);
			expect((await run.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.turnId).toBe(retry);
			expect(keepRequestText(run.model!.requests[0]!)).toContain(stoppedText);
			expect(keepRequestText(run.model!.requests[0]!)).toContain("BEFORE-CLOSE");
			expect(readFileSync(join(run.workspaceRoot, "shell-starts.txt"), "utf8")).toBe("START\n");
			run.assertSound();
		});
	}, testTime(90_000));
});

async function resumeCaptain(run: RestartHostRun, turnId: string): Promise<string> {
	const host = run.requireHost(), page = await run.conversation();
	expect(run.model!.requests).toEqual([]);
	expect(page.pending_resume).toMatchObject({ source_turn_id: turnId, can_resume: true, had_work: true, exit_kind: "closed" });
	expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
	if (page.conversation.owner.kind !== "actor") throw new Error("Missing Captain owner");
	const result = await handleAppServerHttpMutationRequest(host.context!, {
		method: "POST", path: `/sessions/${host.sessionId}/captain-turns/${turnId}/resume`,
		body: JSON.stringify({ client_command_id: "resume_stopped_shell", payload: {
			conversation_id: page.conversation.conversation_id, expected_retryable_event_seq: page.pending_resume!.retryable_event_seq,
			requested_by: { actor_id: page.conversation.owner.actor_id, conversation_id: page.conversation.conversation_id },
		} }),
	});
	expect(result.statusCode).toBe(200);
	const receipt = JSON.parse(result.body);
	expect(receipt).toMatchObject({ status: "completed" });
	const retry = readExactRetryChildTurnIdSync(host.db!, receipt.command_id, turnId)!;
	expect(retry).toBeTypeOf("string");
	await waitUntil(async () => (await run.turns()).some(turn => turn.turn_id === retry && turn.status === "completed"), "the explicit Captain shell retry");
	expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
	expect(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(retry)).toEqual(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(turnId));
	expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 1 });
	return retry;
}
