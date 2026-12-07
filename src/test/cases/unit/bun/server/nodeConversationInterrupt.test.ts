import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { confirmShellProcessEndedCommand, postConversationPauseRoute, submitAINodeMessageCommand, type AppServerContext } from "../../../../../server";
import { answerInputRequestCommand, cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { postSessionStopRoute } from "../../../../../server/sessions/sessionStopCommands";
import { createFlowRunAINodeInteractionService } from "../../../../../server/conversations/aiNodeInteractions";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { readConversationRoomSync, createGraphWithSnapshot } from "../../../../../storage";
import { compileGraph } from "../../../../../graph";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder, graphSnapshotDocument, graphPayloadFixture } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, keepPidAlive, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";
import { openIdleWorld, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";
import { createFlowRun, createNodeRun, createAINodeTurn, markFlowRunRunning, startNodeRun, startManagedShell, markManagedShellRunning, resumeAINodeTurnExecution, submitCommand, applyQueuedCommand, startModelCall, completeModelCall, publishContextCheckpoint } from "../../../../../storage";
import { readShellProcessEndConfirmationSync } from "../../../../../storage/operations/shellProcessEndConfirmation";
import type { ShellSupervisorStopResult, ManagedShellProcessSnapshot } from "../../../../../tools";

const tool = (id: string, args: Record<string, unknown>, call = id): ModelToolCall => ({ tool_call_id: call, tool_id: `tool:${id}`, arguments_json: args as ModelToolCall["arguments_json"] });
const complete = () => ({ tools: [tool("ai_node.complete", { text: "DONE" })] });
const isNode = (call: KeepRequest) => Boolean(call.request.provenance?.node_run_id);
const until = (read: () => boolean | Promise<boolean>, why: string) => waitUntil(read, why, { timeoutMs: 5000, intervalMs: 10 });
const control = (w: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: w.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
function graph(named = true, mode: "fresh" | "fork_captain" = "fresh") {
	return createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } }).start("start")
		.aiNode("worker", { context_mode: mode, initial_prompt: "ORIGINAL TASK FRAME", ...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) })
		.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
}
async function start(w: AsyncKeepWorld, draft = graph()) {
	let saved;
	if (draft.nodes.some(node => node.kind === "AINode" && node.config.context_mode === "fork_captain")) {
		await w.sendCaptain("Author the task graph using these Captain facts.");
		const captainTurn = (await w.turns()).at(-1)!;
		const compiled = await compileGraph({ draft, actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true }, projectRoot: w.db.session.project_root }, {
			teammateResolver: { resolveTeammateRef: async ref => ({ ok: true, ref: { teammateId: ref.teammateId, definitionHash: teammates[0]!.definitionHash, displayName: "Reviewer" } }) },
		});
		if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
		const { graph_hash: ignoredHash, ...payload } = compiled.compiled;
		createGraphWithSnapshot(w.db, { graph_id: "graph_fork", graph_snapshot_id: "version_fork",
			graph_json: { ...graphSnapshotDocument(graphPayloadFixture(payload)), authoring: { draft_graph: draft,
				requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: captainTurn.turn_id, tool_invocation_id: "fixture_authoring" }, created_by_actor_id: "actor_captain" } }, created_at: w.now() });
		saved = { graphId: "graph_fork", graphVersionId: "version_fork" };
	} else saved = await w.saveGraph(draft);
	const run = await w.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: w.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	if (!run.flowRunId) throw new Error(JSON.stringify(run));
	const running = w.context.flowRuntimeService!.kick({ flowRunId: run.flowRunId });
	return { flowRunId: run.flowRunId, running };
}
const interrupt = (w: AsyncKeepWorld, call: KeepRequest, clientId = w.ids.next("interrupt")) => postConversationPauseRoute(w.context,
	{ sessionId: w.context.sessionId, conversationId: call.request.provenance!.conversation_id! },
	{ client_command_id: clientId, payload: { expected_turn_id: call.turnId!, requested_by: { actor_id: "actor_captain" } } });
const room = (w: AsyncKeepWorld, call: KeepRequest) => readConversationRoomSync(w.db, call.request.provenance!.conversation_id!);
const reply = (w: AsyncKeepWorld, call: KeepRequest, text = "NEW USER DIRECTION") => submitAINodeMessageCommand(w.context,
	{ nodeRunId: call.request.provenance!.node_run_id!, messageText: text, clientCommandId: w.ids.next("reply"), requestedBy: { actorId: "actor_captain" } });
async function stop(w: AsyncKeepWorld, run: Awaited<ReturnType<typeof start>>) {
	const state = (await w.flowRun(run.flowRunId))?.flow_status;
	if (state && !["succeeded", "failed", "cancelled", "interrupted"].includes(state)) await cancelFlowRunCommand(w.context, control(w, run.flowRunId));
	await run.running;
}
function observations(w: AsyncKeepWorld) {
	return (w.db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='conversation.interrupt_cleanup_observed' ORDER BY event_seq").all() as Array<{ payload_json: string }>).map(row => JSON.parse(row.payload_json));
}
async function waiting(w: AsyncKeepWorld, call: KeepRequest) {
	expect(["paused", "pausing"]).not.toContain((await w.flowRun(call.request.provenance!.flow_run_id!))?.flow_status);
	await until(() => room(w, call).kind === "waiting_reply", "the exact interrupted node becomes reply-ready");
	expect(room(w, call)).toMatchObject({ kind: "waiting_reply", waiting_reason: "user_interrupt" });
}
const teammates = [teammateDefinition("reviewer", "Reviewer")];
const opening = "[Runtime report, not a user message] The user interrupted your previous Turn on this task before it finished.";

describe("node-local Interrupt keeps the task open", () => {
	it("R7: the node opening and original task survive a stored context checkpoint in the new reply Turn", async () => {
		await withAsyncKeepWorld({ tag: "node-interrupt-checkpoint", script: complete }, async w => {
			const held = w.model.holdRequest(isNode);
			const next = w.model.holdRequest(call => isNode(call) && w.model.requests.filter(isNode).length > 1);
			const run = await start(w, graph(false));
			try {
				const old = await held.entered;
				await interrupt(w, old); await waiting(w, old); await run.running;
				const conversationId = old.request.provenance!.conversation_id!, nodeRunId = old.request.provenance!.node_run_id!;
				const sent = submitCommand(w.db, { command_type: "ainode.send_message", conversation_id: conversationId, client_command_id: "checkpoint_reply", input: { text: "NEW USER DIRECTION" } });
				if (sent.kind !== "accepted") throw new Error(JSON.stringify(sent));
				const applied = applyQueuedCommand(w.db, sent.command.command_id, {}, w.now());
				if (!applied.applied_turn_id) throw new Error(JSON.stringify(applied));
				const turnId = applied.applied_turn_id;
				resumeAINodeTurnExecution(w.db, { node_run_id: nodeRunId, turn_id: turnId, resumed_at: w.now() });
				const modelId = `${turnId}_context_compaction`;
				startModelCall(w.db, { model_call_id: modelId, turn_id: turnId, provider_id: "fixture", model_id: "checkpoint", created_at: w.now() });
				completeModelCall(w.db, { model_call_id: modelId, responses: [{ item_kind: "assistant_output", text_body: "Earlier context summarized." }], terminal_at: w.now() });
				const source = w.db.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(old.turnId!) as { input_item_id: string };
				publishContextCheckpoint(w.db, { conversation_id: conversationId, turn_id: turnId, model_call_id: modelId, checkpoint_text: "Earlier context summarized.", source_item_ids: [source.input_item_id], created_at: w.now() });
				const running = w.context.flowRuntimeService!.kick({ flowRunId: run.flowRunId });
				const request = await next.entered;
				expect(JSON.stringify(request.request.input)).toContain("Earlier context summarized.");
				expect(JSON.stringify(request.request.input)).toContain("ORIGINAL TASK FRAME");
				expect(JSON.stringify(request.request.input)).toContain(opening);
				next.release(); held.release(); await running;
			} finally { next.release(); held.release(); await stop(w, run); }
		});
	});
	for (const failure of ["stop_failed", "confirmation_write_failed", "missing_owner", "user_confirmation"] as const) {
		it(`R6: managed foreground command ${failure} remains blocked until its exact stop is confirmed`, async () => {
			const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
			createGraphWithSnapshot(world.db, { graph_id: "managed_graph", graph_snapshot_id: "managed_version", graph_json: graphSnapshotDocument(graph(false)) });
			createFlowRun(world.db, { flow_run_id: "managed_flow", graph_snapshot_id: "managed_version", created_at: world.tick() });
			markFlowRunRunning(world.db, "managed_flow", world.tick());
			createNodeRun(world.db, { node_run_id: "managed_node", flow_run_id: "managed_flow", graph_node_id: "worker", status: "ready" });
			startNodeRun(world.db, "managed_node", world.tick());
			createAINodeTurn(world.db, { node_run_id: "managed_node", turn_id: "managed_turn", conversation_id: "managed_conversation", prompt: "ORIGINAL TASK FRAME" });
			const shell = { processRef: `managed_process_${failure}`, toolInvocationId: startTool(world, "managed_turn", "managed_foreground", "tool:shell.exec", { command: "managed-command", mode: "foreground" }) };
			completeTestModelToolInvocation(world.db, { tool_invocation_id: shell.toolInvocationId, outcome: "success", tool_result: { ok: true, summary: "started", structured: { process_ref: shell.processRef } }, terminal_at: world.tick() });
			resumeAINodeTurnExecution(world.db, { node_run_id: "managed_node", turn_id: "managed_turn", resumed_at: world.tick() });
			startManagedShell(world.db, { process_ref: shell.processRef, origin_tool_invocation_id: shell.toolInvocationId, command: "managed-command", created_at: world.tick() });
			markManagedShellRunning(world.db, shell.processRef, { started_at: world.tick() });
			let held = failure !== "missing_owner", receipt = false, fail = true, stops = 0, armed = false, writeFailed = false;
			const dbTransaction = world.db.transaction.bind(world.db);
			const write = vi.spyOn(world.db, "transaction").mockImplementation(work => {
				if (armed && !writeFailed && failure === "confirmation_write_failed") { writeFailed = true; throw new Error("owned test confirmation write failed"); }
				return dbTransaction(work);
			});
			const requests: string[] = [];
			const services = createCurrentTestFlowServices({ db: world.db, now: () => world.tick(), modelCompletion: ({ request }) => { requests.push(JSON.stringify(request.input)); return "TASK STILL OPEN"; },
				shellProcessController: {
					snapshot: ref => held ? { process_ref: ref, status: "running" } as ManagedShellProcessSnapshot : undefined,
					heldProcessRefs: () => held ? [shell.processRef] : [], hasTerminalStopReceipt: () => receipt,
					async stop({ processRef }) {
						stops++; const failed = (failure === "stop_failed" || failure === "user_confirmation") && fail;
						if (!failed) { held = false; receipt = true; armed = true; }
						return { process_ref: processRef, found: true, status: failed ? "kill_failed" : "stopped", stop_signal: "SIGTERM", escalated: false,
							exit_code: null, signal: "SIGTERM", stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 1 } as ShellSupervisorStopResult;
					},
				},
			});
			const command = { conversationId: "managed_conversation", expectedTurnId: "managed_turn", clientCommandId: "managed_interrupt", requestedBy: { actorId: "actor_captain" } };
			try {
				expect(await services.executionControlService.interruptConversation(command)).toMatchObject({ status: "completed" });
				await until(() => { const room = readConversationRoomSync(world.db, "managed_conversation"); return room.kind === "interrupting" && room.interrupt_cleanup.state === "blocked"; }, "unconfirmed managed cleanup remains blocked");
				expect(readShellProcessEndConfirmationSync(world.db, shell.processRef)).toBeUndefined();
				const rejected = await services.executionControlService.submitAINodeUserMessage!({ nodeRunId: "managed_node", messageText: "too early", clientCommandId: "early_reply", requestedBy: { actorId: "actor_captain" } });
				expect(rejected).toMatchObject({ status: "failed" });
				expect(JSON.stringify(rejected)).toContain("interrupt_cleanup_pending");
				if (failure === "user_confirmation") {
					const context: AppServerContext = { sessionId: world.db.session.session_id, db: world.db,
						flowRunService: services.flowRunService, flowRuntimeService: services.flowRuntimeService, executionControlService: services.executionControlService, agentRuntime: services.agentRuntime,
						shellProcessController: { snapshot: ref => held ? { process_ref: ref, status: "running" } as ManagedShellProcessSnapshot : undefined,
							stop: async () => { throw new Error("Confirm ended must never signal the process"); } } };
					context.aiNodeInteractionService = createFlowRunAINodeInteractionService(context);
					expect(await confirmShellProcessEndedCommand(context, { operationId: shell.toolInvocationId, clientCommandId: "person_confirmed", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
					await until(() => readConversationRoomSync(world.db, "managed_conversation").kind === "waiting_reply", "existing confirm-ended entry releases only this scope");
					expect(readShellProcessEndConfirmationSync(world.db, shell.processRef)?.reason).toBe("user_confirmed_ended");
					const sent = await submitAINodeMessageCommand(context, { nodeRunId: "managed_node", messageText: "NEW USER DIRECTION", clientCommandId: "confirmed_reply", requestedBy: { actorId: "actor_captain" } });
					expect(sent, JSON.stringify(sent)).toMatchObject({ status: "accepted" });
					await services.flowRuntimeService.kick({ flowRunId: "managed_flow" });
					await until(() => requests.length > 0, "the real replied Turn builds its first model request");
					expect(requests.join("\n")).toContain("Stopping its command failed; the user later confirmed that the command had ended.");
					expect(requests.join("\n")).not.toContain("were stopped");
					return;
				}
				fail = false; if (failure === "missing_owner") held = true;
				await services.executionControlService.interruptConversation(command);
				await until(() => readConversationRoomSync(world.db, "managed_conversation").kind === "waiting_reply", "retry confirms only the captured managed resource");
				expect(readShellProcessEndConfirmationSync(world.db, shell.processRef)?.reason).toBe("stop_succeeded");
				expect(stops).toBe(failure === "stop_failed" ? 3 : 1);
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id='managed_turn'").get()).toEqual({ count: 1 });
			} finally { write.mockRestore(); await services.agentRuntime.stop(); }
		});
	}
	for (const named of [true, false]) for (const mode of ["fresh", "fork_captain"] as const) {
		it(`R1/R7: ${named ? "Teammate" : "anonymous"} ${mode}: fences an unanswered provider, retains the task and accepts only a new Turn`, async () => {
			const draft = graph(named, mode);
			await withAsyncKeepWorld({ tag: `node-interrupt-${named}-${mode}`, teammates: teammates, script: call => isNode(call) ? complete() : { text: "CAPTAIN FACTS" } }, async w => {
				const held = w.model.holdRequest(isNode);
				const nextHeld = w.model.holdRequest(call => isNode(call) && w.model.requests.filter(isNode).length > 1);
				const run = await start(w, draft);
				try {
					const old = await held.entered;
					if (named && mode === "fresh") expect(JSON.stringify(await w.sendTeammate("reviewer", "UNANSWERED GUIDE MUST NOT RETURN"))).toContain("guide");
					const interruptId = w.ids.next("interrupt");
					expect(await interrupt(w, old, interruptId)).toMatchObject({ body: { status: "completed" } });
					expect((await w.turns(old.request.provenance!.conversation_id!))[0]).toMatchObject({ status: "interrupted" });
					expect(observations(w).map(o => o.state)).toEqual(["pending", "prepared"]);
					await waiting(w, old);
					expect((await w.flowRun(run.flowRunId))?.node_results).toEqual([]);
					expect(w.model.requests.filter(isNode)).toHaveLength(1);
					const unavailable = await w.conversation(old.request.provenance!.conversation_id!);
					expect(unavailable.turn_interrupt).toMatchObject({ available: false, reason: "interrupt_turn_unavailable" });
					// Do not release the old provider: ignoring abort cannot prevent the new reply.
					const sent = named ? w.sendTeammate("reviewer", "NEW USER DIRECTION") : reply(w, old);
					const next = await nextHeld.entered;
					expect(next.turnId).not.toBe(old.turnId);
					expect(next.request.provenance?.node_run_id).toBe(old.request.provenance!.node_run_id);
					const input = JSON.stringify(next.request.input);
					const originalInput = w.db.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(old.turnId!) as { input_item_id: string };
					expect(next.request.input.some(item => item.provenance?.ref === originalInput.input_item_id)).toBe(true);
					expect(input).toContain("ORIGINAL TASK FRAME");
					expect(input).toContain("NEW USER DIRECTION");
					expect(input).not.toContain("UNANSWERED GUIDE MUST NOT RETURN");
					expect(input).toContain(opening);
					expect(input).not.toContain("The commands");
					expect(input).not.toContain("The sub-agents");
					expect(await interrupt(w, old, interruptId)).toMatchObject({ body: { status: "already_applied" } });
					expect(JSON.stringify(await interrupt(w, old))).toContain("interrupt_target_stale");
					expect(next.cancellation?.aborted).not.toBe(true);
					held.release();
					await until(() => old.cancellation?.aborted === true, "old request observes cancellation");
					expect((await w.flowRun(run.flowRunId))?.node_results).toEqual([]);
					nextHeld.release();
					await sent;
					await until(async () => (await w.flowRun(run.flowRunId))?.flow_status === "succeeded", "only the new Turn completes the task");
				} finally { held.release(); nextHeld.release(); await stop(w, run); }
			});
		});
	}

	it("R2/R6: logical fence precedes foreground cleanup; errors block both page entrances and retry the same scope", async () => {
		await withAsyncKeepWorld({ tag: "node-interrupt-shell", teammates: teammates, shell: "foreground", script: call => call.turnRequest === 1 && call.index === 0
			? { tools: [tool("shell.exec", { command: "echo $$ > owned.pid; while :; do sleep 0.02; done" })] } : complete() }, async w => {
			const gate = steerGate();
			const settle = w.context.toolInvocationService!.waitForInvocationsToSettle!.bind(w.context.toolInvocationService);
			let fail = true;
			const owner = vi.spyOn(w.context.toolInvocationService!, "waitForInvocationsToSettle").mockImplementation(async input => {
				await gate.promise;
				if (fail) throw new Error("test-owned foreground cleanup failure");
				return settle(input);
			});
			const run = await start(w);
			try {
				await until(() => existsSync(join(w.db.session.project_root, "owned.pid")), "owned foreground process starts");
				const pid = Number(readFileSync(join(w.db.session.project_root, "owned.pid"), "utf8"));
				const old = w.model.requests[0]!;
				const id = w.ids.next("interrupt");
				await interrupt(w, old, id);
				expect(room(w, old)).toMatchObject({ kind: "interrupting" });
				expect(observations(w).at(-1)).toMatchObject({ state: "pending" });
				expect(await reply(w, old)).toMatchObject({ status: "failed", error: { code: "interrupt_cleanup_pending" } });
				const rejected = await w.sendTeammate("reviewer", "KEEP THIS DRAFT");
				expect(JSON.stringify(rejected)).toContain("interrupt_cleanup_pending");
				expect((await w.turns(old.request.provenance!.conversation_id!))).toHaveLength(1);
				gate.release();
				await until(() => observations(w).at(-1)?.state === "blocked", "failed cleanup is durably visible");
				expect((await w.conversation(old.request.provenance!.conversation_id!)).room).toMatchObject({ state: "interrupting", interrupt_cleanup: { state: "blocked" } });
				expect(await reply(w, old)).toMatchObject({ status: "failed", error: { code: "interrupt_cleanup_pending" } });
				fail = false;
				await interrupt(w, old, id);
				await waiting(w, old);
				await until(() => !keepPidAlive(pid), "the real process has exited");
				expect(w.model.requests).toHaveLength(1);
				const next = w.model.holdRequest(call => call.index > 0 && isNode(call));
				try {
					const sent = reply(w, old);
					await until(() => w.model.requests.some(call => isNode(call) && call.turnId !== old.turnId), "the new node Turn acquires its lane");
					const request = await next.entered;
					expect(JSON.stringify(request.request.input)).toContain("The commands it was waiting on were stopped; changes they had already made remain.");
					next.release(); await sent;
				} finally { next.release(); }
			} finally { gate.release(); owner.mockRestore(); await stop(w, run); }
		});
	});

	for (const commands of [false, true]) it(`R3: interrupts the exact foreground child (commands=${commands}) and fences its late result`, async () => {
		await withAsyncKeepWorld({ tag: `node-interrupt-child-${commands}`, teammates: teammates, script: call => !isNode(call) ? commands
			? { tools: [tool("shell.exec", { command: "echo $$ > child_scope.pid; exec sleep 60" })] } : { text: "LATE CHILD" }
			: call.index === 0 ? { tools: [tool("agent.spawn", { prompt: "CHILD TASK", mode: "foreground", target: { kind: "new" } })] } : complete() }, async w => {
			const held = w.model.holdRequest(call => !commands && !isNode(call) && call.actorId !== "actor_captain");
			const run = await start(w);
			try {
				if (commands) {
					await until(() => existsSync(join(w.db.session.project_root, "child_scope.pid")), "the same scope command starts");
				}
				const child = commands ? w.model.requests.find(call => !isNode(call))! : await held.entered;
				const old = w.model.requests[0]!;
				await interrupt(w, old);
				expect((await w.turns(child.request.provenance!.conversation_id!))[0]?.status).toBe("interrupted");
				await waiting(w, old);
				const next = w.model.holdRequest(call => isNode(call) && call.turnId !== old.turnId);
				try {
					const sent = reply(w, old);
					const request = await next.entered;
					expect(JSON.stringify(request.request.input)).toContain(commands ? "The commands and sub-agents it was waiting on were stopped; changes they had already made remain." : "The sub-agents it was waiting on were stopped; changes they had already made remain.");
					held.release();
					expect((await w.flowRun(run.flowRunId))?.node_results).toEqual([]);
					next.release(); await sent;
					await until(async () => (await w.flowRun(run.flowRunId))?.flow_status === "succeeded", "the new Turn alone completes the node");
				} finally { next.release(); }
			} finally { held.release(); await stop(w, run); }
		});
	});

	it("R4: cancels the questionnaire, rejects its old answer and accepts an ordinary node reply", async () => {
		await withAsyncKeepWorld({ tag: "node-interrupt-question", teammates: teammates, script: call => call.index === 0 ? { tools: [tool("user.input_request", {
			questions: [{ id: "plan", header: "Plan", question: "Which plan?", options: [{ label: "First", description: "First plan" }, { label: "Second", description: "Second plan" }] }],
		})] } : complete() }, async w => {
			const run = await start(w);
			try {
				await until(() => w.model.requests.length > 0 && room(w, w.model.requests[0]!).kind === "questionnaire", "the real questionnaire waits");
				const old = w.model.requests[0]!;
				const request = (await w.conversation(old.request.provenance!.conversation_id!)).pending_input_requests[0]!;
				await interrupt(w, old);
				expect(await answerInputRequestCommand(w.context, { inputRequestId: request.input_request_id, answer: { plan: "First" }, clientCommandId: w.ids.next("answer"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "failed", error: { code: "input_request_stale" } });
				await waiting(w, old);
				expect((await w.conversation(old.request.provenance!.conversation_id!)).pending_input_requests).toEqual([]);
				await reply(w, old);
				await until(async () => (await w.flowRun(run.flowRunId))?.flow_status === "succeeded", "ordinary reply completes the task");
			} finally { await stop(w, run); }
		});
	});

	it("R5: other Teammates progress while the interrupted Teammate keeps its room", async () => {
		await withAsyncKeepWorld({ tag: "node-interrupt-parallel", teammates: [...teammates, teammateDefinition("other", "Other")], script: complete }, async w => {
			const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }, { teammateId: "other" }] } }).start("start")
				.typeScriptNode("fork", { code: "return JSON.stringify({ b: 'go', c: 'go' });" })
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "A", teammate_ref: { teammateId: "reviewer" } })
				.aiNode("sibling", { context_mode: "fresh", initial_prompt: "B", teammate_ref: { teammateId: "other" } })
				.aiNode("same", { context_mode: "fresh", initial_prompt: "C", teammate_ref: { teammateId: "reviewer" } })
				.typeScriptNode("join", { code: "return 'joined';" }).end("end").edge("s", "start", "fork").edge("a", "fork", "worker").edge("b", "fork", "sibling").edge("c", "worker", "same")
				.edge("be", "sibling", "join", { input_name: "b" }).edge("ce", "same", "join", { input_name: "c" }).edge("end", "join", "end").build();
			const held = w.model.holdRequest(call => call.request.provenance?.graph_node_id === "worker");
			const sibling = w.model.holdRequest(call => call.request.provenance?.graph_node_id === "sibling");
			const run = await start(w, draft);
			try {
				const old = await held.entered; await sibling.entered;
				await interrupt(w, old); sibling.release();
				await waiting(w, old);
				await until(async () => (await w.flowRun(run.flowRunId))?.node_results.some(n => n.graph_node_id === "sibling") === true, "the other branch really completes");
				expect(w.model.requests.some(c => c.request.provenance?.graph_node_id === "same")).toBe(false);
				held.release(); await reply(w, old);
				await until(async () => (await w.flowRun(run.flowRunId))?.flow_status === "succeeded", "reply releases the Teammate after its node finishes");
			} finally { held.release(); sibling.release(); await stop(w, run); }
		});
	});

	it("R8: a legally retained reminder remains owed and the node reply does not release it", async () => {
		await withAsyncKeepWorld({ tag: "node-interrupt-notice", teammates: teammates, script: call => !isNode(call) && call.index === 0
			? { tools: [tool("captain.reminder_set", { note: "OWED OUTSIDE NOTICE", delay_seconds: 60 })] }
			: isNode(call) ? { text: "NODE STILL OPEN" } : { text: "ACK" } }, async w => {
			await w.sendTeammate("reviewer", "Set a reminder"); await w.waitForAgentsIdle();
			const held = w.model.holdRequest(isNode);
			const run = await start(w);
			try {
				const old = await held.entered;
				await interrupt(w, old); await waiting(w, old);
				w.clock.advanceBy(120_000); checkCaptainReminders(w.context);
				await until(() => !!w.db.sqlite.prepare("SELECT 1 FROM commands WHERE target_conversation_id=? AND status='queued'").get(old.request.provenance!.conversation_id!), "reminder notice queues");
				held.release(); await w.waitForAgentsIdle();
				await reply(w, old);
				await until(() => w.model.requests.filter(isNode).length === 2, "real node reply starts");
				const next = w.model.requests.filter(isNode)[1]!;
				expect(next.request.input.filter(item => item.role_hint === "user").map(item => item.text)).not.toContain("OWED OUTSIDE NOTICE");
				const queuedItems = w.db.sqlite.prepare("SELECT input_item_id FROM commands WHERE target_conversation_id=? AND status='queued'").all(old.request.provenance!.conversation_id!) as { input_item_id: string }[];
				for (const input of next.request.input) expect(queuedItems.map(item => item.input_item_id)).not.toContain(input.provenance?.ref);
				expect((await w.turns(old.request.provenance!.conversation_id!)).filter(turn => turn.node_run_id === undefined)).toHaveLength(1);
				expect(w.db.sqlite.prepare("SELECT 1 FROM commands WHERE target_conversation_id=? AND status='queued'").get(old.request.provenance!.conversation_id!)).toBeTruthy();
			} finally { held.release(); await stop(w, run); }
		});
	});

	for (const named of [false, true]) for (const kind of ["completed", "interrupted"] as const) {
		for (const action of ["stop_run", "stop", "kill", "pause_continue"] as const) {
			it(`${named ? "Teammate" : "anonymous"} ${kind} waiting: ${action} retains its existing control meaning`, async () => {
				await withAsyncKeepWorld({ tag: `node-wait-${named}-${kind}-${action}`, teammates: teammates, script: () => ({ text: "WAIT FOR REPLY" }) }, async w => {
					const held = kind === "interrupted" ? w.model.holdRequest(isNode) : undefined;
					const run = await start(w, graph(named));
					try {
						let old: KeepRequest;
						if (held) { old = await held.entered; await interrupt(w, old); await waiting(w, old); held.release(); }
						else { await until(() => !!w.model.requests[0] && room(w, w.model.requests[0]).kind === "waiting_reply", "plain text waits"); old = w.model.requests[0]!; }
						expect((await w.conversation(old.request.provenance!.conversation_id!)).turn_interrupt).toMatchObject({ available: false });
						const before = w.model.requests.length;
						if (action === "pause_continue") {
							await pauseFlowRunCommand(w.context, control(w, run.flowRunId));
							await until(async () => (await w.flowRun(run.flowRunId))?.flow_status === "paused", "explicit Pause parks the waiting node");
							expect(room(w, old).kind).toBe("none");
							await resumeFlowRunCommand(w.context, control(w, run.flowRunId));
							await until(() => room(w, old).kind === "waiting_reply", "Continue restores the same wait");
							expect(w.model.requests).toHaveLength(before);
						} else {
							if (action === "stop_run") await cancelFlowRunCommand(w.context, control(w, run.flowRunId));
							else await postSessionStopRoute(w.context, { sessionId: w.context.sessionId, action }, { client_command_id: w.ids.next(action), payload: { requested_by: { actor_id: "actor_captain" } } });
							expect(room(w, old).kind).toBe("none");
							expect((await w.flowRun(run.flowRunId))?.node_results).toEqual([]);
						}
					} finally { held?.release(); await stop(w, run); }
				});
			});
		}
	}
});
