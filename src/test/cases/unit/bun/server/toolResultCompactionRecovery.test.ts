import { afterEach, describe, expect, it } from "vitest";
import { applyHostModelLimits, TurnSteerSelectionStaleError } from "../../../../../core";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { resumeRecoveredCaptainAndAgentWork } from "../../../../../server/bootstrap/start";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { estimateModelRequestInputTokens } from "../../../../../modelContext";
import { isSessionRuntimeClosingYield } from "../../../../../execution";
import { writeConversationModelOverride } from "../../../../../config/conversationModelOverride";
import type { ModelRequest, ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { testTime } from "../../../../support/common/testTime";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepReply } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { admitSteer } from "../../../../support/fixtures/steerRuntime.support";
import { submitTurnSteerActionCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import { readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";

const TOOL = "tool:unseen_result.read";
const TARGET = "UNSAMPLED_RESULT_56\n" + "exact result body\n".repeat(240);
const WARMUP = "Earlier sampled result\n".repeat(400);
const CHECKPOINT = "CHECKPOINT_56: earlier work was summarised.";
type Owner = "Captain" | "anonymous node" | "Teammate node";
type Boundary = "before ordinary request" | "after failed ordinary request" | "after compaction only" | "after successful ordinary request";
const compact = (request: ModelRequest) => request.input.some(item => item.provenance?.ref === "context-compaction-request");
const read = (name: string): ModelToolCall => ({ tool_call_id: `read_${name}`, tool_id: TOOL, arguments_json: { name } });
// Real usage makes Captain's mid-Turn compaction admission independent of an
// estimate-only ledger. The provider still answers only the actual request.
function answer(request: ModelRequest, tools?: ModelToolCall[], text = "DONE"): KeepReply {
	return { events: [
		...(tools ? tools.map(toolCall => ({ kind: "tool_call_completed" as const, tool_call: toolCall })) : [{ kind: "text_delta" as const, text }]),
		{ kind: "completed", response: { status: "completed", stop_reason: tools ? "tool_calls" : "stop", tool_calls: tools,
			usage: { input_tokens: estimateModelRequestInputTokens(request), output_tokens: 1 } } },
	] };
}
afterEach(() => applyHostModelLimits(undefined));

describe("durable tool-result visibility across close/reopen and compaction", () => {
	it("Captain: a Guide rebuild after result commit retains the unread original through compaction", async () => {
		const tag = "unseen-58-guide";
		const compactModel = `${tag}-compact`;
		const limits = { [tag]: { context_window: 128_000, compact_percent: 99 }, [compactModel]: { context_window: 128_000, compact_percent: 1 } };
		applyHostModelLimits(limits);
		let world!: AsyncKeepWorld;
		let executed = 0;
		let rejectedStart = 0;
		let selectedGuide!: ReturnType<typeof admitSteer>;
		let replacementGuide!: ReturnType<typeof admitSteer>;
		let target!: { result_item_id: string; tool_invocation_id: string };
		await withAsyncKeepWorld({ tag, contextOptions: { modelLimits: limits,
			modelCallPersistenceDecorator: base => ({
				resolveModelSelection: base.resolveModelSelection?.bind(base),
				allocateIds: base.allocateIds.bind(base), writeArtifact: base.writeArtifact.bind(base),
				async appendEvent(event) {
					if (event.event_type !== "model.model_call.started" || !event.request || rejectedStart || !selectedGuide || compact(event.request)) return base.appendEvent(event);
					// The result has really committed, but no ordinary request has sampled it.
					target = world.db.sqlite.prepare("SELECT result_item_id,tool_invocation_id FROM tool_invocations WHERE tool_id=? ORDER BY rowid DESC LIMIT 1").get(TOOL) as typeof target;
					expect(target.result_item_id).toBeTruthy();
					expect(world.model.requests).toHaveLength(2);
					expect(world.model.requests.every(call => !call.request.input.some(item => item.provenance?.ref === target.result_item_id))).toBe(true);
					expect(submitTurnSteerActionCommand(world.db, { command_type: "steer.cancel", client_command_id: "cancel_old_selection",
						conversation_id: "conversation_captain", steer_command_id: selectedGuide.command_id }).kind).toBe("accepted");
					replacementGuide = admitSteer(world.db, event.request.provenance.turn_id!, "guide_after_commit", "Use the exact unread target result.");
					try { await base.appendEvent(event); }
					catch (error) {
						expect(error).toBeInstanceOf(TurnSteerSelectionStaleError);
						rejectedStart++;
						// The real rejected first start goes to the outer Captain owner, not a
						// provider retry. Its replacement then uses the lower compaction gate.
						expect(writeConversationModelOverride(world.db.session.db_path, "conversation_captain", {
							model_id: compactModel, reasoning_effort: null, expected_revision: 0,
						}).status).toBe("ok");
						throw error;
					}
					throw new Error("Cancelled Guide selection unexpectedly started a ModelCall");
				},
			}), extraCapabilities: [{ capability_id: "runtime.unseen_result.read", phase: "phase2", handlers: [{
				spec: { tool_id: TOOL, display_name: "Read fixture result", description: "Read a test-owned result.",
					input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
					kind: "introspection", mutating: false, source: { component: "introspection", ref: "unseen-result-fixture" },
					annotations: { read_only: true, mutating: false } },
				async execute(input, context) {
					executed++;
					const name = (input as { name: string }).name;
					if (name === "target") selectedGuide = admitSteer(world.db, context.provenance.turn_id!, "old_selection", "Cancelled before dispatch.");
					return { ok: true, summary: name, modelText: name === "target" ? TARGET : WARMUP };
				},
			}] }] }, script: call => {
			if (call.index > 3) throw new Error("Unexpected extra request after Captain Guide rebuild");
			if (compact(call.request)) return answer(call.request, undefined, CHECKPOINT);
			return call.index < 2 ? answer(call.request, [read(call.index === 0 ? "warmup" : "target")]) : answer(call.request);
		} }, async w => {
			world = w;
			await w.sendCaptain("Read warmup, then the target result, then answer.");
			await w.waitForCaptainIdle();
			expect(rejectedStart).toBe(1);
			expect(executed).toBe(2);
			expect(w.model.requests.map(call => compact(call.request))).toEqual([false, false, true, false]);
			const [summary, next] = w.model.requests.slice(2).map(call => call.request);
			const result = (request: ModelRequest) => request.input.find(item => item.tool_result?.toolCallId === "read_target");
			expect(result(summary!)?.tool_result?.modelText).toContain("UNSAMPLED_RESULT_56");
			expect(result(next!)?.tool_result?.modelText).toBe(result(summary!)?.tool_result?.modelText);
			const checkpoint = JSON.parse((w.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get() as { json_body: string }).json_body);
			expect(checkpoint.retained_item_ids).toContain(target.result_item_id);
			expect(next!.input.filter(item => item.provenance?.ref === replacementGuide.input_item_id)).toHaveLength(1);
			expect(JSON.stringify(next!.input)).not.toContain("Cancelled before dispatch.");
			const turnId = w.model.requests[0]!.turnId!;
			expect(w.model.requests.every(call => call.turnId === turnId)).toBe(true);
			expect(readTurnSteersSync(w.db, turnId).map(guide => guide.status)).toEqual(["cancelled", "applied"]);
			expect(w.db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: 1 });
		});
	}, testTime(30_000));

	for (const owner of ["Captain", "anonymous node", "Teammate node"] as const) {
		for (const boundary of ["before ordinary request", "after failed ordinary request", "after compaction only", "after successful ordinary request"] as const) {
			it(`${owner}: ${boundary}, reopen then compact uses successful request inclusion`, async () => {
				await recoveryCase(owner, boundary);
			}, testTime(30_000));
		}
	}
});

async function recoveryCase(owner: Owner, boundary: Boundary) {
	const tag = `unseen-56-${owner}-${boundary}`;
	const compactionModel = `${tag}-compact`;
	applyHostModelLimits({ [tag]: { context_window: 128_000, compact_percent: 99 }, [compactionModel]: { context_window: 128_000, compact_percent: 1 } });
	let paused = false;
	let world!: AsyncKeepWorld;
	let flowRunId: string | undefined;
	let executed = 0;
	let reopened = false;
	const successful = boundary === "after successful ordinary request";
	const failed = boundary === "after failed ordinary request";
	const compactionOnly = boundary === "after compaction only";
	const requests = new Map<string, ModelRequest>();
	const observeRun = (run: Promise<unknown>) => run.catch(error => { if (!isSessionRuntimeClosingYield(error)) throw error; });
	const control = () => ({ flowRunId: flowRunId!, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
	async function pause() {
		const result = owner === "Captain"
			? (await postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action: "pause" }, {
				client_command_id: "pause_before_close", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } },
			})).body
			: await pauseFlowRunCommand(world.context, control());
		expect(result).toMatchObject({ status: "completed" });
		paused = true;
	}
	await withAsyncKeepWorld({ tag, teammates: [teammateDefinition("reader", "Read the requested result.")],
		contextOptions: { modelLimits: { [tag]: { context_window: 128_000, compact_percent: 99 },
			[compactionModel]: { context_window: 128_000, compact_percent: 1 } },
			modelCallPersistenceDecorator: base => ({
				resolveModelSelection: base.resolveModelSelection?.bind(base),
				allocateIds: base.allocateIds.bind(base), writeArtifact: base.writeArtifact.bind(base),
				async appendEvent(event) {
				if (event.event_type === "model.model_call.started" && event.request) requests.set(event.model_call_id, event.request);
				await base.appendEvent(event);
				const request = requests.get(event.model_call_id);
				if (!reopened && request && ((failed && event.event_type === "model.model_call.failed") ||
					(compactionOnly && compact(request) && event.event_type === "model.model_call.completed"))) await pause();
			} }), extraCapabilities: [{
			capability_id: "runtime.unseen_result.read", phase: "phase2", handlers: [{
				spec: { tool_id: TOOL, display_name: "Read fixture result", description: "Read a test-owned result.",
					input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
					kind: "introspection", mutating: false, source: { component: "introspection", ref: "unseen-result-fixture" },
					annotations: { read_only: true, mutating: false } },
				async execute(input, context) {
					executed++;
					const name = (input as { name: string }).name;
					// Pause through the real public control before returning the result.
					// The handler then finishes and its result commits before the owner parks.
					if (name === (successful ? "fence" : "target") && !failed && !compactionOnly) await pause();
					if (name === "target" && compactionOnly) {
						// A normal conversation model switch lowers the compaction gate
						// before R could enter an ordinary request; no fake usage is needed.
						expect(writeConversationModelOverride(world.db.session.db_path, context.provenance.conversation_id!, {
							model_id: compactionModel, reasoning_effort: null, expected_revision: 0,
						}).status).toBe("ok");
					}
					return { ok: true, summary: name, modelText: name === "target" ? TARGET : name === "warmup" ? WARMUP : "fence" };
				},
			}],
		}] },
		script: call => {
			if (call.index > 8) throw new Error("Unexpected extra model request in visibility recovery case");
			if (owner !== "Captain" && call.actorId === "actor_captain") return answer(call.request, undefined, "Flow completion noted.");
			if (compact(call.request)) return answer(call.request, undefined, compactionOnly && !reopened ? "" : CHECKPOINT);
			if (reopened) return answer(call.request, owner === "Captain" ? undefined : [{ tool_call_id: "finish_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "DONE" } }]);
			if (failed && executed === 2) return { fail: { code: "provider_context_length", message: "Refused request is not evidence that R was read." } };
			return answer(call.request, [read(executed === 0 ? "warmup" : executed === 1 ? "target" : "fence")]);
		},
	}, async w => {
		world = w;
		let running: Promise<unknown> | undefined;
		try {
			if (owner === "Captain") running = observeRun(w.sendCaptain("Read warmup, then the exact target result, then finish."));
			else {
				const named = owner === "Teammate node";
				const saved = await w.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reader" }] : [] } })
					.start("start").aiNode("reader", { context_mode: "fresh", initial_prompt: "Read warmup, then the exact target result, then finish.",
						...(named ? { teammate_ref: { teammateId: "reader" } } : {}) })
					.end("end").edge("in", "start", "reader").edge("out", "reader", "end").build());
				const started = await w.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "run_reader", requestedBy: { actorId: "actor_captain" } });
				flowRunId = started.flowRunId;
				if (!flowRunId) throw new Error(JSON.stringify(started));
				running = observeRun(w.context.flowRuntimeService!.kick({ flowRunId: flowRunId }));
			}
			await expect.poll(() => paused, { message: "the real read handler pauses its owner before the next request" }).toBe(true);
			await expect.poll(() => w.db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE result_item_id IS NOT NULL").get()).toEqual({ n: successful ? 3 : 2 });
			if (flowRunId) await expect.poll(() => w.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId!)).toEqual({ status: "paused" });
			const target = w.db.sqlite.prepare("SELECT tool.tool_invocation_id,tool.result_item_id FROM tool_invocations tool JOIN conversation_items call ON call.item_id=tool.source_tool_call_item_id WHERE json_extract(call.json_body,'$.arguments_json.name')='target'").get() as { tool_invocation_id: string; result_item_id: string };
			expect(target.result_item_id).toBeTruthy();
			const before = w.model.requests.length;
			expect(before).toBe(successful || failed || compactionOnly ? 3 : 2);
			const includesTarget = (request: ModelRequest) => request.input.some(item => item.tool_result?.toolCallId === "read_target");
			expect(w.model.requests.filter(call => includesTarget(call.request))).toHaveLength(successful || failed || compactionOnly ? 1 : 0);
			if (compactionOnly) {
				expect(compact(w.model.requests.at(-1)!.request)).toBe(true);
				expect(w.db.sqlite.prepare("SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id ORDER BY call.rowid DESC LIMIT 1").get()).toEqual({ outcome: "success" });
				// The empty compaction completed as a call but published no checkpoint.
				// Recovery may compact again without violating the no-repeat gate.
				expect(w.db.sqlite.prepare("SELECT count(*) AS n FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get()).toEqual({ n: 0 });
			}
			if (failed) expect(w.db.sqlite.prepare("SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id ORDER BY call.rowid DESC LIMIT 1").get()).toEqual({ outcome: "failure" });
			// Stop all writers before reopening the same database; no forced status
			// writes or restarted in-flight ModelCalls are needed for this boundary.
			await w.closeComponents();
			await running;
			reopened = true;
			w.options.captainContextCompactionThresholdTokens = 1;
			applyHostModelLimits({ [tag]: { context_window: 128_000, compact_percent: 1 }, [compactionModel]: { context_window: 128_000, compact_percent: 1 } });
			w.options.contextOptions!.modelLimits = { [tag]: { context_window: 128_000, compact_percent: 1 }, [compactionModel]: { context_window: 128_000, compact_percent: 1 } };
			await w.reopenRecovered();
			await resumeRecoveredCaptainAndAgentWork(w.context, w.recovery);
			if (flowRunId) {
				expect(await resumeFlowRunCommand(w.context, control())).toMatchObject({ status: "completed" });
				running = observeRun(w.context.flowRuntimeService!.kick({ flowRunId: flowRunId }));
			} else {
				expect((await postSessionExecutionControlRoute(w.context, { sessionId: w.context.sessionId, action: "continue" }, {
					client_command_id: "continue_after_reopen", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } },
				})).body).toMatchObject({ status: "completed" });
			}
			const ownerCalls = () => w.model.requests.slice(before).filter(call => owner === "Captain" || Boolean(call.request.provenance.node_run_id));
			await expect.poll(() => ownerCalls().filter(call => !compact(call.request)).length).toBe(1);
			await w.waitForCaptainIdle();
			if (flowRunId) await running;
			const after = ownerCalls();
			expect(after.map(call => compact(call.request))).toEqual([true, false]);
			expect(includesTarget(after[0]!.request), "the summariser received R; retaining it is a visibility decision, not a left-out-step fallback").toBe(true);
			const checkpoint = w.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint' ORDER BY item_ordinal DESC LIMIT 1").get() as { json_body: string };
			const retained = (JSON.parse(checkpoint.json_body).retained_item_ids ?? []) as string[];
			expect(retained.some(id => [target.result_item_id, target.tool_invocation_id, "read_target"].includes(id)), "checkpoint must retain R exactly when no successful ordinary request included it").toBe(!successful);
			const result = after[1]!.request.input.filter(item => item.tool_result?.toolCallId === "read_target");
			expect(result).toHaveLength(successful ? 0 : 1);
			if (!successful) {
				const projection = after[0]!.request.input.find(item => item.tool_result?.toolCallId === "read_target")!.tool_result!.modelText;
				expect(projection).toContain("UNSAMPLED_RESULT_56");
				expect(result[0]!.tool_result?.modelText).toBe(projection);
			}
			expect(executed, "recovery must not repeat the read").toBe(successful ? 3 : 2);
		} catch (error) {
			console.error("visibility recovery boundary", { owner, boundary, executed, reopened,
				calls: w.model.requests.map(call => ({ compact: compact(call.request), toolVisible: call.request.tools?.some(tool => tool.id === TOOL), text: call.request.input.filter(item => item.tool_result).map(item => item.text.slice(0, 160)) })),
				turns: w.db.sqlite.prepare("SELECT status FROM turns").all(),
				tools: w.db.sqlite.prepare("SELECT tool_id,error_json FROM tool_invocations").all(),
			});
			throw error;
		} finally {
			if (flowRunId) await cancelFlowRunCommand(w.context, control());
			await w.closeComponents();
			await running;
		}
	});
}
