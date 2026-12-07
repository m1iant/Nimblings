import { requiredInterruptValue as required } from "../../../../support/fixtures/interruptRuntime.support";
import { describe, expect, it } from "vitest";
import {
	createAppServerContextWithoutCaptain,
	ensureCaptainSessionFacts,
	submitAINodeMessageCommand,
} from "../../../../../server";
import type { AINodeExecutionServices } from "../../../../../execution";
import { createGuardRunner } from "../../../../../guards";
import { createGraphWithSnapshot, readCommandQueueStateSync, readFlowRun, readConversationRoomSync, submitCommand } from "../../../../../storage";
import { readTurnInterruptSummarySync } from "../../../../../storage/conversations/turnInterruptState";
import {
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createInMemoryTeammateRegistry,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	stageOrderedInputFixture,
	ORDERED_INPUT_PNG,
} from "../../../../support/fixtures/orderedInput.support";
import {
	steerGate,
	steerWaitForRequests,
	steerWaitForState,
	SteerAdapter,
} from "../../../../support/fixtures/steerRuntime.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

describe("AINode Send now continues the node with the message", () => {
	it.each([
		...[
		{ mode: "model", images: true }, { mode: "Teammate model", images: true },
		{ mode: "output Guard", images: true }, { mode: "late failure", images: true },
		{ mode: "model", images: false }, { mode: "queued Run now", images: false },
		{ mode: "questionnaire", images: false },
		].map(row => ({ ...row, local: false })),
		{ mode: "output Guard", images: false, local: true }, { mode: "late failure", images: false, local: true },
	])(
		"controls the $mode Turn (images=$images, node Interrupt=$local) with one bound to the same node, discards late output and never pauses the Flow",
		async ({ mode, images, local }) => {
			const db = await openTempSessionDb(
				`interrupt-flow-${mode.toLowerCase().replaceAll(" ", "-")}-${images}`,
			);
			await ensureCaptainSessionFacts(db, undefined, undefined);
			const held = steerGate();
			const guardHeld = steerGate();
			const guardEntered = steerGate();
			const teammateId = mode.startsWith("Teammate") ? "reviewer" : undefined;
			const graph = createGraphFixtureBuilder({
				contract: { teammate_refs: teammateId ? [{ teammateId: teammateId }] : [] },
			})
				.start("start")
				.typeScriptNode("message", { code: `return "UPSTREAM_MESSAGE_FOR_AI";` })
				.aiNode("ai", {
					context_mode: "fresh",
					initial_prompt: "Original",
					...(teammateId ? { teammate_ref: { teammateId: teammateId } } : {}),
					output_guard: {
						expression: {
							kind: "check",
							checker: {
								kind: "regex",
								input: { kind: "control_handoff" },
								pattern: "^result-",
							},
						},
					},
				})
				.end("end")
				.edge("in", "start", "message")
				.edge("visit", "message", "ai", { input_name: "message" })
				.edge("out", "ai", "end")
				.build();
			createGraphWithSnapshot(db, {
				graph_id: "graph_interrupt",
				graph_snapshot_id: "snapshot_interrupt",
				graph_json: graphSnapshotDocument(graph),
			});
			const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
				if (ordinal === 1 && mode === "questionnaire") {
					const ask = { tool_call_id: "ask-1", tool_id: "tool:user.input_request", arguments_json: QUESTIONNAIRE };
					yield { kind: "tool_call_completed", tool_call: ask };
					yield { kind: "completed", response: { status: "completed", tool_calls: [ask], stop_reason: "tool_calls" } };
					return;
				}
				if (ordinal === 1 && mode !== "output Guard") await held.promise;
				if (ordinal === 1 && mode === "late failure")
					throw new Error("Obsolete provider failure");
				yield {
					kind: "tool_call_completed",
					tool_call: {
						tool_call_id: `complete-${ordinal}`,
						tool_id: "tool:ai_node.complete",
						arguments_json: { text: `result-${ordinal}` },
					},
				};
				yield {
					kind: "completed",
					response: { status: "completed", stop_reason: "tool_calls" },
				};
			});
			const guard = createGuardRunner();
			const evaluate = guard.evaluateExpressionAsync.bind(guard);
			let guardCalls = 0;
			guard.evaluateExpressionAsync = async (input) => {
				guardCalls += 1;
				if (mode === "output Guard" && guardCalls === 1) {
					guardEntered.release();
					await guardHeld.promise;
				}
				return evaluate(input);
			};
			let runtime!: AINodeExecutionServices;
			const ctx = createAppServerContextWithoutCaptain({
				db,
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				ids: createDeterministicIdSource(`interrupt-${mode}`),
				model: { provider_id: adapter.id, model_id: "image-model" },
				adapter,
				guard,
				onRuntimeServices: (services) => {
					runtime = services;
				},
				...(teammateId
					? {
							teammateRegistry: createInMemoryTeammateRegistry([
								teammateDefinition(teammateId, "Reviewer"),
							]).registry,
						}
					: {}),
			});
			const started = await runtime.flowRunService.startGraphVersionRun({
				graphId: "graph_interrupt",
				graphVersionId: "snapshot_interrupt",
				clientCommandId: "run",
				requestedBy: { actorId: "actor_captain" },
			});
			const old = runtime.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});
			try {
				await steerWaitForRequests(adapter, 1, old);
				if (mode === "output Guard") await guardEntered.promise;
				if (mode === "questionnaire")
					await steerWaitForState(() => db.sqlite.prepare("SELECT status FROM input_requests").get(), { status: "pending" }, { ended: old });
				const target = adapter.requests[0].provenance;
				if (!target.conversation_id || !target.turn_id || !target.node_run_id) throw new Error("Missing node Turn provenance");
				if (local) {
					await runtime.executionControlService.interruptConversation({ conversationId: target.conversation_id, expectedTurnId: target.turn_id, clientCommandId: "local_interrupt", requestedBy: { actorId: "actor_captain" } });
					await steerWaitForState(() => readConversationRoomSync(db, target.conversation_id!).kind, "waiting_reply");
					expect(adapter.requests).toHaveLength(1);
					const sent = submitAINodeMessageCommand(ctx, { nodeRunId: target.node_run_id, messageText: "Use the newer plan", clientCommandId: "local_reply", requestedBy: { actorId: "actor_captain" } });
					await steerWaitForRequests(adapter, 2);
					expect(adapter.requests[1].provenance.turn_id).not.toBe(target.turn_id);
					expect(adapter.requests[1].provenance.node_run_id).toBe(target.node_run_id);
					expect(JSON.stringify(adapter.requests[1].input)).toContain("The user interrupted your previous Turn on this task before it finished.");
					held.release(); guardHeld.release();
					await sent; await old;
					await steerWaitForState(() => readFlowRun(db, started.flowRunId).then(flowRun => flowRun?.status), "succeeded");
					expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").all(target.node_run_id)).toEqual([{ json_body: '{"text":"result-2"}' }]);
					expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='node_result.published' AND subject_id IN (SELECT node_result_id FROM node_results WHERE node_run_id=?)").get(target.node_run_id)).toEqual({ count: 1 });
					return;
				}
				// Send now carries new input; Run now sends an input that was already queued.
				const queued = mode === "queued Run now"
					? submitCommand(db, { client_command_id: "queued_chat", command_type: "ainode.send_message", conversation_id: target.conversation_id, input: { text: "Use the newer plan" } })
					: undefined;
				if (queued && (queued.kind !== "accepted" || queued.command.status !== "queued")) throw new Error(JSON.stringify(queued));
				const scope = `conversation:${target.conversation_id}`;
				const command = required(ctx.interruptExecutionService).submit(queued?.kind === "accepted"
					? { client_command_id: "replace", queue_scope: scope, target_command_id: queued.command.command_id,
						expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq,
						expected_turn_id: target.turn_id, expected_node_run_id: target.node_run_id }
					: {
						client_command_id: "replace",
						conversation_id: target.conversation_id,
						expected_turn_id: target.turn_id,
						expected_node_run_id: target.node_run_id,
						input_content: images ? await stageOrderedInputFixture(db) : { parts: [{ type: "text", text: "Use the newer plan" }] },
					});
				expect(command.kind).toBe("accepted");
				if (command.kind !== "accepted")
					throw new Error(JSON.stringify(command));
				held.release();
				guardHeld.release();
				await required(ctx.interruptExecutionService).waitForIdle();
				await steerWaitForState(() => readFlowRun(db, started.flowRunId).then((flowRun) => flowRun?.status), "succeeded", {
					impossible: (status) => (status === "failed" || status === "cancelled" || status === "interrupted" ? `The Flow ended as ${status}` : undefined),
				});
				await old;
				const summary = required(readTurnInterruptSummarySync(db, command.command.command_id));
				expect(summary.cleanup.status).toBe("prepared");
				expect(adapter.requests).toHaveLength(2);
				expect(adapter.requests[1].provenance).toMatchObject({
					turn_id: summary.replacement_turn_id,
					node_run_id: target.node_run_id,
					conversation_id: target.conversation_id,
					flow_run_id: target.flow_run_id,
				});
				expect(adapter.requests[1].provenance.turn_id).not.toBe(target.turn_id);
				expect(adapter.images[1]).toEqual(images ? [ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")] : []);
				if (!images) expect(JSON.stringify(adapter.requests[1].input)).toContain("Use the newer plan");
				// The replaced Turn's visit message stays: the replacement continues the same visit.
				const replacementText = adapter.requests[1].input.map((item) => item.text).join("\n");
				expect(replacementText.split("UPSTREAM_MESSAGE_FOR_AI")).toHaveLength(2);
				expect(replacementText.split("Task handed to you").length).toBe(adapter.requests[0].input.map((item) => item.text).join("\n").split("Task handed to you").length);
				expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(target.turn_id)).toEqual({ status: "interrupted" });
				if (mode === "questionnaire")
					expect(db.sqlite.prepare("SELECT status FROM input_requests").get()).toEqual({ status: "cancelled" });
				expect(db.sqlite.prepare("SELECT json_body FROM node_results WHERE node_run_id=?").all(target.node_run_id)).toEqual([{ json_body: '{"text":"result-2"}' }]);
				expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='node_result.published' AND subject_id IN (SELECT node_result_id FROM node_results WHERE node_run_id=?)").get(target.node_run_id)).toEqual({ count: 1 });
				expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='flow_run.paused'").get()).toEqual({ count: 0 });
			} finally {
				held.release();
				guardHeld.release();
				const flowRun = await readFlowRun(db, started.flowRunId);
				if (flowRun && !["succeeded", "failed", "cancelled", "interrupted"].includes(flowRun.status)) {
					await runtime.executionControlService.cancelFlowRun({ flowRunId: started.flowRunId, clientCommandId: "cleanup_pending", requestedBy: { actorId: "actor_captain" } });
				}
				await old;
				await ctx.interruptExecutionService?.waitForIdle();
				await runtime.agentRuntime.stop({ timeoutMs: 5000 });
			}
		},
	);
});

const QUESTIONNAIRE = {
	questions: [{
		id: "plan",
		header: "Plan",
		question: "Which plan should this step follow?",
		options: [
			{ label: "Current plan (Recommended)", description: "Keep the plan already in the task." },
			{ label: "Newer plan", description: "Switch to the plan discussed later." },
		],
	}],
};
