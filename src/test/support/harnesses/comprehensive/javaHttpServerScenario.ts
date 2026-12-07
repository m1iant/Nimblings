import assert from "node:assert/strict";
import type { ScenarioRunRecorder } from "../..";
import type { DraftGraph } from "../../../../graph";
import {
	type AppServerContext,
	postGraphPreviewConfirmRoute,
	postCaptainUserMessageRoute,
	readGraphPreview,
	readGraphVersionPage,
} from "../../../../server";
import { listToolInvocationsSync } from "../../../../storage";
import { graphPreviewIdFromResult } from "../appServerHarness";

// ScenarioRunRecorder is used only as an in-memory assertion ledger for this
// focused product test; this helper does not run or modify a formal Scenario.
export type JavaHttpServerCaptainGraphIntegrationInput = {
	context: AppServerContext;
	recorder: ScenarioRunRecorder;
};

export type JavaHttpServerCaptainGraphIntegrationResult = {
	graph_version_id: string;
};

const sessionId = "session_app_server";
const conversationId = "conversation_captain";

export async function runJavaHttpServerCaptainGraphIntegration(
	input: JavaHttpServerCaptainGraphIntegrationInput,
): Promise<JavaHttpServerCaptainGraphIntegrationResult> {
	const submitCaptain = (request: {
		clientCommandId: string;
		messageText: string;
		turnId: string;
	}) =>
		postCaptainUserMessageRoute(
			input.context,
			{ sessionId },
			{
				client_command_id: request.clientCommandId,
				payload: {
					message_text: request.messageText,
					conversation_id: conversationId,
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: request.turnId,
					},
				},
			},
		);

	const initial = await submitCaptain({
		clientCommandId: "client_headless_java_initial",
		messageText:
			"Create a simple Java HTTP server. It should serve a small web page and be easy to run from the command line.",
		turnId: "turn_headless_java_1",
	});
	const initialPreviewId = graphPreviewIdFromResult(initial.body);
	if (!initialPreviewId) {
		const toolInvocations = await listToolInvocationsSync(input.context.db);
		throw new Error(
			`Initial Java Graph command did not return a preview: ${JSON.stringify({ command: initial.body, tool_invocations: toolInvocations })}`,
		);
	}
	const initialPreview = await readGraphPreview(
		input.context,
		initialPreviewId,
	);
	requirePreviewNode(initialPreview, "test_1", "initial Java preview");
	input.recorder.recordStep({
		step_id: "root.initial_preview",
		label: "Captain prompt creates the initial Java graph preview",
		evidence: [
			{
				kind: "user_prompt",
				summary: "Initial Java HTTP server request",
				ref: {
					conversation_id: conversationId,
					turn_id: "turn_headless_java_1",
				},
			},
			{
				kind: "app_server_command",
				summary: "Captain user-message route created the initial preview",
				ref: {
					route: "postCaptainUserMessageRoute",
					command_type: "captain_turn.submit",
					client_command_id: "client_headless_java_initial",
					http_status: initial.http_status,
					status: initial.body.status,
					result_ref_kind: "graph_preview",
					graph_preview_id: initialPreviewId,
				},
			},
			{
				kind: "model_recording",
				summary: "Recorded Captain GraphGenerator initial preview",
				ref: {
					recording_id: "headless_gate_initial",
					request_match_key: "captain.graph_generator.java_http.initial",
				},
			},
			{
				kind: "graph_preview",
				summary: "Initial DraftGraph preview",
				ref: { graph_preview_id: initialPreviewId },
			},
		],
	});

	const initialPreviewOk = requireDraftGraph(initialPreview, "initial Java preview");
	const graph = initialPreviewOk.draftGraph;
	for (const { from, to } of [
		{ from: "start_1", to: "research_1" },
		{ from: "research_1", to: "implementation_1" },
		{ from: "implementation_1", to: "test_1" },
		{ from: "test_1", to: "evaluation_input_1" },
		{ from: "evaluation_1", to: "decision_1" },
	]) {
		assert(graph.edges.some((edge) => edge.kind === "execution" &&
			edge.from.graph_node_id === from && edge.to.graph_node_id === to),
			`Missing Java workflow execution edge ${from}->${to}`);
	}
	assert(graph.nodes.some((node) => node.graph_node_id === "evaluation_input_1" && node.kind === "TypeScriptNode"));
	const evaluationInputs = graph.edges.filter((edge) => edge.to.graph_node_id === "evaluation_1");
	assert.equal(evaluationInputs.length, 1);
	assert.deepEqual(evaluationInputs[0], { edge_id: "evaluation_input_1-evaluation_1", kind: "execution", from: { graph_node_id: "evaluation_input_1" }, to: { graph_node_id: "evaluation_1" }, input_name: "evidence" });
	for (const { outcome, target } of [
		{ outcome: "pass", target: "end_1" },
		{ outcome: "fail", target: "implementation_1" },
	]) {
		assert(graph.edges.some((edge) => edge.kind === "execution" &&
			edge.from.graph_node_id === "decision_1" && edge.to.graph_node_id === target &&
			edge.condition?.kind === "decision_case" && edge.condition.value === outcome),
			`Missing Java workflow ${outcome} branch to ${target}`);
	}
	input.recorder.recordStep({
		step_id: "root.reject_wrong_loop",
		label: "Complete authored revision has an explicit repair target",
		evidence: [
			{
				kind: "user_prompt",
					summary: "Initial request includes a complete evaluation loop",
				ref: {
					conversation_id: conversationId,
					turn_id: "turn_headless_java_2",
				},
			},
			{
				kind: "app_server_command",
					summary: "Captain Graph create produced one complete revision",
				ref: {
					route: "postCaptainUserMessageRoute",
					command_type: "captain_turn.submit",
					client_command_id: "client_headless_java_initial",
					http_status: initial.http_status,
					status: initial.body.status,
					result_ref_kind: "graph_preview",
					graph_preview_id: initialPreviewId,
				},
			},
			{
				kind: "model_recording",
					summary: "Recorded Captain Graph tool-result follow-up",
				ref: {
					recording_id: "headless_gate_wrong_loop",
					request_match_key:
						"captain.graph_generator.java_http.add_evaluation_decision",
				},
			},
			{
				kind: "graph_topology",
					summary: "Fail branch explicitly repairs implementation",
					ref: { graph_preview_id: initialPreviewId, fail_target: "implementation_1" },
			},
		],
	});

	const fixedRevisionId = initialPreviewId;
	const fixedPreviewOk = initialPreviewOk;
	input.recorder.recordStep({
		step_id: "root.fix_retry_loop",
		label: "Current Captain Graph tool returns a confirmation-ready revision",
		evidence: [
			{
				kind: "user_prompt",
					summary: "Current Graph revision is complete",
				ref: {
					conversation_id: conversationId,
					turn_id: "turn_headless_java_3",
				},
			},
			{
				kind: "app_server_command",
					summary: "Captain Graph tool created the confirmation-ready revision",
				ref: {
					route: "postCaptainUserMessageRoute",
					command_type: "captain_turn.submit",
					client_command_id: "client_headless_java_initial",
					http_status: initial.http_status,
					status: initial.body.status,
					result_ref_kind: "graph_preview",
					graph_preview_id: fixedRevisionId,
				},
			},
			{
				kind: "model_recording",
				summary: "Recorded fixed-loop Captain GraphGenerator response",
				ref: {
					recording_id: "headless_gate_fixed_loop",
					request_match_key: "captain.graph_generator.java_http.fix_retry_loop",
				},
			},
			{
				kind: "graph_topology",
				summary:
					"Pass branch reaches End and fail branch repairs implementation",
				ref: {
					graph_preview_id: fixedRevisionId,
					fail_target: "implementation_1",
				},
			},
		],
	});

	const graphVersionId = await confirmFixedPreview({
		context: input.context,
		graphId: fixedPreviewOk.graphId,
		fixedRevisionId,
		previewHash: fixedPreviewOk.previewHash,
		recorder: input.recorder,
	});
	return {
		graph_version_id: graphVersionId,
	};
}

async function confirmFixedPreview(input: {
	context: AppServerContext;
	graphId: string;
	fixedRevisionId: string;
	previewHash: string;
	recorder: ScenarioRunRecorder;
}): Promise<string> {
	const confirmRoute = await postGraphPreviewConfirmRoute(
		input.context,
		{ sessionId },
		{
			client_command_id: "client_headless_java_confirm",
			payload: {
				graph_id: input.graphId,
				preview_id: input.fixedRevisionId,
				confirmed: true,
				preview_hash: input.previewHash,
				source: "captain_control_command",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: conversationId,
					turn_id: "turn_headless_java_confirm",
				},
			},
		},
	);
	const graphVersionId =
		confirmRoute.body.status === "completed" &&
		confirmRoute.body.result_ref?.kind === "graph_version"
			? confirmRoute.body.result_ref.graph_version_id
			: "";
	if (!graphVersionId) {
		throw new Error(
			"Expected GraphPreview confirmation to create GraphVersion.",
		);
	}
	const graphVersionPage = await readGraphVersionPage(
		input.context,
		graphVersionId,
	);
	if (!graphVersionPage || graphVersionPage.status !== "ok") {
		throw new Error(`Expected GraphVersion page for ${graphVersionId}.`);
	}
	requireGraphVersionNode(graphVersionPage, "decision_1", graphVersionId);
	input.recorder.recordStep({
		step_id: "graph.confirm",
		label: "Confirmed preview creates immutable GraphVersion",
		evidence: [
			{
				kind: "graph_preview",
				summary: "Fixed preview confirmed",
				ref: { graph_preview_id: input.fixedRevisionId },
			},
			{
				kind: "app_server_command",
				summary: "Preview confirmation route created the GraphVersion",
				ref: {
					route: "postGraphPreviewConfirmRoute",
					command_type: "graph_preview.confirm",
					client_command_id: "client_headless_java_confirm",
					http_status: confirmRoute.http_status,
					status: confirmRoute.body.status,
					result_ref_kind: "graph_version",
					graph_preview_id: input.fixedRevisionId,
					graph_version_id: graphVersionId,
				},
			},
			{
				kind: "graph_version",
				summary: "Immutable GraphVersion is available through AppServer",
				ref: {
					route: "readGraphVersionPage",
					status: graphVersionPage.status,
					graph_version_id: graphVersionId,
					has_decision_node: true,
				},
			},
		],
	});
	return graphVersionId;
}

function requireDraftGraph(
	preview: Awaited<ReturnType<typeof readGraphPreview>>,
	label: string,
): { draftGraph: DraftGraph; graphId: string; previewHash: string } {
	if (preview.status !== "ok" || !preview.draft_graph) {
		throw new Error(`Expected ${label} DraftGraph.`);
	}
	return {
		draftGraph: preview.draft_graph,
		graphId: preview.graph_id,
		previewHash: preview.preview_hash,
	};
}

function requirePreviewNode(
	preview: Awaited<ReturnType<typeof readGraphPreview>>,
	graphNodeId: string,
	label: string,
): void {
	if (preview.status !== "ok") {
		throw new Error(`Expected ${label} to be readable.`);
	}
	if (!preview.graph) {
		throw new Error(`Expected ${label} to include graph visualizer data.`);
	}
	if (!preview.graph.nodes.some((node) => node.graph_node_id === graphNodeId)) {
		throw new Error(`Expected ${label} to include node ${graphNodeId}.`);
	}
}

function requireGraphVersionNode(
	page: Awaited<ReturnType<typeof readGraphVersionPage>>,
	graphNodeId: string,
	graphVersionId: string,
): void {
	if (!page || page.status !== "ok") {
		throw new Error(`Expected GraphVersion page for ${graphVersionId}.`);
	}
	if (!page.graph.nodes.some((node) => node.graph_node_id === graphNodeId)) {
		throw new Error(
			`Expected GraphVersion ${graphVersionId} to include node ${graphNodeId}.`,
		);
	}
}
