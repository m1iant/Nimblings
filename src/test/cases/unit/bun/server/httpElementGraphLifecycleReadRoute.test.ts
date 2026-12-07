import { createGraphFixtureBuilder } from "../../../../support";
import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createNodeRun,
	publishOutputNode,
	publishNodeResult,
	startInputRequest,
	startNodeRun,
} from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const GRAPH_VERSION_PROMPT_SECRET = "HTTP_ELEMENT_GRAPH_VERSION_PROMPT_SECRET";
const INPUT_REQUEST_PROMPT_SECRET = "HTTP_ELEMENT_INPUT_REQUEST_PROMPT_SECRET";
const OUTPUT_EMISSION_SECRET = "HTTP_ELEMENT_OUTPUT_EMISSION_SECRET";

describe("server Node HTTP graph lifecycle Element read routes", () => {
	it("serves graph lifecycle ElementPages through the real Node HTTP listener", async () => {
		const db = await openTempSessionDb();
		await appendGraphElementFixture(db);
		const sessionId = db.session.session_id;
		const context: AppServerContext = {
			sessionId,
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);
		const previewElementId = "graph-preview:graph_preview_http_element";
		const graphElementId = `graph:${testGraphIdForVersion("graph_version_http_element")}`;
		const flowElementId = "flow-run:flow_run_http_element";
		const inputElementId = "input-request:input_request_http_element";
		const outputElementId =
			"output-node-emission:node_run_output_http_element";

		try {
			const tree = await fetchJson(
				`${listener.url}/sessions/${sessionId}/elements/tree`,
			);
			expect(tree.statusCode).toBe(200);
			const treeBody = tree.body as ElementTreeHttpBody;
			const flatTree = flattenElements(treeBody.nodes);
			expect(flatTree.find((node) => node.element_id === flowElementId)).not.toHaveProperty("badge");
			expect(flatTree).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						element_id: graphElementId,
						kind: "graph",
						page_ref: expect.objectContaining({
							page_kind: "graph",
						}),
					}),
					expect.objectContaining({
						element_id: flowElementId,
						kind: "flow_run",
						parent_element_id: graphElementId,
						page_ref: expect.objectContaining({
							page_kind: "flow_run",
						}),
					}),
				]),
			);
			expect(
				flatTree.some((node) =>
					[
						"graph_preview",
						"graph_version",
						"input_request",
						"output_node_emission",
					].includes(node.kind),
				),
			).toBe(false);
			const serializedTree = JSON.stringify(tree.body);
			expect(serializedTree).not.toContain(GRAPH_VERSION_PROMPT_SECRET);
			expect(serializedTree).not.toContain(INPUT_REQUEST_PROMPT_SECRET);
			expect(serializedTree).not.toContain(OUTPUT_EMISSION_SECRET);
			expectGraphLifecycleElementRedacted(serializedTree, db);

			const previewPage = await fetchJson(
				`${listener.url}/sessions/${sessionId}/elements/${encodeURIComponent(
					previewElementId,
				)}`,
			);
			expect(previewPage).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: sessionId,
					element_id: previewElementId,
				},
			});
			const serializedPreviewPage = JSON.stringify(previewPage.body);
			expectGraphLifecycleElementRedacted(serializedPreviewPage, db);

			const graphPage = await fetchJson(
				`${listener.url}/sessions/${sessionId}/elements/${encodeURIComponent(
					graphElementId,
				)}`,
			);
			const serializedGraphPage = JSON.stringify(graphPage.body);
			expect(graphPage.statusCode).toBe(200);
			expect(graphPage.body).toMatchObject({
				status: "ok",
				session_id: sessionId,
				element_id: graphElementId,
				page_kind: "graph",
				body: {
					status: "ok",
					graph_id: testGraphIdForVersion("graph_version_http_element"),
					graph_version_id: "graph_version_http_element",
					graph_payload: {
						nodes: expect.arrayContaining([
							expect.objectContaining({ graph_node_id: "ai_complete" }),
						]),
					},
					graph: {
						view: "graph_version",
						graph_version_id: "graph_version_http_element",
					},
				},
			});
			expect(serializedGraphPage).toContain(GRAPH_VERSION_PROMPT_SECRET);
			expectGraphLifecycleElementRedacted(serializedGraphPage, db);

			const flowPage = await fetchJson(
				`${listener.url}/sessions/${sessionId}/elements/${encodeURIComponent(
					flowElementId,
				)}`,
			);
			expect(flowPage.statusCode).toBe(200);
			expect(flowPage.body).toMatchObject({
				status: "ok",
				session_id: sessionId,
				element_id: flowElementId,
				page_kind: "flow_run",
				body: {
					status: "ok",
					kind: "flow_run",
					flow_run_id: "flow_run_http_element",
					graph_version_id: "graph_version_http_element",
					graph: {
						view: "flow_run",
						flow_run_id: "flow_run_http_element",
					},
				},
			});
			const serializedFlowPage = JSON.stringify(flowPage.body);
			expect(serializedFlowPage).toContain(GRAPH_VERSION_PROMPT_SECRET);
			expect(serializedFlowPage).toContain(INPUT_REQUEST_PROMPT_SECRET);
			expect(serializedFlowPage).toContain(OUTPUT_EMISSION_SECRET);
			expectGraphLifecycleElementRedacted(serializedFlowPage, db);

			const inputPage = await fetchJson(
				`${listener.url}/sessions/${sessionId}/elements/${encodeURIComponent(
					inputElementId,
				)}`,
			);
			const serializedInputPage = JSON.stringify(inputPage.body);
			expect(inputPage.statusCode).toBe(200);
			expect(inputPage.body).toMatchObject({
				status: "ok",
				session_id: sessionId,
				element_id: inputElementId,
				page_kind: "input_request",
				body: {
					status: "ok",
					detail_kind: "input",
					operation: {
						operation_id: "input_request_http_element",
						operation_kind: "tool",
						operation_status: "running",
					},
					view: {
						kind: "input",
						input_request_id: "input_request_http_element",
						flow_run_id: "flow_run_http_element",
						source_kind: "input_node",
						status: "pending",
						answer_present: false,
						question: expect.stringContaining(INPUT_REQUEST_PROMPT_SECRET),
					},
				},
			});
			expect(serializedInputPage).toContain(INPUT_REQUEST_PROMPT_SECRET);
			expectGraphLifecycleElementRedacted(serializedInputPage, db);

			const outputPage = await fetchJson(
				`${listener.url}/sessions/${sessionId}/elements/${encodeURIComponent(
					outputElementId,
				)}`,
			);
			expect(outputPage.statusCode).toBe(200);
			expect(outputPage.body).toMatchObject({
				status: "ok",
				session_id: sessionId,
				element_id: outputElementId,
				page_kind: "output_node_emission",
				body: {
					output_emission_id: "node_run_output_http_element",
					output_preview: { truncated: true },
				},
			});
			const serializedOutputPage = JSON.stringify(outputPage.body);
			expect(serializedOutputPage).not.toContain(OUTPUT_EMISSION_SECRET);
			expectGraphLifecycleElementRedacted(serializedOutputPage, db);

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/elements/${encodeURIComponent(
					flowElementId,
				)}`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				element_id: flowElementId,
			});
			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain(GRAPH_VERSION_PROMPT_SECRET);
			expect(wrongSessionSerialized).not.toContain(INPUT_REQUEST_PROMPT_SECRET);
			expect(wrongSessionSerialized).not.toContain(OUTPUT_EMISSION_SECRET);
			expectGraphLifecycleElementRedacted(wrongSessionSerialized, db);
		} finally {
			await listener.close();
		}
	});
});

async function appendGraphElementFixture(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): Promise<void> {
	const draft = createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_complete", {
			context_mode: "fresh",
			label: "Produce Element output",
			initial_prompt: `Run graph Element wrapper. ${GRAPH_VERSION_PROMPT_SECRET}`,
		})
		.outputNode("output", { label: "Display Element output" })
		.inputNode("input", {
			label: "Element input",
			prompt: "Collect the target.",
			answer_label: "Target",
		})
		.end("end")
		.edge("e_start_ai", "start", "ai_complete")
		.edge("e_ai_output", "ai_complete", "output")
		.edge("e_output_input", "output", "input")
		.edge("e_input_end", "input", "end")
		.build();
	await createRunningGraphNodeFixture(db, {
		graphVersionId: "graph_version_http_element",
		flowRunId: "flow_run_http_element",
		nodeRunId: "node_run_producer_http_element",
		graphNodeId: "ai_complete",
		draft,
		createdAt: "2026-05-23T09:00:02.000Z",
	});
	const result = publishNodeResult(db, {
		node_result_id: "node_result_http_element",
		node_run_id: "node_run_producer_http_element",
		value: {
			kind: "text",
			text: `${"Element output preview. ".repeat(
				18,
			)}${OUTPUT_EMISSION_SECRET}`,
		},
		created_at: "2026-05-23T09:00:03.000Z",
	});
	createNodeRun(db, {
		node_run_id: "node_run_output_http_element",
		flow_run_id: "flow_run_http_element",
		graph_node_id: "output",
		status: "ready",
		created_at: "2026-05-23T09:00:04.000Z",
	});
	startNodeRun(
		db,
		"node_run_output_http_element",
		"2026-05-23T09:00:04.100Z",
	);
	publishOutputNode(db, {
		output_node_run_id: "node_run_output_http_element",
		producer_node_run_id: "node_run_producer_http_element",
		source_node_result_id: result.node_result_id,
		created_at: "2026-05-23T09:00:04.200Z",
	});
	createNodeRun(db, {
		node_run_id: "node_run_input_http_element",
		flow_run_id: "flow_run_http_element",
		graph_node_id: "input",
		status: "ready",
		created_at: "2026-05-23T09:00:05.000Z",
	});
	startNodeRun(
		db,
		"node_run_input_http_element",
		"2026-05-23T09:00:05.100Z",
	);
	startInputRequest(db, {
		tool_invocation_id: "input_request_http_element",
		direct: {
			node_run_id: "node_run_input_http_element",
			input: {
				prompt: `${"Element input prompt preview. ".repeat(
					18,
				)}${INPUT_REQUEST_PROMPT_SECRET}`,
				answer_label: "Target",
			},
		},
		created_at: "2026-05-23T09:00:05.200Z",
	});
}

function flattenElements(
	nodes: ElementTreeNodeHttpBody[],
): ElementTreeNodeHttpBody[] {
	return nodes.flatMap((node) => [
		node,
		...flattenElements(node.children ?? []),
	]);
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

function expectGraphLifecycleElementRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"prompt_text",
		"diagnostics_json",
		"graph_payload_json",
		"payload_json",
		"report_ref_json",
		"latest_error_ref_json",
		"content_refs_json",
		"output_text",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

type ElementTreeHttpBody = {
	nodes: ElementTreeNodeHttpBody[];
};

type ElementTreeNodeHttpBody = {
	element_id: string;
	kind: string;
	page_ref?: unknown;
	children?: ElementTreeNodeHttpBody[];
};
