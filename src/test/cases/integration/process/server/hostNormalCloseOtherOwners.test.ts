import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as storageUtils from "../../../../../storage/utils";
import { createDeterministicIdSource } from "../../../../support";
import { installTurnLoopSources } from "../../../../support/storage/turnLoopSources";
import { type JsonObject, type JsonValue } from "../../../../../core";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { ensureTeammateConversation, readExactRetryChildTurnIdSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { waitUntil } from "../../../../support/common/wait";
import { RESTART_SESSION_ID, withRestartHost, type RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

describe("K13 Captain special wait shutdown owners", () => {
	it("Captain questionnaire answer has byte-identical first requests in the same host and after a real close/reopen", async () => {
		const sources = installTurnLoopSources("task52-questionnaire-pair");
		try {
			await withRestartHost("smoke_close", async run => {
				const first = await run.startNextHost(call => call.index === 0 ? { tools: [{ tool_call_id: "paired-question", tool_id: "tool:user.input_request", arguments_json: {
					questions: [{ id: "choice", header: "Choice", question: "Choose the same answer", options: [{ label: "A", description: "First" }, { label: "B", description: "Second" }] }],
				} }] } : { text: "Same answer completed" }, { now: sources.clock.nowIso });
				const pending = run.sendCaptain("Preserve this questionnaire", "paired-question-input");
				await waitUntil(async () => (await run.conversation()).pending_input_requests.length === 1, "the original Captain questionnaire");
				const question = (await run.conversation()).pending_input_requests[0]!;
				// A consistent copy of actual product facts, not a manufactured recovery state.
				const image = join(run.taskDir, "pending-questionnaire.sqlite");
				first.db!.sqlite.prepare("VACUUM INTO ?").run(image);
				const dbPath = first.db!.session.db_path;
				const answer = async () => {
					const ids = createDeterministicIdSource("task52-answer-only");
					const spy = vi.spyOn(storageUtils, "newStorageId").mockImplementation(prefix => ids.next(prefix));
					try {
						const host = run.requireHost(), before = run.model!.requests.length;
						const result = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/input-requests/${question.input_request_id}/answer`, body: JSON.stringify({ client_command_id: "paired-answer", payload: {
							answer: { answers: { choice: { answers: ["A"] } } }, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
						} }) });
						expect(result.statusCode).toBe(200);
						await waitUntil(async () => (await run.turns()).at(-1)?.status === "completed", "the answered Captain Turn");
						expect(run.model!.requests).toHaveLength(before + 1);
						return JSON.stringify(run.model!.requests.at(-1)!.request);
					} finally { spy.mockRestore(); }
				};
				const sameHost = await answer();
				await pending;
				await first.close(); run.host = undefined;
				// The only writer is closed before restoring the real pre-answer snapshot to its original path.
				for (const suffix of ["-wal", "-shm"]) if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix);
				rmSync(dbPath);
				copyFileSync(image, dbPath);
				await run.startNextHost(() => ({ text: "Same answer completed" }), { now: sources.clock.nowIso });
				expect(run.model!.requests).toHaveLength(0);
				const reopened = await answer();
				expect(reopened).toBe(sameHost);
				run.assertSound();
			});
		} finally { sources.restore(); }
	}, testTime(60_000));
	it("O08: a foreground graph.run retains its one admitted Flow through explicit Continue and Captain Resume", async () => {
		await withRestartHost("smoke_close", async (run) => {
			let binding: JsonObject;
			const host = await run.startNextHost(async (call) => {
				if (!call.request.provenance.node_run_id) return { tools: [{ tool_call_id: "same_flow", tool_id: "tool:graph.run", arguments_json: binding }] };
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 45_000);
					const finish = () => { clearTimeout(timer); resolve(); };
					if (call.cancellation?.aborted) finish(); else call.cancellation?.onAbort(finish);
				});
				return { events: [{ kind: "completed", response: { status: "interrupted", stop_reason: "cancelled", error: { code: "cancelled", message: "Ordinary Flow model observed shutdown.", retryable: false } } }] };
			});
			const created = await host.context!.graphRevisionService!.create({
				revision: { name: "Same foreground Flow", execution_profile: { rerun: "safe", recovery: "resume", reason: "Normal close control" }, draft_graph: createGraphFixtureBuilder().start("start").aiNode("work", { initial_prompt: "THE-ORDINARY-FLOW-MODEL", context_mode: "fresh" }).end("end").edge("s", "start", "work").edge("e", "work", "end").build() },
				actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true }, requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "create_close_flow", tool_invocation_id: "create_close_flow" }, coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
			});
			binding = { graph_id: created.graph.graph_id, graph_preview_id: created.preview.graph_preview_id, preview_hash: created.preview.preview_hash };
			const pending = run.sendCaptain("Run and wait for the same Flow.", "close_waiting_flow").catch(() => undefined);
			await waitUntil(() => run.model!.requests.some((call) => call.request.provenance.node_run_id), "the actual foreground Flow model");
			const flowRunId = (host.db!.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
			const source = run.model!.requests.find(call => !call.request.provenance.node_run_id)!.turnId!;
			await host.close(); await pending;
			const db = new Database(join(ensureWorkspaceStoragePaths(run.workspaceRoot).sessionsDir, `${RESTART_SESSION_ID}.sqlite`), { readonly: true });
			try {
				expect(db.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "running" });
				expect(db.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id='tool:graph.run'").get()).toEqual({ result_item_id: null });
			} finally { db.close(); }
			run.host = undefined;
			const next = await run.startNextHost(call => call.request.provenance.node_run_id
				? { tools: [{ tool_call_id: "complete_same_flow", tool_id: "tool:ai_node.complete", arguments_json: { text: "The original Flow completed after Continue." } }] }
				: { text: "Read the original Flow and the interrupted wait without running another graph." });
			expect(run.model!.requests).toEqual([]);
			expect((await run.conversation()).pending_resume?.source_turn_id).toBe(source);
			const interruptedWait = next.db!.sqlite.prepare("SELECT tool.tool_invocation_id,tool.result_item_id,tool.error_json,operation.operation_status,operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:graph.run'").get();
			expect(interruptedWait).toMatchObject({ operation_status: "crashed", outcome: "unknown", result_item_id: null });
			await continueFlow(run, flowRunId);
			expect(run.model!.requests.filter(call => !call.request.provenance.node_run_id)).toEqual([]);
			const retry = await resumeCaptain(run, source);
			expect(run.model!.requests.filter(call => call.turnId === retry)).toHaveLength(1);
			expect((await run.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			expect(next.db!.sqlite.prepare("SELECT flow_run_id FROM flow_runs").all()).toEqual([{ flow_run_id: flowRunId }]);
			expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:graph.run'").get()).toEqual({ n: 1 });
			expect(next.db!.sqlite.prepare("SELECT tool.tool_invocation_id,tool.result_item_id,tool.error_json,operation.operation_status,operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:graph.run'").get()).toEqual(interruptedWait);
			expect(run.model!.requests.filter((call) => call.request.provenance.node_run_id)).toHaveLength(1);
			run.assertSound();
		});
	}, testTime(90_000));

	it("O07: keeps Session Pause and the committed Captain answer, requiring Continue followed by Resume", async () => {
		await withRestartHost("smoke_close", async (run) => {
			let release!: () => void;
			const held = new Promise<void>((resolve) => { release = resolve; });
			const host = await run.startNextHost(async () => { await held; return { text: "The response committed before the paused checkpoint." }; });
			const pending = run.sendCaptain("Pause before the next Captain checkpoint.", "pause_checkpoint_close").catch(() => undefined);
			try {
				await waitUntil(() => run.model!.requests.length === 1, "the actual Captain request");
				const turnId = run.model!.requests[0]!.turnId!;
				const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
				expect((await postSessionExecutionControlRoute(host.context!, { sessionId: RESTART_SESSION_ID, action: "pause" }, { client_command_id: "pause_checkpoint", payload: { expected_control_sequence: 0, requested_by: requestedBy } })).body).toMatchObject({ status: "completed" });
				release();
				await waitUntil(() => Boolean(host.db!.sqlite.prepare("SELECT 1 FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.outcome='success'").get(turnId)), "the completed response before the pause gate");
				await host.close(); await pending;
				run.host = undefined;
				const next = await run.startNextHost(() => ({ text: "No replacement response is needed." }));
				expect(run.model!.requests).toEqual([]);
				expect((await run.conversation()).pending_resume).toMatchObject({ source_turn_id: turnId, can_resume: false });
				expect((await postSessionExecutionControlRoute(next.context!, { sessionId: RESTART_SESSION_ID, action: "continue" }, { client_command_id: "continue_checkpoint", payload: { expected_control_sequence: 1, requested_by: requestedBy } })).body).toMatchObject({ status: "completed" });
				expect(run.model!.requests).toEqual([]);
				expect((await run.conversation()).pending_resume?.source_turn_id).toBe(turnId);
				await resumeCaptain(run, turnId);
				expect(run.model!.requests).toHaveLength(1);
				expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE text_body=?").get("The response committed before the paused checkpoint.")).toEqual({ n: 1 });
				expect(next.db!.sqlite.prepare("SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=?").all(turnId)).toEqual([{ outcome: "success" }]);
				run.assertSound();
			} finally { release(); await pending; }
		});
	}, testTime(90_000));

	it("O01: parks the same host-cut Flow independently of Captain's explicit Resume", async () => {
		await withRestartHost("smoke_close", async (run) => {
			const host = await run.startNextHost(async (call) => {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 45_000);
					const finish = () => { clearTimeout(timer); resolve(); };
					if (call.cancellation?.aborted) finish(); else call.cancellation?.onAbort(finish);
				});
				return { events: [{ kind: "completed", response: { status: "interrupted", stop_reason: "cancelled", error: { code: "cancelled", message: "Adapter observed shutdown.", retryable: false } } }] };
			});
			const version = "ordinary_model_close";
			await persistCompiledGraph(host.db!, version, createGraphFixtureBuilder().start("start").aiNode("work", { initial_prompt: "NODE-CLOSE-CONTROL", context_mode: "fresh" }).end("end").edge("s", "start", "work").edge("e", "work", "end").build());
			const flowRun = await host.context!.flowRunService!.startGraphVersionRun({ graphVersionId: version, graphId: testGraphIdForVersion(version), clientCommandId: "ordinary_flow_close", requestedBy: { actorId: "actor_captain" } });
			host.context!.wakeFlowRuntime!(flowRun.flowRunId);
			const captain = run.sendCaptain("CAPTAIN-CLOSE-CONTROL", "captain_alongside_node").catch(() => undefined);
			await waitUntil(() => run.model!.requests.some((call) => call.request.provenance.node_run_id) && run.model!.requests.some((call) => !call.request.provenance.node_run_id), "both real model boundaries");
			const captainTurn = run.model!.requests.find((call) => !call.request.provenance.node_run_id)!.turnId;
			const nodeTurn = run.model!.requests.find((call) => call.request.provenance.node_run_id)!.turnId;
			await host.close(); await captain;
			const db = new Database(join(ensureWorkspaceStoragePaths(run.workspaceRoot).sessionsDir, `${RESTART_SESSION_ID}.sqlite`), { readonly: true });
			try {
				expect({ captain: db.prepare("SELECT status FROM turns WHERE turn_id=?").get(captainTurn!),
					node: db.prepare("SELECT status FROM turns WHERE turn_id=?").get(nodeTurn!),
					flow: db.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.flowRunId),
				}).toEqual({ captain: { status: "running" }, node: { status: "running" }, flow: { status: "running" } });
			} finally { db.close(); }
			run.host = undefined;
			const next = await run.startNextHost(call => call.request.provenance.node_run_id
				? { tools: [{ tool_call_id: "finish_explicit_node_retry", tool_id: "tool:ai_node.complete", arguments_json: { text: "Node finished after Continue." } }] }
				: { text: "Captain resumed without opening the Flow gate." });
			expect((await run.conversation()).retryable_interrupted_turn_id).toBe(captainTurn);
			expect(run.model!.requests).toEqual([]);
			expect(next.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(nodeTurn!)).toEqual({ status: "interrupted" });
			await resumeCaptain(run, captainTurn!);
			expect(run.model!.requests.filter((call) => call.request.provenance.node_run_id)).toEqual([]);
			expect(next.db!.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.flowRunId)).toEqual({ status: "paused" });
			await continueFlow(run, flowRun.flowRunId);
			expect(run.model!.requests.filter((call) => call.request.provenance.node_run_id)).toHaveLength(1);
			expect(next.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 1 });
			run.assertSound();
		});
	}, testTime(90_000));

	// QUESTION-13: a durable questionnaire is waiting for the user, not host-cut work.
	for (const owner of ["Captain", "Teammate", "Nimbling"] as const) for (const reopen of [false, true]) it(`C35: ${reopen ? "reopen preserves" : "same-host control answers"} the original pending ${owner} questionnaire on the same Turn`, async () => {
		await withRestartHost("teammate-close-normal-interrupted", async (run) => {
			const questions = [{ id: "choice", header: "Choice", question: "Choose the original pending answer.", options: [
				{ label: "A", description: "First." }, { label: "B", description: "Second." },
			] }];
			let directChat = owner !== "Nimbling", asked = false;
			const first = await run.startNextHost((call) => {
				if (!directChat) return call.actorId === "actor_captain" && call.index === 0
					? { tools: [{ tool_call_id: "c35_create_nimbling", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Finish this delegation before our separate direct chat.", target: { kind: "new" }, mode: "foreground" } }] }
					: { text: "Original delegation finished." };
				if (!asked) { asked = true; return { tools: [{ tool_call_id: "c35_original_question", tool_id: "tool:user.input_request", arguments_json: { questions } }] }; }
				return { text: "C35 original question answered once." };
			});
			let conversationId = "conversation_captain";
			if (owner === "Teammate") conversationId = ensureTeammateConversation(first.db!, { teammate_id: "close_worker" }).conversation_id;
			if (owner === "Nimbling") {
				await run.sendCaptain("Create and finish a Nimbling task.", "c35_delegate_first");
				await first.context!.agentRuntime!.waitForIdle();
				const origin = first.db!.sqlite.prepare("SELECT child.conversation_id,child.status FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id").get() as { conversation_id: string; status: string };
				expect(origin.status).toBe("completed");
				conversationId = origin.conversation_id;
				directChat = true;
			}
			const setupRequests = run.model!.requests.length;
			const pending = owner === "Captain"
				? run.sendCaptain("Keep my unanswered questionnaire until I answer it.", "c35_ask").catch(() => undefined)
				: handleAppServerHttpMutationRequest(first.context!, { method: "POST", path: `/sessions/${first.sessionId}/conversations/${conversationId}/agent-messages`, body: JSON.stringify({ client_command_id: "c35_ask", payload: { message: "Keep my unanswered questionnaire until I answer it." } }) }).then(response => { expect(response.statusCode).toBe(200); });
			await waitUntil(async () => (await run.conversation(conversationId)).pending_input_requests.length === 1, `${owner}'s original pending questionnaire`);
			const before = await run.conversation(conversationId);
			expect(before.pending_input_requests).toHaveLength(1);
			const question = before.pending_input_requests[0]!;
			expect(question).toMatchObject({ status: "pending", questions, has_answer: false });
			const turnId = run.model!.requests.at(-1)!.turnId!;
			const readQuestionCall = (db: NonNullable<typeof first.db>) => db.sqlite.prepare(`
				SELECT tool.source_tool_call_item_id, item.json_body FROM tool_invocations tool
				JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
				WHERE tool.tool_invocation_id=?`).get(question.input_request_id);
			const originalCall = readQuestionCall(first.db!);
			expect(originalCall).toBeTruthy();
			expect((await run.turns(conversationId)).find(turn => turn.turn_id === turnId)).toMatchObject({ status: "waiting_input" });
			expect(run.model!.requests).toHaveLength(setupRequests + 1);
			let host = first;
			if (reopen) {
				await first.close();
				await pending;
				run.host = undefined;
				host = await run.startNextHost(() => ({ text: "C35 original question answered once." }));
			}
			const requestsBeforeAnswer = reopen ? 0 : setupRequests + 1;
			expect(run.model!.requests).toHaveLength(requestsBeforeAnswer);
			expect(readQuestionCall(host.db!)).toEqual(originalCall);
			expect(host.db!.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question.input_request_id)).toEqual({ status: "pending" });
			const page = await run.conversation(conversationId);
			expect(page.pending_input_requests).toEqual([question]);
			expect(page.recent_turns).toEqual(before.recent_turns);
			expect(page.pending_resume).toBeUndefined();
			expect(page.retryable_interrupted_turn_id).toBeUndefined();
			if (reopen) expect(host.db!.sqlite.prepare("SELECT boundary_had_work FROM session_runtime_epochs WHERE ended_event_seq IS NOT NULL ORDER BY opened_event_seq DESC LIMIT 1").get()).toEqual({ boundary_had_work: 0 });
			expect(run.model!.requests).toHaveLength(requestsBeforeAnswer);
			if (page.conversation.owner.kind !== "actor") throw new Error("Missing questionnaire owner");
			const answer = { answers: { choice: { answers: ["A"] } } };
			const request = { method: "POST", path: `/sessions/${host.sessionId}/input-requests/${encodeURIComponent(question.input_request_id)}/answer`,
				body: JSON.stringify({ client_command_id: "c35_answer_original", payload: { answer,
					requested_by: { actor_id: page.conversation.owner.actor_id, conversation_id: page.conversation.conversation_id },
				} }),
			};
			const answered = await handleAppServerHttpMutationRequest(host.context!, request);
			expect(answered.statusCode).toBe(200);
			expect(JSON.parse(answered.body)).toMatchObject({ status: "completed" });
			await pending;
			await waitUntil(async () => (await run.turns(conversationId)).some(turn => turn.turn_id === turnId && turn.status === "completed"), "the same direct-chat Turn to finish after its answer");
			expect(host.db!.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(question.input_request_id)).toEqual({ status: "answered" });
			expect((await run.conversation(conversationId)).pending_input_requests).toEqual([]);
			expect((await run.turns(conversationId)).map(turn => ({ turn_id: turn.turn_id, status: turn.status }))).toEqual(before.recent_turns.map(turn => ({ turn_id: turn.turn_id, status: turn.turn_id === turnId ? "completed" : turn.status })));
			expect(run.model!.requests).toHaveLength(requestsBeforeAnswer + 1);
			const continued = run.model!.requests.at(-1)!;
			expect(continued.turnId).toBe(turnId);
			const results = continued.request.input.filter(item => item.tool_result?.toolCallId === "c35_original_question");
			expect(results).toHaveLength(1);
			expect(results[0]!.tool_result?.structured).toMatchObject({ kind: "user.input_response", input_request_id: question.input_request_id, answer_text: JSON.stringify(answer) });
			const repeated = await handleAppServerHttpMutationRequest(host.context!, request);
			expect(repeated.statusCode).toBe(200);
			expect(JSON.parse(repeated.body)).toMatchObject({ status: "already_applied" });
			expect(run.model!.requests).toHaveLength(requestsBeforeAnswer + 1);
			expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='input_request.answered' AND subject_id=?").get(question.input_request_id)).toEqual({ n: 1 });
			expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM input_requests").get()).toEqual({ n: 1 });
			expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 0 });
			run.assertSound();
		});
	}, testTime(60_000));

	it("O06: close preserves the pending questionnaire contract", async () => {
		await withRestartHost("smoke_close", async (run) => {
			const toolId = "tool:user.input_request";
			const args: JsonValue = { questions: [{ id: "choice", header: "Choice", question: "Choose the original pending answer.", options: [{ label: "A", description: "First." }, { label: "B", description: "Second." }] }] };
			const host = await run.startNextHost(() => ({ tools: [{ tool_call_id: "special_close_wait", tool_id: toolId, arguments_json: args }] }));
			const db = host.db!;
			const pending = run.sendCaptain("Keep this wait's own shutdown behavior.", "special_wait_close").catch(() => undefined);
			await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM input_requests WHERE status='pending'").get()), "the pending questionnaire");
			const inputId = (db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string }).input_request_id;
			await host.close(); await pending; run.host = undefined;
			const next = await run.startNextHost(() => ({ text: "Continued only through the existing wait contract." }));
			expect((await run.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			expect(next.db!.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(inputId)).toEqual({ status: "pending" });
			expect(run.model!.requests).toEqual([]);
			expect(next.db!.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id=?").get(toolId)).toEqual({ result_item_id: null });
			run.assertSound();
		});
	}, testTime(60_000));
});

async function resumeCaptain(run: RestartHostRun, turnId: string): Promise<string> {
	const host = run.requireHost(), page = await run.conversation();
	expect(run.model!.requests.filter(call => !call.request.provenance.node_run_id)).toEqual([]);
	expect(page.pending_resume).toMatchObject({ source_turn_id: turnId, can_resume: true, exit_kind: "closed", had_work: true });
	if (page.conversation.owner.kind !== "actor") throw new Error("Missing Captain owner");
	const result = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/captain-turns/${turnId}/resume`, body: JSON.stringify({ client_command_id: "resume_other_owner", payload: {
		conversation_id: page.conversation.conversation_id, expected_retryable_event_seq: page.pending_resume!.retryable_event_seq,
		requested_by: { actor_id: page.conversation.owner.actor_id, conversation_id: page.conversation.conversation_id },
	} }) });
	expect(result.statusCode).toBe(200);
	const receipt = JSON.parse(result.body);
	expect(receipt).toMatchObject({ status: "completed" });
	const retry = readExactRetryChildTurnIdSync(host.db!, receipt.command_id, turnId)!;
	expect(retry).toBeTypeOf("string");
	await waitUntil(async () => (await run.turns()).some(turn => turn.turn_id === retry && turn.status === "completed"), "Captain's explicit owner retry");
	expect(host.db!.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
	expect(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(retry)).toEqual(host.db!.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(turnId));
	expect(host.db!.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id=?").get(turnId)).toEqual({ n: 1 });
	return retry;
}

async function continueFlow(run: RestartHostRun, flowRunId: string): Promise<void> {
	const host = run.requireHost(), db = host.db!;
	const flowRun = db.sqlite.prepare("SELECT status,graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string; graph_snapshot_id: string };
	expect(flowRun.status).toBe("paused");
	const oldNodes = db.sqlite.prepare("SELECT node_run_id,graph_node_id,attempt,status FROM node_runs WHERE flow_run_id=? ORDER BY node_run_id").all(flowRunId) as Array<{ node_run_id: string; graph_node_id: string; attempt: number; status: string }>;
	expect(oldNodes.filter(node => node.status === "interrupted")).toHaveLength(1);
	const response = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/flow-runs/${flowRunId}/resume`, body: JSON.stringify({ client_command_id: "continue_same_flow", payload: { requested_by: { actor_id: "actor_captain" } } }) });
	expect(response.statusCode).toBe(200);
	expect(JSON.parse(response.body)).toMatchObject({ status: "completed" });
	await waitUntil(() => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status === "succeeded", "the same Flow after explicit Continue");
	expect(db.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ graph_snapshot_id: flowRun.graph_snapshot_id });
	for (const old of oldNodes) {
		expect(db.sqlite.prepare("SELECT node_run_id,graph_node_id,attempt,status FROM node_runs WHERE node_run_id=?").get(old.node_run_id)).toEqual(old);
		if (old.status !== "interrupted") continue;
		const next = db.sqlite.prepare("SELECT node_run_id,attempt,status FROM node_runs WHERE flow_run_id=? AND graph_node_id=? ORDER BY attempt").all(flowRunId, old.graph_node_id) as Array<{ node_run_id: string; attempt: number; status: string }>;
		expect(next).toEqual([{ node_run_id: old.node_run_id, attempt: old.attempt, status: "interrupted" }, { node_run_id: expect.any(String), attempt: old.attempt + 1, status: "succeeded" }]);
		expect(db.sqlite.prepare("SELECT json_extract(payload_json,'$.previous_node_run_id') AS previous FROM events WHERE event_type='node_run.attempt_linked' AND subject_id=?").all(next[1]!.node_run_id)).toEqual([{ previous: old.node_run_id }]);
	}
}
