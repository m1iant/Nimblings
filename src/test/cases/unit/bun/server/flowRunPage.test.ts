import { readFlowRunPageWithSummaryParity as readFlowRunPage } from "../../../../support/fixtures/server/flowSummaryParity";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createAppServerContextWithoutCaptain,
	ensureCaptainSessionFacts,
	runGraphVersionCommand,
	submitAINodeMessageCommand,
} from "../../../../../server";
import { readCommandByClientIdSync } from "../../../../../storage";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	drainAppServerRuntime,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server command boundary: FlowRun page DTOs", () => {
	it("applies an idle plain-reply follow-up to the same Node from its accepted Item", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(
			db,
			"FlowRun queued guidance",
			() => "2026-05-18T13:00:00.000Z",
		);
		const graphVersionId = "graph_snapshot_pending_ai_node_message";
		await persistGraphVersion(
			db,
			graphVersionId,
			interactiveAINodeDraftGraph(),
		);
		const context = createAppServerContextWithoutCaptain({
			sessionId: "session_app_server",
			db,
			ids: createDeterministicIdSource("server-pending-ai-node-message"),
			now: createDeterministicClock({
				now: "2026-05-18T13:00:01.000Z",
				step_ms: 1,
			}).tick,
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "park_interactive_pending_ai_node",
						match: { contains_text: "Discuss the deployment plan." },
						events: [
							{
								kind: "text_delta",
								text: "I am waiting for the next deployment detail.",
							},
						],
					},
				],
			}),
		});
		const run = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(graphVersionId),
			graphVersionId,
			clientCommandId: "client_command_pending_ai_node_message_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_captain",
			},
		});
		const flowRunId =
			run.status === "accepted" && run.target_ref?.kind === "flow_run"
				? run.target_ref.flow_run_id
				: "";
		expect(flowRunId).not.toBe("");
		// The node ended its reply in plain text and waits for the user.
		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"waiting_input",
		);
		const before = await readFlowRunPage(context, flowRunId);
		if (before?.status !== "ok") throw new Error("Expected FlowRun page.");
		const aiNodeRun = before.nodes.find(
			(row) => row.graph_node_id === "ai_interact",
		);
		if (!aiNodeRun?.ai_node_runtime?.conversation_id) {
			throw new Error("Expected the AINode Conversation owner.");
		}
		expect(aiNodeRun).toMatchObject({
			status: "running",
			ai_node_interaction: {
				state: "waiting_interaction",
				can_send_message: true,
				can_continue: true,
				latest_assistant_output_item_id: expect.any(String),
				latest_assistant_output_preview: {
					text: "I am waiting for the next deployment detail.",
					truncated: false,
				},
			},
		});

		expect(before.presentation?.blocked_ai_nodes).toEqual([expect.objectContaining({
			node_run_id: aiNodeRun.node_run_id, graph_node_id: "ai_interact", reason: "waiting_reply",
			preview: "I am waiting for the next deployment detail.",
		})]);

		// Idle queue application is durable even before another runtime kick.
		// A plain-reply node awaiting input is the exception to direct-chat sends.
		const runtime = context.flowRuntimeService;
		context.flowRuntimeService = undefined;
		const submitted = await submitAINodeMessageCommand(context, {
			nodeRunId: aiNodeRun.node_run_id,
			clientCommandId: "client_command_pending_ai_node_user_message",
			messageText: "Please add request logging before deployment.",
			requestedBy: { actorId: "actor_captain" },
		});
		context.flowRuntimeService = runtime;
		expect(submitted.status).toBe("accepted");
		if (submitted.status !== "accepted") {
			throw new Error("Expected queued AINode command acceptance.");
		}

		const after = await readFlowRunPage(context, flowRunId);
		expect(after).toMatchObject({ status: "ok", pending_ai_node_user_messages: [] });
		const applied = readCommandByClientIdSync(db, "client_command_pending_ai_node_user_message");
		expect(applied).toMatchObject({ status: "applied", applied_turn_id: expect.any(String) });
		if (!applied?.applied_turn_id) throw new Error("Missing applied follow-up Turn");
		expect(db.sqlite.prepare(`SELECT turn.node_run_id,turn.input_item_id,item.text_body
			FROM turns turn JOIN conversation_items item ON item.item_id=turn.input_item_id
			WHERE turn.turn_id=?`).get(applied.applied_turn_id)).toEqual({
			node_run_id: aiNodeRun.node_run_id, input_item_id: applied.input_item_id,
			text_body: "Please add request logging before deployment.",
		});
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM node_results WHERE node_run_id=?").get(aiNodeRun.node_run_id)).toEqual({ count: 0 });
		// The reply gave the waiting node work again: the Flow runs, even before any runtime kick.
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "running" });
		expect(after?.status === "ok" ? after.presentation?.blocked_ai_nodes : undefined).toBeUndefined();

		const serialized = JSON.stringify(after);
		expect(serialized).not.toContain("delivery_status");
		expect(serialized).not.toContain("target_actor_id");
		expect(serialized).not.toContain("last_event_seq");
	});

	it("derives a selected Decision edge and value from the normalized NodeResult", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_snapshot_app_server_decision";
		await persistGraphVersion(
			db,
			graphVersionId,
			buildFlowRunPageDecisionDraftGraph(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:12:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("server-decision-flow"),
			now: () => clock.tick(),
			modelCompletion: ({ graphNodeId }) =>
				graphNodeId === "classifier" ? "ship" : "unexpected",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: services.flowRunService,
			flowRuntimeService: services.flowRuntimeService,
			executionControlService: services.executionControlService,
		};
		const run = await runGraphVersionCommand(context, {
			graphId: testGraphIdForVersion(graphVersionId),
			graphVersionId,
			clientCommandId: "client_command_app_server_decision_run",
			requestedBy: { actorId: "actor_captain" },
		});
		const flowRunId =
			run.status === "accepted" && run.target_ref?.kind === "flow_run"
				? run.target_ref.flow_run_id
				: "";
		expect(flowRunId).not.toBe("");
		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });

		const page = await readFlowRunPage(context, flowRunId);
		expect(page).toMatchObject({
			status: "ok",
			flow_status: "succeeded",
			nodes: [
				{ graph_node_id: "start", execution_state: "completed" },
				{ graph_node_id: "classifier", execution_state: "completed" },
				{
					graph_node_id: "decide",
					execution_state: "completed",
					selected_edge_id: "e_decide_ship",
					decision_value: { value_kind: "string", value: "ship" },
				},
				{ graph_node_id: "ship_branch", execution_state: "completed" },
				{ graph_node_id: "end", execution_state: "completed" },
			],
		});
		if (page?.status !== "ok") throw new Error("Expected FlowRun page.");
		const decide = page.graph.nodes.find(
			(node) => node.graph_node_id === "decide",
		);
		expect(decide).toMatchObject({
			shape: "diamond",
			runtime: {
				status: "succeeded",
				execution_state: "completed",
			},
		});
		expect(page.graph.nodes.find((node) => node.graph_node_id === "fix_branch"))
			.toMatchObject({ runtime: { execution_state: "not_run" } });
		expect(page.nodes.map((node) => node.graph_node_id)).not.toContain(
			"fix_branch",
		);
		expect(
			page.node_results.map((result) => result.result_preview.text),
		).not.toContain("unexpected");
	});
});

function interactiveAINodeDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_interact", {
			label: "Interactive AI",
			initial_prompt: "Discuss the deployment plan.",
			context_mode: "fresh",
		})
		.end("end")
		.edge("e_start_ai", "start", "ai_interact")
		.edge("e_ai_end", "ai_interact", "end")
		.build();
}

function buildFlowRunPageDecisionDraftGraph() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("classifier", {
			context_mode: "fresh",
			label: "Classify branch",
			initial_prompt: "Return ship or fix.",
		})
		.decisionNode("decide", {
			label: "Choose branch",
			code: "return ctx.inputs.classifier.text.trim()",
		})
		.typeScriptNode("ship_branch", {
			label: "Ship",
			code: 'return "Selected ship branch ran."',
		})
		.typeScriptNode("fix_branch", {
			label: "Fix",
			code: 'return "Selected fix branch ran."',
		})
		.end("end")
		.edge("e_start_classifier", "start", "classifier")
		.edge("e_classifier_decide", "classifier", "decide")
		.edge("e_decide_ship", "decide", "ship_branch", { condition: {
			kind: "decision_case",
			value: "ship",
		} })
		.edge("e_decide_fix", "decide", "fix_branch", { condition: {
			kind: "decision_case",
			value: "fix",
		} })
		.edge("e_ship_end", "ship_branch", "end")
		.edge("e_fix_end", "fix_branch", "end")
		.build();
}
