import { checkGuideReentry } from "../../../../support/fixtures/server/guideReentryEquivalence.support";
import { interruptConversationCommand } from "../../../../../server";
import { resolveDefaultProductModelRuntimeConfig } from "../../../../../config";
import { describe, expect, it, vi } from "vitest";
import * as storage from "../../../../../storage";
import { readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";
import { submitTurnSteerActionCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import { submitCommand, readSessionExecutionStateSync } from "../../../../../storage";
import { submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { stageOrderedInputFixture, ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { admitSteer, steerGate, steerText, SteerAdapter, steerCaptainContext, steerSend } from "../../../../support/fixtures/steerRuntime.support";
import { advanceCaptureClock, captureTracePosition } from "../../../../tooling/turnRuntime/requestCaptureTrace";
import { createGraphFixtureBuilder } from "../../../../support";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { readFlowRunTerminalDeliveriesSync } from "../../../../../storage";
import type { ModelStreamEvent } from "../../../../../model";
import { shutdownProductSessionExecutionWaiters } from "../../../../../server/bootstrap/start";
import { CAPTAIN_GRAPH_REPAIR_INCOMPLETE_NOTICE } from "../../../../../prompts";
import { graphSourceArgs } from "../../../../support/builders/graphSource";
import { expectGuideOnlyOnOrdinaryRequest, withLateGuideCompaction } from "../../../../support/fixtures/server/guideCompaction.support";

const captainConversation = "conversation_captain";
describe("Same-Turn Captain Steer execution", () => {
	it("records the actual call counters when a tool continuation reaches the Captain model-call limit", async () => {
		const db = await openTempSessionDb("captain-model-call-limit-counters");
		const adapter = new SteerAdapter(async function* () {
			yield { kind: "completed", response: { status: "completed", tool_calls: [
				{ tool_call_id: "list_graphs", tool_id: "tool:graph.list", arguments_json: {} },
			] } };
		});
		const ctx = await steerCaptainContext(db, adapter, { captainRuntimeLimits: { maxModelCallsPerTurn: 1 } });
		try {
			expect((await steerSend(ctx, "initial", "List the Graphs, then explain them.")).body.status).toBe("failed");
			expect(adapter.requests).toHaveLength(1);
			const turnId = adapter.requests[0].provenance.turn_id as string;
			const terminal = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turnId) as { payload_json: string };
			expect(JSON.parse(terminal.payload_json)).toMatchObject({ status: "failed", diagnostics: {
				code: "CAPTAIN_AGENT_RUNTIME_LIMIT_EXCEEDED",
				details: { limit_name: "max_captain_model_calls_per_turn", limit: 1, model_call_count: 1, tool_invocation_count: 1 },
			} });
		} finally { await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it.each([1, 2].flatMap(guides => (["reply", "tool", "tool and compaction"] as const).map(mode => ({ guides, mode }))))(
		"compares Captain Guide reentry with a fresh same-path database image ($guides Guides, $mode)", async ({ guides, mode }) => {
			await checkGuideReentry("Captain", guides, mode);
		});

	it("keeps Captain Guide out of compaction and applies it at the first ordinary request", async () => {
		await withLateGuideCompaction("Captain", expectGuideOnlyOnOrdinaryRequest);
	});

	it.each(["final_answer", "commentary"] as const)("budget boundary: output_parts-only %s with a pending Guide", async phase => {
		const complete = vi.spyOn(storage, "completeTurnWithAssistantOutput");
		const db = await openTempSessionDb("steer-captain-budget-parts");
		const text = " \tBoundary reply\r\n";
		const adapter = new SteerAdapter(async function* (input): AsyncIterable<ModelStreamEvent> {
			admitSteer(db, input.request.provenance.turn_id as string, "late-guide", "A correction that cannot be processed");
			yield { kind: "completed", response: { status: "completed", output_parts: [{ kind: "assistant_text", message_phase: phase, text }] } };
		});
		const ctx = await steerCaptainContext(db, adapter, { captainRuntimeLimits: { maxModelCallsPerTurn: 1 } });
		try {
			expect((await steerSend(ctx, "initial", "Reply at the model-call limit")).body.status).toBe(phase === "final_answer" ? "completed" : "failed");
			expect(adapter.requests).toHaveLength(1);
			if (phase === "final_answer") {
				// Settle at the first boundary; do not enter Guide continuation and recover the same response later.
				expect(complete).toHaveBeenCalledTimes(1);
				expect(complete.mock.calls[0]?.[1]).toMatchObject({ steer_budget_exhausted: true });
			}
			const turnId = adapter.requests[0].provenance.turn_id as string;
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id=?").get(turnId)).toEqual({ count: 1 });
			expect(readTurnSteersSync(db, turnId).map(item => item.status)).toEqual(["needs_retarget"]);
			const terminal = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turnId) as { payload_json: string };
			expect(JSON.parse(terminal.payload_json)).toMatchObject(phase === "final_answer"
				? { status: "completed" }
				: { status: "failed", diagnostics: { code: "model_empty_response" } });
			expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output'").all(turnId)).toEqual([{ text_body: text }]);
		} finally { await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); complete.mockRestore(); }
	});

	it.each([2, null, undefined])("budget boundary: applies Guide through the ordinary continuation when the limit is %s", async limit => {
		const db = await openTempSessionDb("steer-captain-budget-remaining");
		const adapter = new SteerAdapter(async function* (input, ordinal) {
			if (ordinal === 1) admitSteer(db, input.request.provenance.turn_id as string, "guide", "Apply this correction");
			yield* steerText(`Answer ${ordinal}`);
		});
		const ctx = await steerCaptainContext(db, adapter, { captainRuntimeLimits: { maxModelCallsPerTurn: limit } });
		try {
			expect((await steerSend(ctx, "initial", "Initial task")).body.status).toBe("completed");
			expect(adapter.requests).toHaveLength(2);
			expect(adapter.requests[1].input.filter(item => item.text === "Apply this correction")).toHaveLength(1);
			expect(readTurnSteersSync(db, adapter.requests[0].provenance.turn_id as string).map(item => item.status)).toEqual(["applied"]);
		} finally { await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("budget boundary: reopens a durable final Captain reply with a pending Guide without another ModelCall", async () => {
		let db = await openTempSessionDb("steer-captain-budget-reopen");
		const held = steerGate();
		const adapter = new SteerAdapter(async function* () { await held.promise; yield* steerText("Durable final answer"); });
		let ctx = await steerCaptainContext(db, adapter, { captainRuntimeLimits: { maxModelCallsPerTurn: 1 } });
		const running = steerSend(ctx, "initial", "Initial task");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			const turnId = adapter.requests[0].provenance.turn_id as string;
			admitSteer(db, turnId, "guide", "Unprocessed correction at shutdown");
			submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0 });
			held.release();
			await expect.poll(() => db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id WHERE call.turn_id=? AND operation.outcome='success'").get(turnId)).toEqual({ count: 1 });
			await expect.poll(() => readSessionExecutionStateSync(db).status).toBe("paused");
			shutdownProductSessionExecutionWaiters(ctx);
			await running; await ctx.captainInteractionService?.waitForIdle?.();
			db = await reopenTempSessionDb(db);
			ctx = await steerCaptainContext(db, adapter, { captainRuntimeLimits: { maxModelCallsPerTurn: 1 } });
			submitCommand(db, { command_type: "session.continue", client_command_id: "continue", expected_control_sequence: readSessionExecutionStateSync(db).control_sequence });
			expect(await ctx.captainInteractionService!.recoverTurn!(turnId)).toMatchObject({ kind: "terminal", status: "completed" });
			await ctx.captainInteractionService?.waitForIdle?.();
			expect(adapter.requests).toHaveLength(1);
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "completed" });
			expect(readTurnSteersSync(db, turnId).map(item => item.status)).toEqual(["needs_retarget"]);
			expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output'").all(turnId)).toEqual([{ text_body: "Durable final answer" }]);
		} finally { held.release(); shutdownProductSessionExecutionWaiters(ctx); await running; await ctx.captainInteractionService?.waitForIdle?.(); }
	});

	it("preserves final output then ordered text/images in the same Turn and later compacted history", async () => {
		let db = await openTempSessionDb("steer-captain-final");
		const held = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) await held.promise;
			yield* steerText(`Answer ${ordinal}`);
		});
		let ctx = await steerCaptainContext(db, adapter);
		const running = steerSend(ctx, "initial", "Initial task");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			const turnId = adapter.requests[0].provenance.turn_id as string;
			expect(ctx.supportsTurnSteer?.({ conversationId: captainConversation, turnId })).toBe(true);
			const first = admitSteer(db, turnId, "first", "Correction one");
			const cancelled = admitSteer(db, turnId, "cancel-me", "Never delivered");
			const image = admitSteer(db, turnId, "images", await stageOrderedInputFixture(db));
			expect(submitTurnSteerActionCommand(db, { command_type: "steer.cancel", client_command_id: "cancel", conversation_id: captainConversation, steer_command_id: cancelled.command_id }).kind).toBe("accepted");
			expect(readTurnSteersSync(db, turnId).map((item) => item.status)).toEqual(["pending", "cancelled", "pending"]);
			held.release();
			expect((await running).body.status).toBe("completed");
			expect(adapter.requests).toHaveLength(2);
			expect(adapter.requests[1].provenance.turn_id).toBe(turnId);
			const input = adapter.requests[1].input;
			expect(input.findIndex((item) => item.text === "Answer 1")).toBeLessThan(input.findIndex((item) => item.provenance?.ref === first.input_item_id));
			expect(input.filter((item) => item.provenance?.ref === first.input_item_id)).toHaveLength(1);
			expect(input.findIndex((item) => item.provenance?.ref === first.input_item_id)).toBeLessThan(input.findIndex((item) => item.provenance?.ref === image.input_item_id));
			expect(input.find((item) => item.provenance?.ref === image.input_item_id)?.content?.map((part) => part.type)).toEqual(["text", "image", "text", "image"]);
			expect(adapter.images[1]).toEqual([ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")]);
			expect(JSON.stringify(adapter.requests)).not.toContain("Never delivered");
			expect(readTurnSteersSync(db, turnId).map((item) => item.status)).toEqual(["applied", "cancelled", "applied"]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns").get()).toEqual({ count: 1 });
			await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.();
			db = await reopenTempSessionDb(db);
			ctx = await steerCaptainContext(db, adapter, { captainContextCompactionThresholdTokens: 1 });
			expect((await steerSend(ctx, "after-reopen", "Continue later")).body.status).toBe("completed");
			expect(adapter.requests).toHaveLength(4);
			expect(adapter.requests[2].input.find((item) => item.provenance?.ref === first.input_item_id)?.text).toBe("Correction one");
			expect(adapter.images[2]).toHaveLength(2);
			expect(adapter.requests[3].input.some((item) => item.title === "Earlier context checkpoint")).toBe(true);
			expect(JSON.stringify(adapter.requests[3].input)).not.toContain("Never delivered");
		} finally { held.release(); await running; await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("waits for both real child results before delivering Steer, without sending it to children", async () => {
		const db = await openTempSessionDb("steer-captain-children");
		const childA = steerGate(); const childB = steerGate();
		let captainCalls = 0; let childCalls = 0;
		const adapter = new SteerAdapter(async function* (input) {
			if (input.request.provenance.conversation_id !== captainConversation) {
				childCalls += 1;
				const first = childCalls === 1;
				await (first ? childA : childB).promise;
				yield* steerText(first ? "Child A complete" : "Child B complete"); return;
			}
			captainCalls += 1;
			if (captainCalls === 1) {
				for (const name of ["A", "B"]) yield { kind: "tool_call_completed", tool_call: { tool_call_id: `spawn-${name}`, tool_id: "tool:agent.spawn", arguments_json: { prompt: `Child ${name}`, target: { kind: "new" } } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } }; return;
			}
			yield* steerText("Both children incorporated the requested correction.");
		});
		const ctx = await steerCaptainContext(db, adapter);
		const running = steerSend(ctx, "parent", "Delegate two tasks");
		try {
			await expect.poll(() => childCalls).toBe(2);
			const turnId = adapter.requests[0].provenance.turn_id as string;
			const steer = admitSteer(db, turnId, "correction", "Use both results in the final comparison");
			childA.release();
			await expect.poll(() => db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE parent_turn_id=? AND status='completed'").get(turnId)).toEqual({ count: 1 });
			expect(captainCalls).toBe(1);
			expect(readTurnSteersSync(db, turnId)[0].status).toBe("pending");
			childB.release();
			expect((await running).body.status).toBe("completed");
			const parent = adapter.requests.filter((request) => request.provenance.conversation_id === captainConversation);
			expect(parent).toHaveLength(2);
			const second = parent[1].input;
			const toolIndexes = second.flatMap((item, index) => item.tool_result?.toolId === "tool:agent.spawn" ? [index] : []);
			expect(toolIndexes).toHaveLength(2);
			expect(Math.max(...toolIndexes)).toBeLessThan(second.findIndex((item) => item.provenance?.ref === steer.input_item_id));
			expect(adapter.requests.filter((request) => request.provenance.conversation_id !== captainConversation).every((request) => !JSON.stringify(request.input).includes("Use both results"))).toBe(true);
		} finally { childA.release(); childB.release(); await running; await ctx.captainInteractionService?.waitForIdle?.(); await ctx.agentRuntime?.stop({ timeoutMs: 5000 }); ctx.captainInteractionService?.dispose?.(); }
	});

	it("keeps an accepted Steer pending through Session Pause and resumes the exact Turn", async () => {
		const db = await openTempSessionDb("steer-captain-pause"); const held = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) { if (ordinal === 1) await held.promise; yield* steerText(`Reply ${ordinal}`); });
		const ctx = await steerCaptainContext(db, adapter); const running = steerSend(ctx, "initial", "Initial");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1); const turnId = adapter.requests[0].provenance.turn_id as string;
			admitSteer(db, turnId, "steer", "Accepted before Pause");
			expect(submitCommand(db, { command_type: "session.pause", client_command_id: "pause", expected_control_sequence: 0 }).kind).toBe("accepted");
			held.release(); await expect.poll(() => readSessionExecutionStateSync(db).status).toBe("paused");
			expect(adapter.requests).toHaveLength(1); expect(readTurnSteersSync(db, turnId)[0].status).toBe("pending");
			submitCommand(db, { command_type: "session.continue", client_command_id: "continue", expected_control_sequence: readSessionExecutionStateSync(db).control_sequence });
			expect((await running).body.status).toBe("completed"); expect(adapter.requests).toHaveLength(2);
			expect(new Set(adapter.requests.map((request) => request.provenance.turn_id))).toEqual(new Set([turnId]));
		} finally { held.release(); const state=readSessionExecutionStateSync(db); if(state.status!=="running") submitCommand(db,{command_type:"session.continue",client_command_id:"cleanup-continue",expected_control_sequence:state.control_sequence}); await running; await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("explicitly retargets an undelivered stopped input without copying its Item and respects Hold", async () => {
		const db = await openTempSessionDb("steer-captain-retarget"); const held = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) { if (ordinal === 1) await held.promise; yield* steerText(`Reply ${ordinal}`); });
		const ctx = await steerCaptainContext(db, adapter); const running = steerSend(ctx, "initial", "Initial");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1); const turnId = adapter.requests[0].provenance.turn_id as string;
			const steer = admitSteer(db, turnId, "steer", await stageOrderedInputFixture(db));
			const scope=`conversation:${captainConversation}`;
			submitQueueManagementCommand(db,{command_type:"queue.hold",client_command_id:"hold",queue_scope:scope,expected_snapshot_event_seq:readCommandQueueStateSync(db,scope).snapshot_event_seq});
			expect(await interruptConversationCommand(ctx, {
				conversationId: captainConversation,
				expectedTurnId: turnId,
				clientCommandId: "stop",
				requestedBy: { actorId: "actor_captain" }
			})).toMatchObject({status:"completed"});
			await running; expect(readTurnSteersSync(db,turnId)[0].status).toBe("needs_retarget");
			const action={command_type:"steer.retarget_as_queue" as const,client_command_id:"retarget",conversation_id:captainConversation,steer_command_id:steer.command_id};
			const result=submitTurnSteerActionCommand(db,action); expect(result.kind).toBe("accepted");
			if(result.kind!=="accepted")throw new Error("Missing retarget carrier");
			expect(result.command.input_item_id).toBe(steer.input_item_id);
			expect(submitTurnSteerActionCommand(db,action).kind).toBe("idempotent");
			await wakeSessionQueueRuntime(ctx,scope); expect(adapter.requests).toHaveLength(1);
			held.release();
			submitQueueManagementCommand(db,{command_type:"queue.release",client_command_id:"release",queue_scope:scope,expected_snapshot_event_seq:readCommandQueueStateSync(db,scope).snapshot_event_seq});
			await wakeSessionQueueRuntime(ctx,scope); await ctx.captainInteractionService?.waitForIdle?.();
			expect(adapter.requests).toHaveLength(2); expect(adapter.requests[1].provenance.turn_id).not.toBe(turnId);
			expect(adapter.requests[1].input.find((item)=>item.title==="Current user message")?.provenance?.ref).toBe(steer.input_item_id);
			expect(adapter.images[1]).toHaveLength(2); expect(readTurnSteersSync(db,turnId)[0].status).toBe("retargeted");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='user_input'").get()).toEqual({count:2});
		} finally { held.release(); await running; await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});
	it("rebuilds a cancelled image selection before actual ModelCall start without dispatching it", async () => {
		const db = await openTempSessionDb("steer-captain-start-race"); const held = steerGate(); const allocation = steerGate(); const selected = steerGate();
		let intercept = true;
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) { if (ordinal === 1) await held.promise; yield* steerText(`Reply ${ordinal}`); });
		const ctx = await steerCaptainContext(db, adapter, { modelCallPersistenceDecorator: (base) => ({
			...base, allocateIds: async (input) => {
				if (intercept && input.request.input.some((item) => item.content?.some((part) => part.type === "image"))) {
					intercept = false; selected.release(); await allocation.promise;
				}
				return base.allocateIds(input);
			}, appendEvent: (event) => base.appendEvent(event), writeArtifact: (input) => base.writeArtifact(input),
		}) });
		const running = steerSend(ctx, "initial", "Initial");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1); const turnId=adapter.requests[0].provenance.turn_id as string;
			const steer=admitSteer(db,turnId,"image",await stageOrderedInputFixture(db)); held.release(); await selected.promise;
			expect(submitTurnSteerActionCommand(db,{command_type:"steer.cancel",client_command_id:"cancel",conversation_id:captainConversation,steer_command_id:steer.command_id}).kind).toBe("accepted");
			allocation.release(); expect((await running).body.status).toBe("completed");
			expect(adapter.requests).toHaveLength(1); expect(readTurnSteersSync(db,turnId)[0].status).toBe("cancelled");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls").get()).toEqual({count:1});
		} finally { held.release(); allocation.release(); await running; await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("binds Steer once across a real failed ModelCall and its automatic retry", async () => {
		const db = await openTempSessionDb("steer-captain-retry"); const held = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if(ordinal===1) await held.promise;
			if(ordinal===2) { yield {kind:"failed",error:{code:"provider_rate_limited",message:"Try again",retryable:true}}; return; }
			yield* steerText(`Reply ${ordinal}`);
		});
		const ctx=await steerCaptainContext(db,adapter,{modelRuntimeConfig:{...resolveDefaultProductModelRuntimeConfig(),providers:{},retry:{policy:{base_delay_ms:1,max_delay_ms:1}}}}); const running=steerSend(ctx,"initial","Initial");
		try {
			await expect.poll(()=>adapter.requests.length).toBe(1); const turnId=adapter.requests[0].provenance.turn_id as string;
			admitSteer(db,turnId,"correction","Apply exactly once"); held.release();
			expect((await running).body.status).toBe("completed"); expect(adapter.requests).toHaveLength(3);
			const state=readTurnSteersSync(db,turnId)[0]; expect(state.status).toBe("applied");
			expect(state.application).toMatchObject({model_operation_status:"finished",model_outcome:"failure"});
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='steer.applied'").get()).toEqual({count:1});
			expect(adapter.requests[2].input.filter((item)=>item.text==="Apply exactly once")).toHaveLength(1);
			expect(new Set(adapter.requests.map((request)=>request.provenance.turn_id))).toEqual(new Set([turnId]));
		} finally {held.release();await running;await ctx.captainInteractionService?.waitForIdle?.();ctx.captainInteractionService?.dispose?.();}
	});

	it("leaves a Steer that only rode in failed calls out of later requests, and keeps one a retry answered", async () => {
		const db = await openTempSessionDb("steer-captain-failed-guide"); const held = steerGate(); const second = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) { await held.promise; yield* steerText("ANSWERED_INITIAL"); return; }
			if (ordinal === 2) { yield { kind: "failed", error: { code: "provider_rate_limited", message: "Try again", retryable: true } }; return; }
			if (ordinal === 3) { await second.promise; yield* steerText("RETRY_ANSWER"); return; }
			if (ordinal === 4) { yield { kind: "failed", error: { code: "provider_bad_request", message: "Refused", retryable: false } }; return; }
			yield* steerText(`Reply ${ordinal}`);
		});
		const ctx = await steerCaptainContext(db, adapter, { modelRuntimeConfig: { ...resolveDefaultProductModelRuntimeConfig(), providers: {}, retry: { policy: { base_delay_ms: 1, max_delay_ms: 1 } } } });
		const running = steerSend(ctx, "initial", "Initial task");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1); const turnId = adapter.requests[0].provenance.turn_id as string;
			// Delivered by the call that failed and answered by its retry: it stays.
			admitSteer(db, turnId, "retried-guide", "RETRIED_GUIDE"); held.release();
			await expect.poll(() => adapter.requests.length).toBe(3);
			// Delivered only by a call that failed before the Turn failed: it never got an answer.
			admitSteer(db, turnId, "late-guide", "LATE_FAILED_GUIDE"); second.release();
			expect((await running).body.status).toBe("failed");
			expect(adapter.requests[3].input.some((item) => item.text === "LATE_FAILED_GUIDE")).toBe(true);
			expect((await steerSend(ctx, "after", "Next message")).body.status).toBe("completed");
			const later = JSON.stringify(adapter.requests.at(-1)?.input);
			for (const kept of ["Initial task", "ANSWERED_INITIAL", "RETRIED_GUIDE", "RETRY_ANSWER", "Next message"]) expect(later).toContain(kept);
			expect(later).not.toContain("LATE_FAILED_GUIDE");
		} finally { held.release(); second.release(); await running; await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("retains the same Turn model budget when each final answer receives more Steer", async () => {
		const db=await openTempSessionDb("steer-captain-budget"); const held=steerGate();
		const adapter=new SteerAdapter(async function* (input,ordinal){
			if(ordinal===1)await held.promise;
			if(ordinal===2)admitSteer(db,input.request.provenance.turn_id as string,"second","Beyond the existing budget");
			yield* steerText(`Reply ${ordinal}`);
		});
		const ctx=await steerCaptainContext(db,adapter,{captainRuntimeLimits:{maxModelCallsPerTurn:2}});const running=steerSend(ctx,"initial","Initial");
		try{
			await expect.poll(()=>adapter.requests.length).toBe(1);const turnId=adapter.requests[0].provenance.turn_id as string;
			admitSteer(db,turnId,"first","Continue once");held.release();
			await running;
			// The Nth legal answer settles normally; it did not process the Guide admitted during that answer.
			expect(adapter.requests).toHaveLength(2);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id=?").get(turnId)).toEqual({count:2});
			expect(readTurnSteersSync(db,turnId).map((item)=>item.status)).toEqual(["applied","needs_retarget"]);
			expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output' ORDER BY item_ordinal DESC LIMIT 1").get(turnId)).toEqual({text_body:"Reply 2"});
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({status:"completed"});
		}finally{held.release();await running;await ctx.captainInteractionService?.waitForIdle?.();ctx.captainInteractionService?.dispose?.();}
	});

	it("budget boundary: an unfinished Graph repair keeps its fixed notice when the exhausted budget settles a pending Guide", async () => {
		const db = await openTempSessionDb("steer-captain-budget-repair");
		const invalid = graphSourceArgs({ name: "Invalid", execution_profile: { rerun: "safe", recovery: "resume", reason: "budget repair" },
			draft_graph: createGraphFixtureBuilder().start("start_1").typeScriptNode("work_1", { code: 'const n: number = "invalid"; return n;' })
				.end("end_1").edge("in", "start_1", "work_1").edge("out", "work_1", "end_1").build() }).source;
		const adapter = new SteerAdapter(async function* (input, ordinal): AsyncIterable<ModelStreamEvent> {
			if (ordinal === 1) {
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "bad-create", tool_id: "tool:graph.create", arguments_json: { source: invalid } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } }; return;
			}
			admitSteer(db, input.request.provenance.turn_id as string, "late", "A late correction");
			yield* steerText("Reply 2");
		});
		const ctx = await steerCaptainContext(db, adapter, { captainRuntimeLimits: { maxModelCallsPerTurn: 2 } });
		try {
			expect((await steerSend(ctx, "initial", "Create the graph")).body.status).toBe("completed");
			const turnId = adapter.requests[0].provenance.turn_id as string;
			expect(adapter.requests).toHaveLength(2);
			expect(readTurnSteersSync(db, turnId).map(item => item.status)).toEqual(["needs_retarget"]);
			expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output' ORDER BY item_ordinal DESC LIMIT 1").get(turnId))
				.toEqual({ text_body: CAPTAIN_GRAPH_REPAIR_INCOMPLETE_NOTICE("create") });
		} finally { await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("budget boundary: a final tool response cannot reuse an earlier answer as a legal final result", async () => {
		const db = await openTempSessionDb("steer-captain-budget-tool");
		const adapter = new SteerAdapter(async function* (input, ordinal): AsyncIterable<ModelStreamEvent> {
			const turnId = input.request.provenance.turn_id as string;
			if (ordinal === 1) {
				admitSteer(db, turnId, "continue", "Inspect the directory before answering");
				yield* steerText("An earlier answer, superseded by the next call"); return;
			}
			admitSteer(db, turnId, "late", "A late correction");
			yield { kind: "text_delta", text: "Text alongside a tool is not a final answer" };
			yield { kind: "tool_call_completed", tool_call: { tool_call_id: "last-list", tool_id: "tool:file.list", arguments_json: { path: "." } } };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
		});
		const ctx = await steerCaptainContext(db, adapter, { captainRuntimeLimits: { maxModelCallsPerTurn: 2 } });
		try {
			expect((await steerSend(ctx, "initial", "Inspect the project")).body.status).toBe("failed");
			const turnId = adapter.requests[0].provenance.turn_id as string;
			expect(adapter.requests).toHaveLength(2);
			expect(readTurnSteersSync(db, turnId).map(item => item.status)).toEqual(["applied", "needs_retarget"]);
			const terminal = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").get(turnId) as { payload_json: string };
			expect(terminal.payload_json).toContain("max_captain_model_calls_per_turn");
		} finally { await ctx.captainInteractionService?.waitForIdle?.(); ctx.captainInteractionService?.dispose?.(); }
	});

	it("budget boundary: foreground graph.run receives the child node's accepted result exactly once", async () => {
		const db = await openTempSessionDb("steer-budget-foreground");
		const version = "budget_foreground";
		await persistCompiledGraph(db, version, createGraphFixtureBuilder().start("start")
			.aiNode("ai", { context_mode: "fresh", initial_prompt: "Deliver the result" }).end("end")
			.edge("in", "start", "ai").edge("out", "ai", "end").build());
		let captainCalls = 0;
		const adapter = new SteerAdapter(async function* (input, ordinal): AsyncIterable<ModelStreamEvent> {
			if (input.request.provenance.node_run_id) {
				admitSteer(db, input.request.provenance.turn_id as string, "child-guide", "A late child correction");
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "child-complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "Accepted child result" } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } }; return;
			}
			if (++captainCalls === 1) {
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: `foreground-${ordinal}`, tool_id: "tool:graph.run", arguments_json: { graph_id: testGraphIdForVersion(version), graph_version_id: version } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } }; return;
			}
			yield* steerText("The child finished");
		});
		const ctx = await steerCaptainContext(db, adapter, { runtimeLimits: { maxModelCallsPerTurn: 1 }, shellRuntime: "disabled" });
		try {
			await steerSend(ctx, "initial", "Run the graph in the foreground");
			await ctx.captainInteractionService?.waitForIdle?.();
			expect(captainCalls).toBe(2);
			expect(adapter.requests.filter(request => request.provenance.node_run_id)).toHaveLength(1);
			const results = db.sqlite.prepare("SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_id='tool:graph.run'").all() as { json_body: string }[];
			expect(results).toHaveLength(1);
			const flowRun = db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string };
			expect(readFlowRunTerminalDeliveriesSync(db, flowRun.flow_run_id).map(delivery => delivery.channel)).toEqual(["tool_result"]);
			const captainRequests = adapter.requests.filter(request => !request.provenance.node_run_id);
			expect(captainRequests[1].input.filter(item => item.tool_result?.toolId === "tool:graph.run")).toHaveLength(1);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE conversation_id='conversation_captain'").get()).toEqual({ count: 1 });
			expect(JSON.parse(results[0].json_body)).toMatchObject({ ok: true, payload: { structured: { status: "succeeded" } } });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results result JOIN node_runs node USING(node_run_id) WHERE node.graph_node_id='ai'").get()).toEqual({ count: 1 });
		} finally { await ctx.captainInteractionService?.waitForIdle?.(); await ctx.agentRuntime?.stop(); ctx.captainInteractionService?.dispose?.(); }
	});

	it.each([[2, 2], [12, 12]])("keeps unlimited default retries within the explicit Turn budget %s", async (budget, expectedCalls) => {
		const db=await openTempSessionDb("steer-captain-retry-budget");const held=steerGate();
		const adapter=new SteerAdapter(async function*(ignoredInput,ordinal){
			if(ordinal===1){await held.promise;yield* steerText("First reply");return;}
			yield {kind:"failed",error:{code:"provider_rate_limited",message:"Retryable but budget exhausted",retryable:true}};
		});
		const retry = { policy: { base_delay_ms: 1, max_delay_ms: 1 },
			...(captureTracePosition() ? { sleep: ({ delay_ms: delayMs }: { delay_ms: number }) => { if (!advanceCaptureClock(delayMs)) throw new Error("Retry lost its capture clock"); } } : {}),
		};
		const ctx=await steerCaptainContext(db,adapter,{captainRuntimeLimits:{maxModelCallsPerTurn:budget},modelRuntimeConfig:{...resolveDefaultProductModelRuntimeConfig(),providers:{},retry}});const running=steerSend(ctx,"initial","Initial");
		try{
			await expect.poll(()=>adapter.requests.length).toBe(1);const turnId=adapter.requests[0].provenance.turn_id as string;
			admitSteer(db,turnId,"steer","Second call only");held.release();
			expect((await running).body.status).toBe("failed");expect(adapter.requests).toHaveLength(expectedCalls);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls").get()).toEqual({count:expectedCalls});
			expect(readTurnSteersSync(db,turnId)[0].application).toMatchObject({model_outcome:"failure"});
		}finally{held.release();await running;await ctx.captainInteractionService?.waitForIdle?.();ctx.captainInteractionService?.dispose?.();}
	});

});
