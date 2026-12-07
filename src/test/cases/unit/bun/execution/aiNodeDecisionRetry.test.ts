import { describe, expect, it } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	materializeModelResponseTextSync,
	listConversationTurns,
	listModelCallsSync,
	listNodeResultsSync,
	listNodeRunsSync,
	listToolInvocationsSync,
	readFlowRun,
	readStoredEventsSync,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("flow AINode ordinary Decision retry", () => {
	it("binds a fresh follow-up Turn to the second real AINode attempt", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_ai_node_decision_retry",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("worker", {
					context_mode: "fresh",
					label: "Decision retry worker",
					initial_prompt:
						"Return retry on the first run and pass on the next run.",
				})
				.decisionNode("decision", {
					label: "Retry or finish",
					code: "return (ctx.handoffText ?? '').trim()",
				})
				.end("end")
				.edge("e_start_worker", "start", "worker")
				.edge("e_worker_decision", "worker", "decision")
				.edge("e_decision_retry", "decision", "worker", { condition: {
					kind: "decision_case",
					value: "retry",
				} })
				.edge("e_decision_end", "decision", "end", { condition: {
					kind: "decision_case",
					value: "pass",
				} })
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-07-21T09:00:00.000Z",
			step_ms: 1,
		});
		const services = createAINodeExecutionServices({
			db,
			ids: createDeterministicIdSource("ai-node-decision-retry"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "decision_retry_attempt_2",
						match: { contains_text: "AINode completed." },
						events: [
							{
								kind: "text_delta",
								text: "Attempt 2 received the durable retry result.",
							},
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_attempt_2",
									tool_id: "tool:ai_node.complete",
									arguments_json: { text: "pass" },
								},
							},
						],
					},
					{
						script_id: "decision_retry_attempt_1",
						match: { contains_text: "Task handed to you: worker" },
						events: [
							{
								kind: "text_delta",
								text: "Attempt 1 produced the durable retry result.",
							},
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete_attempt_1",
									tool_id: "tool:ai_node.complete",
									arguments_json: { text: "retry" },
								},
							},
						],
					},
				],
			}),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_ai_node_decision_retry",
			clientCommandId: "client_command_ai_node_decision_retry",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_ai_node_decision_retry",
				turnId: "turn_captain_ai_node_decision_retry",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
			status: "succeeded",
			active: false,
		});

		const modelCalls = await listModelCallsSync(db, {
			flow_run_id: started.flowRunId,
		});
		expect(modelCalls).toHaveLength(2);
		const [attempt1Call, attempt2Call] = modelCalls;
		expect(attempt1Call?.conversation_id).toEqual(expect.any(String));
		expect(attempt2Call?.conversation_id).toEqual(expect.any(String));
		expect(attempt1Call?.conversation_id).toBe(
			attempt2Call?.conversation_id,
		);
		expect(attempt1Call?.node_run_id).not.toBe(attempt2Call?.node_run_id);
		expect(attempt1Call?.turn_id).not.toBe(attempt2Call?.turn_id);
		for (const call of modelCalls) {
			expect(call).toMatchObject({
				graph_node_id: "worker",
				operation_status: "finished",
				outcome: "success",
			});
			expect(call.actor_id).toBeUndefined();
		}

		const turns = await listConversationTurns(db, {
			flow_run_id: started.flowRunId,
		});
		expect(turns).toMatchObject([
			{
				turn_id: attempt1Call?.turn_id,
				status: "completed",
				conversation_id: attempt1Call?.conversation_id,
				node_run_id: attempt1Call?.node_run_id,
				actor: {
					kind: "default_ai_node",
					discriminator: "actor_default_ai_node",
				},
			},
			{
				turn_id: attempt2Call?.turn_id,
				status: "completed",
				conversation_id: attempt2Call?.conversation_id,
				node_run_id: attempt2Call?.node_run_id,
				actor: {
					kind: "default_ai_node",
					discriminator: "actor_default_ai_node",
				},
			},
		]);

		const nodeResults = await listNodeResultsSync(db, started.flowRunId);
		expect(
			nodeResults.filter((result) => result.graph_node_id === "worker"),
		).toMatchObject([
			{
				graph_node_id: "worker",
				node_run_id: attempt1Call?.node_run_id,
				attempt: 1,
				value_kind: "json", json_body: { text: "retry" },
			},
			{
				graph_node_id: "worker",
				node_run_id: attempt2Call?.node_run_id,
				attempt: 2,
				value_kind: "json", json_body: { text: "pass" },
			},
		]);
		expect(
			nodeResults.filter((result) => result.graph_node_id === "decision"),
		).toMatchObject([
			{
				attempt: 1,
				json_body: {
					decision_value: "retry",
					selected_edge_id: "e_decision_retry",
				},
			},
			{
				attempt: 2,
				json_body: {
					decision_value: "pass",
					selected_edge_id: "e_decision_end",
				},
			},
		]);
		expect(
			(await listNodeRunsSync(db, started.flowRunId)).filter(
				(row) => row.graph_node_id === "worker",
			),
		).toMatchObject([
			{ attempt: 1, status: "succeeded" },
			{
				node_run_id: attempt2Call?.node_run_id,
				turn_id: attempt2Call?.turn_id,
				attempt: 2,
				status: "succeeded",
			},
		]);

		const invocations = await listToolInvocationsSync(db, {
			flow_run_id: started.flowRunId,
		});
		expect(invocations).toMatchObject([
			{
				source_model_call_id: attempt1Call?.model_call_id,
				source_model_tool_call_id: "call_complete_attempt_1",
				tool_id: "tool:ai_node.complete",
				turn_id: attempt1Call?.turn_id,
				node_run_id: attempt1Call?.node_run_id,
				operation_status: "finished",
				outcome: "success",
			},
			{
				source_model_call_id: attempt2Call?.model_call_id,
				source_model_tool_call_id: "call_complete_attempt_2",
				tool_id: "tool:ai_node.complete",
				turn_id: attempt2Call?.turn_id,
				node_run_id: attempt2Call?.node_run_id,
				operation_status: "finished",
				outcome: "success",
			},
		]);

		const responses = await Promise.all(
			modelCalls.map(async (call) =>
				parseStoredModelResponse(
					await materializeModelResponseTextSync(db, call.model_call_id ?? ""),
				),
			),
		);
		for (const call of modelCalls) {
			expect(call).not.toHaveProperty("request_manifest_id");
		}
		expect(responses).toMatchObject([
			{
				tool_calls: [
					{
						tool_call_id: "call_complete_attempt_1",
						tool_id: "tool:ai_node.complete",
						arguments_json: { text: "retry" },
					},
				],
			},
			{
				tool_calls: [
					{
						tool_call_id: "call_complete_attempt_2",
						tool_id: "tool:ai_node.complete",
						arguments_json: { text: "pass" },
					},
				],
			},
		]);

		const events = readStoredEventsSync(db);
		expect(
			events.filter(
				(event) =>
					event.event_type === "node_run.recovery_selected" &&
					event.subject_kind === "node_run",
			),
		).toEqual([]);
		expect(
			events.filter(
				(event) =>
					event.event_type === "model.model_call.interrupted" &&
					(event.payload as { model_call_id?: string }).model_call_id ===
						attempt2Call?.model_call_id,
			),
		).toEqual([]);
		expect(
			events.filter(
				(event) =>
					event.event_type === "tools.tool_invocation.interrupted" &&
					(event.payload as { tool_invocation_id?: string })
						.tool_invocation_id === invocations[1]?.tool_invocation_id,
			),
		).toEqual([]);

		expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
			status: "succeeded",
			active: false,
		});
	});
});

function parseStoredModelResponse(value: string | null): {
	tool_calls: Array<{
		tool_call_id: string;
		tool_id: string;
		arguments_json: unknown;
	}>;
} {
	if (!value) throw new Error("Expected stored ModelResponse content.");
	const parsed = JSON.parse(value) as { tool_calls?: unknown };
	if (!Array.isArray(parsed.tool_calls)) {
		throw new Error("Stored ModelResponse content is missing tool calls.");
	}
	return parsed as {
		tool_calls: Array<{
			tool_call_id: string;
			tool_id: string;
			arguments_json: unknown;
		}>;
	};
}
