import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { ensureTeammateConversation, materializeToolResult, readNormalizedToolResultItemSync, readExactRetryChildTurnIdSync, submitTeammateDirectMessage } from "../../../../../storage";
import { waitUntil } from "../../../../support/common/wait";
import { pidFileCommand, waitForPidFile } from "../../../../support/fixtures/server/restartHostScenarios.support";
import { isAlive, RESTART_SESSION_ID, withRestartHost, type RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

const ORIGINAL_INPUT = "ORIGINAL-TEAMMATE-INPUT";
const queuedInput = "QUEUED-TEAMMATE-INPUT";
const shellCloseText = "The host stopped this shell command while it was shutting down. The command was not started again.";

describe("K13 normal close of a Teammate's own queued direct chat", () => {
	it("O02: a host-cut background Teammate stays interrupted and reports once at Captain's real opening", async () => {
		await withRestartHost("teammate-close-normal-interrupted", async (run) => {
			const host = await run.startNextHost(async (call) => {
				if (call.actorId === "actor_captain") return call.index === 0 ? { tools: [{ tool_call_id: "background_teammate", tool_id: "tool:agent.spawn", arguments_json: {
					prompt: "BACKGROUND-TEAMMATE-TASK", mode: "background", target: { kind: "teammate", teammate_id: "close_worker" },
				} }] } : { text: "The Captain finished while its background Teammate works." };
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 45_000);
					const finish = () => { clearTimeout(timer); resolve(); };
					if (call.cancellation?.aborted) finish(); else call.cancellation?.onAbort(finish);
				});
				return { events: [{ kind: "completed", response: { status: "interrupted", stop_reason: "cancelled", error: { code: "cancelled", message: "Background Teammate observed shutdown.", retryable: false } } }] };
			});
			await run.sendCaptain("Delegate one background task.", "background_teammate_close");
			await waitUntil(() => run.model!.requests.some((call) => call.actorId !== "actor_captain"), "the actual background Teammate model");
			const spawn = host.db!.sqlite.prepare("SELECT spawn.agent_spawn_id,spawn.child_turn_id,tool.result_item_id FROM agent_spawns spawn JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id").get() as { agent_spawn_id: string; child_turn_id: string; result_item_id: string };
			const requestsBeforeClose = run.model!.requests.length;
			await host.close();
			const closed = new Database(join(ensureWorkspaceStoragePaths(run.workspaceRoot).sessionsDir, `${RESTART_SESSION_ID}.sqlite`), { readonly: true });
			try {
				expect(closed.prepare("SELECT status FROM turns WHERE turn_id=?").get(spawn.child_turn_id)).toEqual({ status: "running" });
				expect(closed.prepare("SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=?").get(spawn.child_turn_id)).toEqual({ outcome: null });
				expect(closed.prepare("SELECT outcome FROM operations WHERE operation_id=?").get(spawn.agent_spawn_id)).toEqual({ outcome: "success" });
				// Shutdown yields to the startup fence; no result delivery can start work here.
				expect(closed.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
				expect(run.model!.requests).toHaveLength(requestsBeforeClose);
			} finally { closed.close(); }
			run.host = undefined;
			const next = await run.startNextHost(() => ({ text: "The original background Teammate's notice was read." }));
			expect(next.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(spawn.child_turn_id)).toEqual({ status: "interrupted" });
			const child = next.db!.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(spawn.child_turn_id) as { conversation_id: string };
			expect((await run.conversation(child.conversation_id)).pending_resume).toBeUndefined();
			expect(run.model!.requests).toEqual([]);
			expect(next.db!.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
			await run.sendCaptain("Report what happened to the background Teammate.", "open_background_result");
			await next.context!.captainInteractionService!.waitForIdle!();
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.actorId).toBe("actor_captain");
			const delivery = next.db!.sqlite.prepare("SELECT agent_spawn_id,item_id FROM agent_spawn_deliveries").all() as Array<{ agent_spawn_id: string; item_id: string }>;
			expect(delivery).toEqual([{ agent_spawn_id: spawn.agent_spawn_id, item_id: expect.any(String) }]);
			expect(run.model!.requests[0]!.request.input.filter((item) => item.provenance?.ref === delivery[0]!.item_id && item.text.includes("was interrupted by a host restart and was not run again"))).toHaveLength(1);
			expect(next.db!.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(spawn.agent_spawn_id)).toEqual({ result_item_id: spawn.result_item_id });
			expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			run.assertSound();
		});
	}, testTime(90_000));

	it("R03 Teammate: the original direct-chat parent continues once from its stopped foreground Nimbling's result", async () => {
		await withRestartHost("teammate-close-foreground-spawn", async (run) => {
			run.startChild();
			const before = await run.waitForEvent("foreground_child_waiting");
			const spawns = before.spawns as Array<{ parent_turn_id: string; child_turn_id: string; tool_invocation_id: string; parent_conversation_id: string; node_run_id: string | null }>;
			expect(spawns).toHaveLength(1);
			const spawn = spawns[0]!;
			expect(spawn.node_run_id).toBeNull();
			run.signalChild("SIGTERM");
			expect(await run.waitForChildExit(), run.childLog()).toEqual({ code: 0, signal: null });
			const host = await run.startNextHost(() => ({ text: "The original Teammate decided what to do after its child stopped." }));
			const retry = await resumeTeammate(run, spawn.parent_conversation_id, spawn.parent_turn_id);
			const stoppedChild = host.db!.sqlite.prepare("SELECT child.status,operation.operation_status,operation.outcome,tool.result_item_id,tool.error_json FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE spawn.agent_spawn_id=?").get(spawn.tool_invocation_id);
			expect(stoppedChild).toMatchObject({ operation_status: "finished", outcome: "failure", result_item_id: expect.any(String) });
			expect(stoppedChild).toMatchObject({ status: "cancelled" });
			expect((await run.conversation(spawn.parent_conversation_id)).retryable_interrupted_turn_id).toBeUndefined();
			expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id=?").get(spawn.parent_conversation_id)).toEqual({ n: 2 });
			const tool = host.db!.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(spawn.tool_invocation_id) as { result_item_id: string };
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.turnId).toBe(retry);
			const item = run.model!.requests[0]!.request.input.find((item) => item.kind === "tool_result" && item.provenance?.ref === tool.result_item_id);
			expect(item?.tool_result).toMatchObject({ ok: false, structured: { code: "agent_spawn_host_closing" } });
			expect(item?.tool_result?.modelText).toContain("The task was not started again. You can decide whether to delegate it again.");
			run.assertSound();
		});
	}, testTime(90_000));

	for (const stage of ["normal", "compaction"] as const) for (const status of ["interrupted", "failed"] as const) {
		it(`C01: ${stage} / ${status} leaves only the original Teammate input for Resume`, async () => {
			await withRestartHost(`teammate-close-${stage}-${status}`, async (run) => {
				run.startChild();
				const before = await run.waitForEvent("model_waiting");
				const turnId = String(before.turn_id);
				const conversationId = String(before.conversation_id);
				run.signalChild("SIGTERM");
				const exit = await run.waitForChildExit();
				console.info("C01 close", stage, status, exit, run.childLog());
				expect(exit, run.childLog()).toEqual({ code: 0, signal: null });
				const closed = new Database(join(ensureWorkspaceStoragePaths(run.workspaceRoot).sessionsDir, `${RESTART_SESSION_ID}.sqlite`), { readonly: true });
				let sourceInputId: string;
				try {
					const turn = closed.prepare("SELECT status,input_item_id FROM turns WHERE turn_id=?").get(turnId) as { status: string; input_item_id: string };
					expect(turn.status).toBe("running");
					sourceInputId = turn.input_item_id;
					expect(closed.prepare("SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.operation_status NOT IN ('finished','crashed')").all(turnId)).toEqual([{ outcome: null }]);
				} finally { closed.close(); }
				const host = await run.startNextHost(() => ({ text: "The Teammate resumed its exact original input." }));
				expect((await run.conversation(conversationId)).retryable_interrupted_turn_id).toBe(turnId);
				expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
				expect(run.model!.requests).toEqual([]);
				run.assertSound();
				const resumed = await handleAppServerHttpMutationRequest(host.context!, {
					method: "POST", path: `/sessions/${RESTART_SESSION_ID}/agent-turns/${turnId}/resume`,
					body: JSON.stringify({ client_command_id: `resume_teammate_${stage}_${status}`, payload: { conversation_id: conversationId, requested_by: { actor_id: String(before.actor_id), conversation_id: conversationId } } }),
				});
				const receipt = JSON.parse(resumed.body) as { status: string; command_id: string };
				expect(receipt).toMatchObject({ status: "completed" });
				const retry = readExactRetryChildTurnIdSync(host.db!, receipt.command_id, turnId)!;
				await waitUntil(() => (host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(retry) as { status: string })?.status === "completed", "the exact Teammate Resume child");
				expect(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(retry)).toEqual({ input_item_id: sourceInputId! });
				expect(run.model!.requests).toHaveLength(1);
				expect(run.model!.requests[0]).toMatchObject({ turnId: retry, actorId: before.actor_id });
				expect(run.model!.requests[0]!.request.input.some((item) => item.text.includes(ORIGINAL_INPUT))).toBe(true);
				expect((await run.conversation(conversationId)).retryable_interrupted_turn_id).toBeUndefined();
				run.assertSound();
			});
		}, testTime(90_000));
	}

	for (const boundary of ["tool", "text", "queued"] as const) {
		it(`C02/C03/C05: a committed ${boundary} response starts no new work during close`, async () => {
			await withRestartHost("teammate-close-normal-interrupted", async (run) => {
				const path = join(run.workspaceRoot, "teammate-wrote-once.txt");
				const host = await run.startNextHost(() => boundary === "tool"
					? { tools: [{ tool_call_id: "teammate_write_once", tool_id: "tool:file.write", arguments_json: { path, content: "TEAMMATE-WROTE-ONCE" } }] }
					: { text: "The Teammate's response was already committed." });
				const db = host.db!;
				const conversationId = ensureTeammateConversation(db, { teammate_id: "close_worker", name: "Close Worker" }).conversation_id;
				const transaction = db.transaction.bind(db);
				let armed = true;
				let close: Promise<void> | undefined;
				const seam = vi.spyOn(db, "transaction").mockImplementation((work) => {
					const result = transaction(work);
					if (armed && db.sqlite.prepare("SELECT 1 FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE operation.outcome='success'").get()) {
						armed = false;
						if (boundary === "queued") {
							// The real queue admission owner accepts the next message on this same connection; no rows are forged.
							expect(submitTeammateDirectMessage({ db, conversationId, clientCommandId: "teammate_queued_close", text: queuedInput })).toMatchObject({ queued: true });
						}
						close = host.close();
					}
					return result;
				});
				try {
					await sendTeammate(run, conversationId, `${ORIGINAL_INPUT}: committed boundary.`, `teammate_commit_${boundary}`);
					await waitUntil(() => close !== undefined, "the committed Teammate response boundary");
					await close;
					expect(existsSync(path)).toBe(false);
				} finally { seam.mockRestore(); }
				const turnId = run.model!.requests[0]!.turnId!;
				const closed = new Database(join(ensureWorkspaceStoragePaths(run.workspaceRoot).sessionsDir, `${RESTART_SESSION_ID}.sqlite`), { readonly: true });
				try {
					expect(closed.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: 0 });
					expect(closed.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id=?").get(conversationId)).toEqual({ n: 1 });
					if (boundary === "queued") expect(closed.prepare("SELECT status,applied_turn_id FROM commands WHERE client_command_id='teammate_queued_close'").get()).toEqual({ status: "queued", applied_turn_id: null });
				} finally { closed.close(); }
				run.host = undefined;
				const next = await run.startNextHost(call => boundary === "tool" && call.index === 0
					? { tools: [{ tool_call_id: "teammate_retry_write_once", tool_id: "tool:file.write", arguments_json: { path, content: "TEAMMATE-WROTE-ONCE" } }] }
					: { text: "The Teammate continued after the saved response." });
				expect(existsSync(path)).toBe(false);
				expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: 0 });
				const savedResponse = next.db!.sqlite.prepare("SELECT call.model_call_id,call.response_first_item_id,call.response_last_item_id,operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=?").all(turnId);
				expect(savedResponse).toEqual([expect.objectContaining({ outcome: "success", response_first_item_id: expect.any(String) })]);
				if (boundary === "queued") {
					expect((await run.conversation(conversationId)).reopen_state).toMatchObject({ queue_held: true, pending_ordinary_count: 1 });
					expect(next.db!.sqlite.prepare("SELECT status,applied_turn_id FROM commands WHERE client_command_id='teammate_queued_close'").get()).toEqual({ status: "queued", applied_turn_id: null });
				}
				const retry = await resumeTeammate(run, conversationId, turnId);
				expect(next.db!.sqlite.prepare("SELECT call.model_call_id,call.response_first_item_id,call.response_last_item_id,operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=?").all(turnId)).toEqual(savedResponse);
				expect((await run.conversation(conversationId)).retryable_interrupted_turn_id).toBeUndefined();
				if (boundary === "tool") {
					expect(readFileSync(path, "utf8")).toBe("TEAMMATE-WROTE-ONCE");
					expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:file.write'").get()).toEqual({ n: 1 });
					expect(run.model!.requests).toHaveLength(2);
					expect(run.model!.requests.every(call => call.turnId === retry)).toBe(true);
					expect(run.model!.requests[1]!.request.input.filter(item => item.tool_result?.toolCallId === "teammate_retry_write_once")).toHaveLength(1);
					expect(next.db!.sqlite.prepare("SELECT json_extract(item.json_body,'$.model_tool_call_id') AS call_id FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id").all()).toEqual([{ call_id: "teammate_retry_write_once" }]);
				} else if (boundary === "text") {
					expect(run.model!.requests).toHaveLength(1);
					expect(run.model!.requests[0]!.turnId).toBe(retry);
					expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE text_body=?").get("The Teammate's response was already committed.")).toEqual({ n: 1 });
				}
				else {
					expect(run.model!.requests).toHaveLength(1);
					expect(run.model!.requests[0]!.turnId).toBe(retry);
					expect(next.db!.sqlite.prepare("SELECT status,applied_turn_id FROM commands WHERE client_command_id='teammate_queued_close'").get()).toEqual({ status: "queued", applied_turn_id: null });
					const scope = `conversation:${conversationId}`;
					const page = getQueuePageRoute(next.context!, { sessionId: RESTART_SESSION_ID, queueScope: scope });
					if (page.body.status !== "ok") throw new Error(JSON.stringify(page.body));
					expect((await postQueueManagementRoute(next.context!, { sessionId: RESTART_SESSION_ID, action: "release" }, { client_command_id: "release_teammate_queue", payload: {
						queue_scope: scope, expected_snapshot_event_seq: page.body.snapshot_event_seq, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
					} })).body).toMatchObject({ status: "completed" });
					await waitUntil(() => run.model!.requests.length === 2, "the explicitly released Teammate queue");
					await next.context!.agentRuntime!.waitForIdle();
					const queued = next.db!.sqlite.prepare("SELECT status,applied_turn_id,input_item_id FROM commands WHERE client_command_id='teammate_queued_close'").get() as { status: string; applied_turn_id: string; input_item_id: string };
					expect(queued.status).toBe("applied");
					expect(run.model!.requests[1]!.turnId).toBe(queued.applied_turn_id);
					expect(run.model!.requests[1]!.turnId).not.toBe(retry);
					expect(run.model!.requests[1]!.request.input.filter((item) => item.text === queuedInput)).toHaveLength(1);
				}
				run.assertSound();
			});
		}, testTime(90_000));
	}

	for (const checkpointCommitted of [false, true]) it(`C03: a committed compaction ${checkpointCommitted ? "checkpoint" : "response"} survives Teammate close`, async () => {
		await withRestartHost("teammate-close-normal-interrupted", async (run) => {
			let compacting = false;
			const host = await run.startNextHost((call) => {
				if (call.index === 0) return { text: "Earlier Teammate history for the compaction request." };
				compacting = call.request.input.some((item) => item.title === "Context checkpoint request");
				return compacting ? { text: "Keep the original Teammate input and its earlier completed history." }
					: { fail: { code: "provider_context_length", message: "Compact the Teammate's earlier history." } };
			});
			const db = host.db!;
			const conversationId = ensureTeammateConversation(db, { teammate_id: "close_worker", name: "Close Worker" }).conversation_id;
			await sendTeammate(run, conversationId, "An earlier Teammate input.", "teammate_compaction_prelude");
			await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status='completed'").get(conversationId)), "the Teammate prelude");
			const transaction = db.transaction.bind(db);
			let close: Promise<void> | undefined;
			let armed = true;
			let depth = 0;
			const seam = vi.spyOn(db, "transaction").mockImplementation((work) => {
				depth += 1;
				try {
					const result = transaction(work);
					const committed = checkpointCommitted ? Boolean(db.sqlite.prepare("SELECT 1 FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind') IS NOT NULL").get())
						: (db.sqlite.prepare("SELECT COUNT(*) AS n FROM operations WHERE operation_kind='model' AND outcome='success'").get() as { n: number }).n >= 2;
					if (depth === 1 && armed && compacting && committed) { armed = false; close = host.close(); }
					return result;
				} finally { depth -= 1; }
			});
			try { await sendTeammate(run, conversationId, `${ORIGINAL_INPUT}: compact this conversation.`, "teammate_compaction_original"); await waitUntil(() => close !== undefined, "the Teammate compaction boundary"); await close; }
			finally { seam.mockRestore(); }
			const turnId = run.model!.requests.at(-1)!.turnId!;
			run.host = undefined;
			const next = await run.startNextHost(() => ({ text: "Continue the exact Teammate compaction input." }));
			const saved = next.db!.sqlite.prepare("SELECT call.model_call_id,operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.outcome='success'").all(turnId);
			expect(saved).toHaveLength(1);
			const retry = await resumeTeammate(run, conversationId, turnId);
			expect(next.db!.sqlite.prepare("SELECT call.model_call_id,operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.outcome='success'").all(turnId)).toEqual(saved);
			expect((await run.conversation(conversationId)).retryable_interrupted_turn_id).toBeUndefined();
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.turnId).toBe(retry);
			expect(run.model!.requests[0]!.request.input.some((item) => item.text.includes(ORIGINAL_INPUT))).toBe(true);
			if (checkpointCommitted) expect(run.model!.requests[0]!.request.input.some((item) => item.text.includes("Keep the original Teammate input"))).toBe(true);
			expect(run.model!.requests.some((call) => call.request.input.some((item) => item.title === "Context checkpoint request"))).toBe(false);
			run.assertSound();
		});
	}, testTime(90_000));

	it("C04: a foreground Teammate shell keeps its stopped output and continues once only after Resume", async () => {
		await withRestartHost("teammate-close-normal-interrupted", async (run) => {
			const command = pidFileCommand("teammate-foreground-close", "printf 'TEAMMATE-BEFORE-CLOSE\\n'; printf 'START\\n' >> teammate-shell-starts.txt; sleep 45");
			const host = await run.startNextHost((call) => call.index === 0 ? { tools: [{ tool_call_id: "teammate_shell", tool_id: "tool:shell.exec", arguments_json: { command } }] } : { text: "Unexpected Teammate continuation during close." });
			const conversationId = ensureTeammateConversation(host.db!, { teammate_id: "close_worker", name: "Close Worker" }).conversation_id;
			await sendTeammate(run, conversationId, `${ORIGINAL_INPUT}: run one foreground command.`, "teammate_foreground_close");
			const pid = await waitForPidFile(run.workspaceRoot, "teammate-foreground-close");
			const turnId = run.model!.requests[0]!.turnId!;
			await host.close();
			expect(isAlive(pid)).toBe(false);
			run.host = undefined;
			const next = await run.startNextHost(() => ({ text: "The Teammate continued from the stored host-stop result." }));
			const retry = await resumeTeammate(run, conversationId, turnId);
			expect((await run.conversation(conversationId)).retryable_interrupted_turn_id).toBeUndefined();
			const tool = next.db!.sqlite.prepare("SELECT tool_invocation_id,result_item_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").get() as { tool_invocation_id: string; result_item_id: string };
			const result = materializeToolResult(next.db!, readNormalizedToolResultItemSync(next.db!, tool.result_item_id));
			expect(result).toMatchObject({ ok: false, error: { code: "shell_host_closing" } });
			expect(result.modelText).toContain(shellCloseText);
			expect(result.modelText).toContain("TEAMMATE-BEFORE-CLOSE");
			const actual = result.structured as { exit_code: number | null; signal: string | null };
			expect(actual.exit_code !== null || actual.signal !== null).toBe(true);
			expect(next.db!.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get(tool.tool_invocation_id)).toEqual({ operation_status: "finished", outcome: "failure" });
			expect(readFileSync(join(run.workspaceRoot, "teammate-shell-starts.txt"), "utf8")).toBe("START\n");
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.turnId).toBe(retry);
			const item = run.model!.requests[0]!.request.input.find((item) => item.kind === "tool_result" && item.provenance?.ref === tool.result_item_id);
			expect(item?.tool_result).toMatchObject({ ok: false, toolCallId: "teammate_shell" });
			expect(item?.tool_result?.modelText).toContain(shellCloseText);
			run.assertSound();
		});
	}, testTime(90_000));
});

async function sendTeammate(run: RestartHostRun, conversationId: string, text: string, id: string): Promise<void> {
	const response = await handleAppServerHttpMutationRequest(run.host!.context!, {
		method: "POST", path: `/sessions/${RESTART_SESSION_ID}/conversations/${conversationId}/agent-messages`,
		body: JSON.stringify({ client_command_id: id, payload: { message: text } }),
	});
	expect(response.statusCode).toBe(200);
}

async function resumeTeammate(run: RestartHostRun, conversationId: string, turnId: string): Promise<string> {
	const host = run.requireHost(), page = await run.conversation(conversationId);
	expect(run.model!.requests).toEqual([]);
	expect(page.pending_resume).toMatchObject({ source_turn_id: turnId, can_resume: true, exit_kind: "closed", had_work: true });
	expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
	if (page.conversation.owner.kind !== "actor") throw new Error("Missing Teammate owner");
	const response = await handleAppServerHttpMutationRequest(host.context!, {
		method: "POST", path: `/sessions/${host.sessionId}/agent-turns/${turnId}/resume`,
		body: JSON.stringify({ client_command_id: "resume_teammate_close", payload: {
			conversation_id: conversationId, expected_retryable_event_seq: page.pending_resume!.retryable_event_seq,
			requested_by: { actor_id: page.conversation.owner.actor_id, conversation_id: conversationId },
		} }),
	});
	expect(response.statusCode).toBe(200);
	const receipt = JSON.parse(response.body);
	expect(receipt).toMatchObject({ status: "completed" });
	const retry = readExactRetryChildTurnIdSync(host.db!, receipt.command_id, turnId)!;
	expect(retry).toBeTypeOf("string");
	await waitUntil(async () => (await run.turns(conversationId)).some(turn => turn.turn_id === retry && turn.status === "completed"), "the exact Teammate retry completes");
	expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
	expect(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(retry)).toEqual(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(turnId));
	expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 1 });
	return retry;
}
