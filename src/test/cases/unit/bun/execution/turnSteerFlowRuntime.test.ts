import { checkGuideReentry } from "../../../../support/fixtures/server/guideReentryEquivalence.support";
import { describe, expect, it, vi } from "vitest";
import * as storage from "../../../../../storage";
import { createAINodeExecutionServices } from "../../../../../execution";
import { createGuardRunner } from "../../../../../guards";
import { createGraphWithSnapshot } from "../../../../../storage";
import { readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";
import { createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { stageOrderedInputFixture, ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { admitSteer, steerGate, steerText, SteerAdapter } from "../../../../support/fixtures/steerRuntime.support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";
import type { ModelStreamEvent } from "../../../../../model";
import { expectGuideOnlyOnOrdinaryRequest, withLateGuideCompaction } from "../../../../support/fixtures/server/guideCompaction.support";


describe("Same-Turn normalized AINode Steer execution", () => {
	it.each((["anonymous node", "Teammate node"] as const).flatMap(owner => [1, 2].flatMap(guides =>
		(["reply", "tool", "tool and compaction"] as const).map(mode => ({ owner, guides, mode })))))(
		"compares $owner Guide reentry with a fresh same-path database image ($guides Guides, $mode)", async ({ owner, guides, mode }) => {
			await checkGuideReentry(owner, guides, mode);
		});

	it.each(["anonymous node", "Teammate node"] as const)("keeps %s Guide out of compaction and applies it at the first ordinary request", async owner => {
		await withLateGuideCompaction(owner, expectGuideOnlyOnOrdinaryRequest);
	});

	it.each(["final_answer", "commentary"] as const)("budget boundary: output_parts-only %s with a pending Guide", async phase => {
		const complete = vi.spyOn(storage, "completeTurnWithAssistantOutput");
		const db = await openTempSessionDb("steer-node-budget-parts");
		const text = " \tPlease clarify the report\r\n";
		const graph = createGraphFixtureBuilder().start("start")
			.aiNode("ai", { context_mode: "fresh", initial_prompt: "Report count" }).end("end")
			.edge("in", "start", "ai").edge("out", "ai", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph_parts", graph_snapshot_id: "snapshot_parts", graph_json: graphSnapshotDocument(graph) });
		const adapter = new SteerAdapter(async function* (input): AsyncIterable<ModelStreamEvent> {
			admitSteer(db, input.request.provenance.turn_id as string, "late-guide", "A correction that cannot be processed");
			yield { kind: "completed", response: { status: "completed", output_parts: [{ kind: "assistant_text", message_phase: phase, text }] } };
		});
		const runtime = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource("steer-parts"),
			model: { provider_id: adapter.id, model_id: "image-model" }, adapter,
			runtimeLimits: { maxModelCallsPerTurn: 1, maxRepairAttemptsPerNode: 0 } });
		try {
			const started = await runtime.flowRunService.startGraphVersionRun({ graphId: "graph_parts", graphVersionId: "snapshot_parts", clientCommandId: "run", requestedBy: { actorId: "actor_captain" } });
			await runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
			expect(adapter.requests).toHaveLength(1);
			if (phase === "final_answer") {
				expect(complete).toHaveBeenCalledTimes(1);
				expect(complete.mock.calls[0]?.[1]).toMatchObject({ steer_budget_exhausted: true });
			}
			const turnId = adapter.requests[0].provenance.turn_id as string;
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id=?").get(turnId)).toEqual({ count: 1 });
			expect(readTurnSteersSync(db, turnId).map(item => item.status)).toEqual(["needs_retarget"]);
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: phase === "final_answer" ? "completed" : "failed" });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: phase === "final_answer" ? "waiting_input" : "failed" });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results WHERE node_run_id=?").get(adapter.requests[0].provenance.node_run_id as string)).toEqual({ count: 0 });
			expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output'").all(turnId)).toEqual([{ text_body: text }]);
		} finally { await runtime.agentRuntime.stop({ timeoutMs: 5000 }); complete.mockRestore(); }
	});

	it.each([
		{ mode: "completion", guide: true, teammate: false, budget: 1 },
		{ mode: "completion", guide: true, teammate: true, budget: 1 },
		{ mode: "plain reply", guide: true, teammate: false, budget: 1 },
		{ mode: "plain reply", guide: true, teammate: true, budget: 1 },
		{ mode: "completion", guide: false, teammate: false, budget: 1 },
		{ mode: "plain reply", guide: false, teammate: false, budget: 1 },
		{ mode: "schema rejected", guide: true, teammate: false, budget: 1 },
		{ mode: "Guard rejected", guide: true, teammate: false, budget: 1 },
		...[2, null, undefined].flatMap(budget => ["completion", "plain reply"].map(mode => ({ mode, guide: true, teammate: false, budget }))),
	])("budget boundary: $mode, Guide=$guide, Teammate=$teammate, limit=$budget", async ({ mode, guide, teammate, budget }) => {
		const db = await openTempSessionDb("steer-node-budget");
		const held = steerGate(), guardEntered = steerGate(), guardHeld = steerGate();
		const isPlain = mode === "plain reply", isInvalid = mode === "schema rejected" || mode === "Guard rejected";
		const continues = guide && (budget === undefined || budget === null || budget > 1);
		const draft = createGraphFixtureBuilder({ contract: { teammate_refs: teammate ? [{ teammateId: "reviewer" }] : [] } }).start("start")
			.aiNode("ai", { context_mode: "fresh", initial_prompt: "Report count", ...(teammate ? { teammate_ref: { teammateId: "reviewer" } } : {}),
				data_schema: { type: "object", required: ["count"], properties: { count: { type: "number" } }, additionalProperties: false },
				output_guard: { expression: { kind: "check", checker: { kind: "regex", input: { kind: "control_handoff" }, pattern: "^accepted" } } } })
			.end("end").edge("in", "start", "ai").edge("out", "ai", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph_budget", graph_snapshot_id: "snapshot_budget", graph_json: graphSnapshotDocument(draft) });
		const adapter = new SteerAdapter(async function* () {
			await held.promise;
			if (isPlain) { yield* steerText("Please clarify the report"); return; }
			yield { kind: "tool_call_completed", tool_call: { tool_call_id: "budget-complete", tool_id: "tool:ai_node.complete", arguments_json: {
				text: mode === "Guard rejected" ? "rejected candidate" : "accepted report", data: { count: mode === "schema rejected" ? "invalid" : 7 },
			} } };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
		});
		const guard = createGuardRunner(), evaluate = guard.evaluateExpressionAsync.bind(guard);
		let guardCalls = 0;
		guard.evaluateExpressionAsync = async input => {
			guardCalls++; guardEntered.release(); await guardHeld.promise;
			return evaluate(input);
		};
		const runtime = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource("steer-budget"),
			model: { provider_id: adapter.id, model_id: "image-model" }, adapter, guard,
			runtimeLimits: { maxModelCallsPerTurn: budget, maxRepairAttemptsPerNode: 0 },
			...(teammate ? { teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "Reviewer")) } : {}) });
		const started = await runtime.flowRunService.startGraphVersionRun({ graphId: "graph_budget", graphVersionId: "snapshot_budget", clientCommandId: "run", requestedBy: { actorId: "actor_captain" } });
		const run = runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			const turnId = adapter.requests[0].provenance.turn_id as string, nodeId = adapter.requests[0].provenance.node_run_id as string;
			// Accept Guide during the asynchronous Guard, after the real complete invocation has passed schema validation.
			if (!isPlain && mode !== "schema rejected") { held.release(); await guardEntered.promise; }
			if (guide) admitSteer(db, turnId, "late-guide", "Do not claim this correction was processed");
			held.release(); guardHeld.release(); await run;
			expect(adapter.requests).toHaveLength(continues ? 2 : 1);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE turn_id=?").get(turnId)).toEqual({ count: continues ? 2 : 1 });
			if (guide && continues) {
				expect(readTurnSteersSync(db, turnId).map(item => item.status)).toEqual(["applied"]);
				expect(adapter.requests[1].input.filter(item => item.text === "Do not claim this correction was processed")).toHaveLength(1);
			} else if (guide) expect(readTurnSteersSync(db, turnId).map(item => ({ status: item.status, application: item.application }))).toEqual([{ status: "needs_retarget", application: undefined }]);
			if (!isPlain) expect(guardCalls).toBe(mode === "schema rejected" ? 0 : continues ? 2 : 1);
			if (isInvalid) {
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "failed" });
				expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results WHERE node_run_id=?").get(nodeId)).toEqual({ count: 0 });
				if (mode === "schema rejected") {
					const node = db.sqlite.prepare("SELECT error_json FROM node_runs WHERE node_run_id=?").get(nodeId) as { error_json: string };
					expect(node.error_json).toContain("AI_NODE_RUNTIME_LIMIT_EXCEEDED");
					const tool = db.sqlite.prepare("SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_id='tool:ai_node.complete'").get() as { json_body: string };
					expect(JSON.parse(tool.json_body)).toMatchObject({ ok: false, error: { code: "tool_input_invalid" } });
				} else expect(db.sqlite.prepare("SELECT outcome FROM guard_checks WHERE node_run_id=?").all(nodeId)).toEqual([{ outcome: "failed" }]);
			} else if (isPlain) {
				expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "completed" });
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "waiting_input" });
				expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results WHERE node_run_id=?").get(nodeId)).toEqual({ count: 0 });
				expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output'").all(turnId)).toEqual(Array.from({ length: continues ? 2 : 1 }, () => ({ text_body: "Please clarify the report" })));
			} else {
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "succeeded" });
				const results = db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").all(nodeId) as { json_body: string }[];
				expect(results.map(result => JSON.parse(result.json_body))).toEqual([{ text: "accepted report", data: { count: 7 } }]);
				expect(db.sqlite.prepare("SELECT outcome FROM guard_checks WHERE node_run_id=?").all(nodeId)).toEqual(Array.from({ length: continues ? 2 : 1 }, () => ({ outcome: "passed" })));
			}
		} finally { held.release(); guardHeld.release(); await run; await runtime.agentRuntime.stop({ timeoutMs: 5000 }); }
	});

	it.each(["plain reply", "completion", "Teammate completion", "async output Guard"])("continues after %s with exact ordered input and publishes only the final result", async (mode) => {
		const db = await openTempSessionDb(`steer-flow-${mode.toLowerCase().replaceAll(" ", "-")}`);
		const held = steerGate(); const guardEntered = steerGate(); const guardHeld = steerGate();
		const teammateId = mode.startsWith("Teammate") ? "reviewer" : undefined;
		const draft = createGraphFixtureBuilder({ contract: { teammate_refs: teammateId ? [{ teammateId: teammateId }] : [] } }).start("start")
			.aiNode("ai", { context_mode: "fresh", initial_prompt: "Original assignment", ...(teammateId ? { teammate_ref: { teammateId: teammateId } } : {}),
				output_guard: { expression: { kind: "check", checker: { kind: "regex", input: { kind: "control_handoff" }, pattern: "^result-" } } } })
			.end("end").edge("in", "start", "ai").edge("out", "ai", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph_steer", graph_snapshot_id: "snapshot_steer", graph_json: graphSnapshotDocument(draft) });
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1 && mode !== "async output Guard") await held.promise;
			if (ordinal === 1 && mode === "plain reply") { yield* steerText("Original plain reply"); return; }
			yield { kind: "tool_call_completed", tool_call: { tool_call_id: `complete-${ordinal}`, tool_id: "tool:ai_node.complete", arguments_json: { text: `result-${ordinal}` } } };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
		});
		const guard = createGuardRunner(); const evaluate = guard.evaluateExpressionAsync.bind(guard); let guardCalls = 0;
		guard.evaluateExpressionAsync = async (input) => {
			guardCalls += 1;
			if (mode === "async output Guard" && guardCalls === 1) { guardEntered.release(); await guardHeld.promise; }
			return evaluate(input);
		};
		const runtime = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource(`steer-${mode}`),
			model: { provider_id: adapter.id, model_id: "image-model" }, adapter, guard,
			...(teammateId ? { teammateRegistry: teammateRegistryFor(teammateDefinition(teammateId, "Reviewer")) } : {}) });
		const started = await runtime.flowRunService.startGraphVersionRun({ graphId: "graph_steer", graphVersionId: "snapshot_steer", clientCommandId: "run", requestedBy: { actorId: "actor_captain" } });
		const run = runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			if (mode === "async output Guard") await guardEntered.promise;
			const turnId = adapter.requests[0].provenance.turn_id as string;
			const steer = admitSteer(db, turnId, "steer", await stageOrderedInputFixture(db));
			const imageOnly = teammateId ? admitSteer(db, turnId, "image-only", { parts: [(await stageOrderedInputFixture(db)).parts[1]] }) : undefined;
			held.release(); guardHeld.release();
			expect((await run).result).toMatchObject({ kind: "terminal", status: "succeeded" });
			expect(adapter.requests).toHaveLength(2);
			expect(adapter.requests[1].provenance.turn_id).toBe(turnId);
			expect(adapter.requests[1].provenance.node_run_id).toBe(adapter.requests[0].provenance.node_run_id);
			const next = adapter.requests[1].input;
			const steerIndex = next.findIndex((item) => item.provenance?.ref === steer.input_item_id);
			expect(steerIndex).toBeGreaterThan(-1);
			expect(next.filter((item) => item.provenance?.ref === steer.input_item_id)).toHaveLength(1);
			expect(next[steerIndex].content?.map((part) => part.type)).toEqual(["text", "image", "text", "image"]);
			expect(adapter.images[1]).toEqual(Array(teammateId ? 3 : 2).fill(ORDERED_INPUT_PNG.toString("base64")));
			if (mode === "plain reply") expect(next.findIndex((item) => item.text === "Original plain reply")).toBeLessThan(steerIndex);
			else expect(next.findIndex((item) => item.tool_result?.toolId === "tool:ai_node.complete")).toBeLessThan(steerIndex);
			expect(readTurnSteersSync(db, turnId)[0].status).toBe("applied");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns WHERE node_run_id IS NOT NULL").get()).toEqual({ count: 1 });
			expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").get(adapter.requests[0].provenance.node_run_id)).toEqual({ json_body: JSON.stringify({ text: "result-2" }) });
			expect(guardCalls).toBe(mode === "plain reply" ? 1 : 2);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM guard_checks").get()).toEqual({ count: mode === "plain reply" ? 1 : 2 });
			if (teammateId && imageOnly) {
				const later = await runtime.flowRunService.startGraphVersionRun({ graphId: "graph_steer", graphVersionId: "snapshot_steer", clientCommandId: "later-run", requestedBy: { actorId: "actor_captain" } });
				expect((await runtime.flowRuntimeService.kick({ flowRunId: later.flowRunId })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
				expect(adapter.requests).toHaveLength(3);
				// One Teammate, one Conversation: the later Run continues the same
				// Conversation, so the earlier Guide images are part of its own history.
				expect(adapter.requests[2].provenance.conversation_id).toBe(adapter.requests[0].provenance.conversation_id);
				const images = adapter.requests[2].input.flatMap((item) => item.content ?? []).filter((part) => part.type === "image");
				expect(images.map((part) => part.source_item_id)).toEqual([steer.input_item_id, steer.input_item_id, imageOnly.input_item_id]);
				expect(adapter.images[2]).toEqual(Array(3).fill(ORDERED_INPUT_PNG.toString("base64")));
			}
		} finally { held.release(); guardHeld.release(); await run; await runtime.agentRuntime.stop({ timeoutMs: 5000 }); }
	});
	it("does not publish a superseded completion after Steer ends with a plain reply", async () => {
		const db = await openTempSessionDb("steer-flow-superseded-completion");
		const held = steerGate();
		const draft = createGraphFixtureBuilder().start("start").aiNode("ai", { context_mode: "fresh", initial_prompt: "Initial" })
			.end("end").edge("in", "start", "ai").edge("out", "ai", "end").build();
		createGraphWithSnapshot(db, { graph_id: "graph_superseded", graph_snapshot_id: "snapshot_superseded", graph_json: graphSnapshotDocument(draft) });
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) await held.promise;
			if (ordinal === 2) { yield* steerText("Please clarify the new requirement."); return; }
			yield { kind: "tool_call_completed", tool_call: { tool_call_id: `complete-${ordinal}`, tool_id: "tool:ai_node.complete", arguments_json: { text: `result-${ordinal}` } } };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
		});
		const runtime = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses, db, ids: createDeterministicIdSource("superseded"), model: { provider_id: adapter.id, model_id: "image-model" }, adapter });
		const started = await runtime.flowRunService.startGraphVersionRun({ graphId: "graph_superseded", graphVersionId: "snapshot_superseded", clientCommandId: "run", requestedBy: { actorId: "actor_captain" } });
		const run = runtime.flowRuntimeService.kick({ flowRunId: started.flowRunId });
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			const turnId = adapter.requests[0].provenance.turn_id as string;
			const nodeId = adapter.requests[0].provenance.node_run_id as string;
			const firstGuide = admitSteer(db, turnId, "correction", "Need clarification before completion");
			const secondGuide = admitSteer(db, turnId, "second-correction", "Keep the second correction after the first");
			held.release(); await run;
			expect(adapter.requests).toHaveLength(2);
			// The Turn ended in plain text after the superseded completion: the node waits for the user.
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({status:"waiting_input"});
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({status:"completed"});
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results WHERE node_run_id=?").get(nodeId)).toEqual({count:0});
			expect(await runtime.executionControlService.submitAINodeUserMessage?.({nodeRunId:nodeId, messageText:"The clarification",clientCommandId:"clarification",requestedBy:{actorId:"actor_captain"}})).toMatchObject({status:"retry_same"});
			await runtime.drainSchedulerUntilIdle({flowRunId:started.flowRunId});
			expect(adapter.requests).toHaveLength(3);
			const nextHistory = adapter.requests[2].input;
			const firstAt = nextHistory.findIndex(item => item.provenance?.ref === firstGuide.input_item_id);
			const secondAt = nextHistory.findIndex(item => item.provenance?.ref === secondGuide.input_item_id);
			expect(firstAt).toBeGreaterThanOrEqual(0);
			expect(secondAt).toBeGreaterThan(firstAt);
			expect(adapter.requests[2].provenance.turn_id).not.toBe(turnId);
			expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").get(nodeId)).toEqual({ json_body: JSON.stringify({ text: "result-3" }) });
		} finally { held.release(); await run; await runtime.agentRuntime.stop({timeoutMs:5000}); }
	});

});
