import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { existsSync, readFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readExactRetryChildTurnIdSync } from "../../../../../storage";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { waitUntil } from "../../../../support/common/wait";
import { keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { RESTART_SESSION_ID, withRestartHost, type RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";
import { admitSteer } from "../../../../support/fixtures/steerRuntime.support";
import type { KeepReply, KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

describe("K13 normal close of a Captain model boundary", () => {
	it("A→B→C: two real host closes and two Resumes retain ordered ancestors, one input and one side effect", async () => {
		await withRestartHost("smoke_close", async run => {
			const path = join(run.workspaceRoot, "ancestor-side-effect.txt");
			const onClose = async (call: KeepRequest): Promise<KeepReply> => {
				await new Promise<void>(resolve => {
					if (call.cancellation?.aborted) resolve(); else call.cancellation?.onAbort(() => resolve());
				});
				return { events: [{ kind: "completed" as const, response: { status: "interrupted" as const, stop_reason: "cancelled" as const, error: { code: "cancelled", message: "Private host close", retryable: false } } }] };
			};
			const first = await run.startNextHost(call => call.index === 0
				? { tools: [{ tool_call_id: "ancestor-A-write", tool_id: "tool:file.write", arguments_json: { path, content: "A-ONCE" } }] } : onClose(call));
			const pendingA = run.sendCaptain("THREE-GENERATIONS-ORIGINAL-INPUT", "ancestor-original").catch(() => undefined);
			await waitUntil(() => run.model!.requests.length === 2, "A's committed real file result");
			const a = run.model!.requests[0]!.turnId!;
			expect(readFileSync(path, "utf8")).toBe("A-ONCE");
			await first.close(); await pendingA; run.host = undefined;
			let release!: () => void;
			const held = new Promise<void>(resolve => { release = resolve; });
			const second = await run.startNextHost(async call => {
				if (call.index > 1) return onClose(call);
				if (call.index === 1) return { tools: [{ tool_call_id: "ancestor-B-guide-read", tool_id: "tool:file.read", arguments_json: { path } }] };
				await held;
				return { tools: [{ tool_call_id: "ancestor-B-read", tool_id: "tool:file.read", arguments_json: { path } }] };
			});
			const resume = async (source: string, command: string) => {
				const host = run.requireHost();
				const receipt = await host.context!.captainInteractionService!.controlTurn!({ action: "resume", turnId: source, conversationId: "conversation_captain", requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" }, clientCommandId: command });
				expect(receipt.status).toBe("completed");
				if (receipt.status !== "completed") throw new Error(JSON.stringify(receipt));
				return readExactRetryChildTurnIdSync(host.db!, receipt.command_id, source)!;
			};
			// Captain's Resume command waits for the retry execution; keep it pending while B is held.
			const pendingB = second.context!.captainInteractionService!.controlTurn!({ action: "resume", turnId: a, conversationId: "conversation_captain", requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" }, clientCommandId: "resume-A-to-B" });
			let b!: string;
			try {
				await waitUntil(() => run.model!.requests.length === 1, "B's original request");
				b = run.model!.requests[0]!.turnId!;
				admitSteer(second.db!, b, "ancestor-guide", "ANCESTOR-B-GUIDE");
				release();
				await waitUntil(() => run.model!.requests.length === 3, "B's committed response to the applied Guide");
				await second.close(); await pendingB; run.host = undefined;
			} finally { release(); }
			const third = await run.startNextHost(() => ({ text: "C completes without repeating tools" }));
			expect(run.model!.requests).toHaveLength(0);
			const c = await resume(b, "resume-B-to-C");
			await waitUntil(async () => (await run.turns()).some(turn => turn.turn_id === c && turn.status === "completed"), "C completes");
			expect(run.model!.requests).toHaveLength(1);
			const request = run.model!.requests[0]!.request;
			const ids = request.input.flatMap(item => item.tool_result ? [item.tool_result.toolCallId] : []);
			expect(ids).toEqual(["ancestor-A-write", "ancestor-B-read", "ancestor-B-guide-read"]);
			expect(request.input.filter(item => item.text === "THREE-GENERATIONS-ORIGINAL-INPUT")).toHaveLength(1);
			expect(request.input.map(item => item.text).join("\n").split("ANCESTOR-B-GUIDE")).toHaveLength(2);
			expect(third.db!.sqlite.prepare("SELECT turn_id,retry_of_turn_id FROM turns ORDER BY turn_ordinal").all()).toEqual([
				{ turn_id: a, retry_of_turn_id: null }, { turn_id: b, retry_of_turn_id: a }, { turn_id: c, retry_of_turn_id: b },
			]);
			expect(third.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:file.write'").get()).toEqual({ n: 1 });
			expect(readFileSync(path, "utf8")).toBe("A-ONCE");
			run.assertSound();
		});
	}, testTime(90_000));
	for (const checkpointCommitted of [false, true]) it(`R05: a committed compaction ${checkpointCommitted ? "checkpoint" : "response"} survives close`, async () => {
		await withRestartHost("smoke_close", async (run) => {
			let compacting = false;
			const host = await run.startNextHost((call) => {
				if (call.index === 0) return { text: "Earlier context that the next accepted input needs compacted." };
				compacting = call.request.input.some((item) => item.title === "Context checkpoint request");
				return compacting ? { text: "Keep the original pending input and the earlier completed answer." }
					: { fail: { code: "provider_context_length", message: "Compact the earlier history." } };
			});
			await run.sendCaptain("EARLIER-CONTEXT", "compaction_prelude");
			const db = host.db!;
			const transaction = db.transaction.bind(db);
			let close: Promise<void> | undefined;
			let armed = true;
			let depth = 0;
			const seam = vi.spyOn(db, "transaction").mockImplementation((work) => {
				depth += 1;
				try {
					const result = transaction(work);
					const committed = checkpointCommitted
						? Boolean(db.sqlite.prepare("SELECT 1 FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind') IS NOT NULL").get())
						: (db.sqlite.prepare("SELECT COUNT(*) AS n FROM operations WHERE operation_kind='model' AND outcome='success'").get() as { n: number }).n >= 2;
					if (depth === 1 && armed && compacting && committed) { armed = false; close = host.close(); }
					return result;
				} finally { depth -= 1; }
			});
			const pending = run.sendCaptain("ORIGINAL-COMPACTED-INPUT", "compaction_boundary").catch(() => undefined);
			try { await waitUntil(() => close !== undefined, "the committed compaction response"); await close; await pending; }
			finally { seam.mockRestore(); }
			const turnId = run.model!.requests.at(-1)!.turnId!;
			const closedDb = new Database(join(ensureWorkspaceStoragePaths(run.workspaceRoot).sessionsDir, `${RESTART_SESSION_ID}.sqlite`), { readonly: true });
			let compactCallId: string;
			try { compactCallId = (closedDb.prepare("SELECT call.model_call_id FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.outcome='success' ORDER BY call.call_ordinal DESC LIMIT 1").get(turnId) as { model_call_id: string }).model_call_id; }
			finally { closedDb.close(); }
			run.host = undefined;
			const next = await run.startNextHost(() => ({ text: "Continue from the saved compaction." }));
			const checkpoints = next.db!.sqlite.prepare("SELECT item_id,json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind') IS NOT NULL").all();
			expect(checkpoints).toHaveLength(checkpointCommitted ? 1 : 0);
			const retry = await resumeCaptain(run, turnId);
			expect(next.db!.sqlite.prepare("SELECT item_id,json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind') IS NOT NULL").all()).toEqual(checkpoints);
			expect((await run.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.turnId).toBe(retry);
			expect(keepRequestText(run.model!.requests[0]!)).toContain("ORIGINAL-COMPACTED-INPUT");
			if (checkpointCommitted) expect(keepRequestText(run.model!.requests[0]!)).toContain("Keep the original pending input and the earlier completed answer.");
			expect(next.db!.sqlite.prepare("SELECT outcome FROM operations WHERE operation_id=?").get(compactCallId)).toEqual({ outcome: "success" });
			expect(run.model!.requests.some((call) => call.request.input.some((item) => item.title === "Context checkpoint request"))).toBe(false);
			run.assertSound();
		});
	}, testTime(90_000));

	for (const toolResponse of [false, true]) it(`R0${toolResponse ? 2 : 4}: close immediately after a committed ${toolResponse ? "tool" : "text"} response preserves that response`, async () => {
		await withRestartHost("smoke_close", async (run) => {
			const path = join(run.workspaceRoot, "completed-response-once.txt");
			const host = await run.startNextHost(() => toolResponse
				? { tools: [{ tool_call_id: "write_after_restart", tool_id: "tool:file.write", arguments_json: { path, content: "WROTE-ONCE" } }] }
				: { text: "COMMITTED-ANSWER" });
			const db = host.db!;
			const transaction = db.transaction.bind(db);
			let armed = true;
			let close: Promise<void> | undefined;
			const seam = vi.spyOn(db, "transaction").mockImplementation((work) => {
				const result = transaction(work);
				if (armed && db.sqlite.prepare("SELECT 1 FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE operation.outcome='success'").get()) {
					armed = false;
					close = host.close();
				}
				return result;
			});
			const pending = run.sendCaptain("COMMITTED-INPUT", "committed_boundary").catch(() => undefined);
			try {
				await waitUntil(() => close !== undefined, "the real model result transaction");
				await close;
				await pending;
				expect(existsSync(path)).toBe(false);
			} finally { seam.mockRestore(); }
			const turnId = run.model!.requests[0]!.turnId!;
			run.host = undefined;
			const next = await run.startNextHost(call => toolResponse && call.index === 0
				? { tools: [{ tool_call_id: "retry_write_once", tool_id: "tool:file.write", arguments_json: { path, content: "WROTE-ONCE" } }] }
				: { text: "Continued after the stored response." });
			expect(existsSync(path)).toBe(false);
			expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations").get()).toEqual({ n: 0 });
			const responseSql = "SELECT call.model_call_id,call.response_first_item_id,call.response_last_item_id,operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=?";
			const saved = next.db!.sqlite.prepare(responseSql).all(turnId);
			expect(saved).toEqual([expect.objectContaining({ outcome: "success", response_first_item_id: expect.any(String) })]);
			const retry = await resumeCaptain(run, turnId);
			expect(next.db!.sqlite.prepare(responseSql).all(turnId)).toEqual(saved);
			expect((await run.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			expect(next.db!.sqlite.prepare("SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? ORDER BY call.call_ordinal LIMIT 1").get(turnId)).toEqual({ outcome: "success" });
			if (toolResponse) {
				expect(readFileSync(path, "utf8")).toBe("WROTE-ONCE");
				expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:file.write'").get()).toEqual({ n: 1 });
				expect(run.model!.requests).toHaveLength(2);
				expect(run.model!.requests.every(call => call.turnId === retry)).toBe(true);
				expect(run.model!.requests[1]!.request.input.filter(item => item.tool_result?.toolCallId === "retry_write_once")).toHaveLength(1);
				expect(next.db!.sqlite.prepare("SELECT json_extract(item.json_body,'$.model_tool_call_id') AS call_id FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id").all()).toEqual([{ call_id: "retry_write_once" }]);
			} else {
				expect(run.model!.requests).toHaveLength(1);
				expect(run.model!.requests[0]!.turnId).toBe(retry);
				expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE text_body='COMMITTED-ANSWER'").get()).toEqual({ n: 1 });
			}
			run.assertSound();
		});
	}, testTime(90_000));

	for (const scenario of ["captain-close-foreground-spawn", "captain-close-nested-foreground-spawn", "node-close-foreground-spawn"]) {
		it(`R03: ${scenario} keeps the definite child result and continues once through its owner's explicit action`, async () => {
			await withRestartHost(scenario, async (run) => {
				run.startChild();
				const before = await run.waitForEvent("foreground_child_waiting");
				const spawns = before.spawns as SpawnBoundary[];
				expect(spawns).toHaveLength(scenario.includes("nested") ? 2 : 1);
				const parent = spawns.find((spawn) => !spawns.some((outer) => outer.child_turn_id === spawn.parent_turn_id))!;
				run.signalChild("SIGTERM");
				const exit = await run.waitForChildExit();
				console.info("R03 closed", scenario, exit, run.events().filter((event) => event.kind.startsWith("close_")), run.childLog());
				expect(exit, run.childLog()).toEqual({ code: 0, signal: null });
				const host = await run.startNextHost((call) => call.actorId === "actor_captain"
					? { text: "The original parent continued after the host-close result." }
					: { tools: [{ tool_call_id: "finish_original_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "The original node handled the interrupted delegation." } }] });
				await host.context!.captainInteractionService!.waitForIdle!();
				expect(run.model!.requests).toEqual([]);
				for (const spawn of spawns) {
					const closed = host.db!.sqlite.prepare("SELECT child.status,operation.operation_status,operation.outcome,item.json_body FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id LEFT JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE spawn.agent_spawn_id=?").get(spawn.tool_invocation_id) as { json_body: string };
					expect(closed).toMatchObject({ status: "cancelled", operation_status: "finished", outcome: "failure", json_body: expect.any(String) });
					expect(JSON.parse(closed.json_body)).toMatchObject({ ok: false, error: { code: "agent_spawn_host_closing", message: HOST_CLOSE_TEXT } });
				}
				let continuedTurn: string;
				if (parent.node_run_id) {
					const flowRun = host.db!.sqlite.prepare("SELECT flow_run_id,graph_snapshot_id,status FROM flow_runs").get() as { flow_run_id: string; graph_snapshot_id: string; status: string };
					expect(flowRun.status).toBe("paused");
					const original = host.db!.sqlite.prepare("SELECT graph_node_id,attempt,status FROM node_runs WHERE node_run_id=?").get(parent.node_run_id) as { graph_node_id: string; attempt: number; status: string };
					expect(original.status).toBe("interrupted");
					const resumed = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/flow-runs/${flowRun.flow_run_id}/resume`, body: JSON.stringify({ client_command_id: "continue_child_boundary", payload: { requested_by: { actor_id: "actor_captain" } } }) });
					expect(resumed.statusCode).toBe(200);
					expect(JSON.parse(resumed.body)).toMatchObject({ status: "completed" });
					await waitUntil(() => (host.db!.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.flow_run_id) as { status: string }).status === "succeeded", "the explicitly continued Flow").catch(error => {
						console.info("C28 continued facts", JSON.stringify({ flows: host.db!.sqlite.prepare("SELECT flow_run_id,status FROM flow_runs").all(), nodes: host.db!.sqlite.prepare("SELECT node_run_id,graph_node_id,attempt,status FROM node_runs").all(), turns: host.db!.sqlite.prepare("SELECT turn_id,actor_id,node_run_id,status FROM turns").all(), tools: host.db!.sqlite.prepare("SELECT tool_id,error_json FROM tool_invocations").all(), requests: run.model!.requests.map(call => ({ turnId: call.turnId, actorId: call.actorId, provenance: call.request.provenance })) }));
						throw error;
					});
					expect(host.db!.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(flowRun.flow_run_id)).toEqual({ graph_snapshot_id: flowRun.graph_snapshot_id });
					const attempts = host.db!.sqlite.prepare("SELECT node_run_id,attempt,status FROM node_runs WHERE flow_run_id=? AND graph_node_id=? ORDER BY attempt").all(flowRun.flow_run_id, original.graph_node_id) as Array<{ node_run_id: string; attempt: number; status: string }>;
					expect(attempts).toEqual([{ node_run_id: parent.node_run_id, attempt: original.attempt, status: "interrupted" }, { node_run_id: expect.any(String), attempt: original.attempt + 1, status: "succeeded" }]);
					expect(host.db!.sqlite.prepare("SELECT json_extract(payload_json,'$.previous_node_run_id') AS previous FROM events WHERE event_type='node_run.attempt_linked' AND subject_id=?").all(attempts[1]!.node_run_id)).toEqual([{ previous: parent.node_run_id }]);
					const request = run.model!.requests.find(call => call.request.provenance.node_run_id === attempts[1]!.node_run_id)!;
					expect(keepRequestText(request)).toContain("The previous attempt of this task was interrupted when the host stopped.");
					continuedTurn = request.turnId!;
				} else continuedTurn = await resumeCaptain(run, parent.parent_turn_id);
				expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(parent.parent_turn_id)).toEqual({ status: "interrupted" });
				expect((await run.conversation(parent.parent_conversation_id)).retryable_interrupted_turn_id).toBeUndefined();
				const continuations = run.model!.requests.filter((call) => call.turnId === continuedTurn);
				expect(continuations).toHaveLength(1);
				for (const spawn of spawns) {
					expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(spawn.child_turn_id)).toEqual({ status: "cancelled" });
					const result = host.db!.sqlite.prepare("SELECT operation.operation_status, operation.outcome, tool.result_item_id, item.json_body, json_extract(call_item.json_body,'$.model_tool_call_id') AS tool_call_id FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id LEFT JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_invocation_id=?").get(spawn.tool_invocation_id) as { operation_status: string; outcome: string; result_item_id: string; json_body: string; tool_call_id: string };
					expect(result).toMatchObject({ operation_status: "finished", outcome: "failure", result_item_id: expect.any(String) });
					expect(JSON.parse(result.json_body)).toMatchObject({ tool_invocation_id: spawn.tool_invocation_id, ok: false, error: { code: "agent_spawn_host_closing", message: HOST_CLOSE_TEXT } });
					if (spawn === parent && !parent.node_run_id) {
						// The renderer keeps the durable result identity in provenance, and the original call id in tool_result.
						const items = continuations[0]!.request.input.filter((item) => item.kind === "tool_result" && item.provenance?.ref === result.result_item_id);
						expect(items).toHaveLength(1);
						expect(items[0]!.tool_result).toMatchObject({ toolCallId: result.tool_call_id, toolId: "tool:agent.spawn", ok: false, summary: HOST_CLOSE_TEXT, structured: { code: "agent_spawn_host_closing" } });
						expect(items[0]!.tool_result!.modelText).toContain(HOST_CLOSE_TEXT);
					}
				}
				expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: spawns.length });
				if (!parent.node_run_id) expect(host.db!.sqlite.prepare("SELECT turn_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal").all(parent.parent_conversation_id)).toEqual([{ turn_id: parent.parent_turn_id }, { turn_id: continuedTurn }]);
				if (!parent.node_run_id) expect(run.model!.requests).toHaveLength(1);
				else expect(host.db!.sqlite.prepare("SELECT status FROM flow_runs").get()).toEqual({ status: "succeeded" });
				run.assertSound();
			});
		}, testTime(90_000));
	}

	it("R03: hard kill at the same child boundary keeps the existing unknown-outcome recovery", async () => {
		await withRestartHost("captain-close-foreground-spawn", async (run) => {
			run.startChild();
			const before = await run.waitForEvent("foreground_child_waiting");
			run.signalChild("SIGKILL");
			expect(await run.waitForChildExit()).toEqual({ code: null, signal: "SIGKILL" });
			const host = await run.startNextHost(() => ({ text: "Unexpected automatic restart after a hard kill." }));
			await host.context!.captainInteractionService!.waitForIdle!();
			console.info("R03 hard kill", JSON.stringify({ turns: host.db!.sqlite.prepare("SELECT turn_id,status FROM turns").all(), spawn: host.db!.sqlite.prepare("SELECT operation.operation_status, operation.outcome, tool.result_item_id FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_invocation_id=?").get(String(before.tool_invocation_id)), resume: (await run.conversation()).retryable_interrupted_turn_id }));
			for (const turnId of [before.parent_turn_id, before.child_turn_id]) expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(String(turnId))).toEqual({ status: "interrupted" });
			expect(host.db!.sqlite.prepare("SELECT operation.operation_status, operation.outcome, tool.result_item_id FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_invocation_id=?").get(String(before.tool_invocation_id))).toEqual({ operation_status: "crashed", outcome: "unknown", result_item_id: null });
			expect(run.model!.requests).toEqual([]);
			const retry = await resumeCaptain(run, String(before.parent_turn_id), "lost");
			expect(run.model!.requests).toHaveLength(1);
			expect(run.model!.requests[0]!.turnId).toBe(retry);
			expect(keepRequestText(run.model!.requests[0]!)).toContain("outcome may be unknown");
			expect(keepRequestText(run.model!.requests[0]!)).not.toContain(HOST_CLOSE_TEXT);
			expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			expect(host.db!.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get(String(before.tool_invocation_id))).toEqual({ operation_status: "crashed", outcome: "unknown" });
			run.assertSound();
		});
	}, testTime(90_000));

	for (const stage of ["normal", "compaction"] as const) for (const status of ["interrupted", "failed"] as const) {
		it(`R01: ${stage} / ${status} closes, then resumes the original input only on Resume`, async () => {
			await withRestartHost(`captain-close-${stage}-${status}`, async (run) => {
				run.startChild();
				const before = await run.waitForEvent("model_waiting");
				run.signalChild("SIGTERM");
				expect(await run.waitForChildExit(), run.childLog()).toEqual({ code: 0, signal: null });
				expect(run.events().map((event) => event.kind)).toContain("close_succeeded");
				const closedDb = new Database(join(ensureWorkspaceStoragePaths(run.workspaceRoot).sessionsDir, `${RESTART_SESSION_ID}.sqlite`), { readonly: true });
				try {
					expect(closedDb.prepare("SELECT status FROM turns WHERE turn_id=?").get(String(before.turn_id))).toEqual({ status: "running" });
					expect(closedDb.prepare(`SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.operation_status NOT IN ('finished','crashed')`).all(String(before.turn_id))).toEqual([{ outcome: null }]);
				} finally { closedDb.close(); }
				const host = await run.startNextHost(() => ({ text: "Resumed the original accepted input." }));
				const turnId = String(before.turn_id);
				expect((await run.conversation()).retryable_interrupted_turn_id).toBe(turnId);
				expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
				expect(run.model!.requests).toEqual([]);
				const interrupted = host.db!.sqlite.prepare(`SELECT call.model_call_id FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.outcome='unknown' AND operation.operation_status='crashed'`).all(turnId);
				expect(interrupted).toHaveLength(1);
				run.assertSound();
				const resumed = await host.context!.captainInteractionService!.controlTurn!({ action: "resume", turnId, conversationId: "conversation_captain", requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" }, clientCommandId: `resume_${stage}_${status}` });
				expect(resumed.status).toBe("completed");
				if (resumed.status !== "completed") throw new Error(JSON.stringify(resumed));
				const retryTurnId = readExactRetryChildTurnIdSync(host.db!, resumed.command_id, turnId)!;
				await waitUntil(async () => (await run.turns()).find((turn) => turn.turn_id === retryTurnId)?.status === "completed", "the explicit Captain retry Turn");
				expect(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(retryTurnId)).toEqual(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(turnId));
				expect(run.model!.requests).toHaveLength(1);
				expect(run.model!.requests[0]?.turnId).toBe(retryTurnId);
				expect(keepRequestText(run.model!.requests[0]!)).toContain("ORIGINAL-CLOSE-INPUT");
				run.assertSound();
			});
		}, testTime(90_000));
	}
});

const HOST_CLOSE_TEXT = "The host stopped this child Agent while it was shutting down, before the child's task was complete. The task was not started again. You can decide whether to delegate it again.";
type SpawnBoundary = { parent_turn_id: string; child_turn_id: string; tool_invocation_id: string; parent_conversation_id: string; node_run_id: string | null };

async function resumeCaptain(run: RestartHostRun, turnId: string, exitKind = "closed"): Promise<string> {
	const host = run.requireHost(), page = await run.conversation();
	expect(run.model!.requests).toEqual([]);
	expect(page.pending_resume).toMatchObject({ source_turn_id: turnId, can_resume: true, exit_kind: exitKind, had_work: true });
	if (page.conversation.owner.kind !== "actor") throw new Error("Missing Captain owner");
	const resumed = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/captain-turns/${turnId}/resume`, body: JSON.stringify({ client_command_id: "resume_host_boundary", payload: {
		conversation_id: page.conversation.conversation_id, expected_retryable_event_seq: page.pending_resume!.retryable_event_seq,
		requested_by: { actor_id: page.conversation.owner.actor_id, conversation_id: page.conversation.conversation_id },
	} }) });
	expect(resumed.statusCode).toBe(200);
	const receipt = JSON.parse(resumed.body);
	expect(receipt).toMatchObject({ status: "completed" });
	const retry = readExactRetryChildTurnIdSync(host.db!, receipt.command_id, turnId)!;
	expect(retry).toBeTypeOf("string");
	await waitUntil(async () => (await run.turns()).some(turn => turn.turn_id === retry && turn.status === "completed"), "the explicit Captain retry");
	expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
	expect(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(retry)).toEqual(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(turnId));
	expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 1 });
	return retry;
}
