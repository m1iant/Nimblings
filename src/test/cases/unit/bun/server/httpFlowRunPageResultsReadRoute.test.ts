import { describe, expect, it } from "vitest";

import { buildOutputDraftGraph } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createNodeRun,
	publishOutputNode,
	publishNodeResult,
	startNodeRun,
} from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { publishTestArtifact } from "../../../../support/harnesses/storageHarness";

describe("server Node HTTP FlowRun page result read route", () => {
	it("serves node result and output summaries without raw result bodies", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_version_http_result_page",
			flowRunId: "flow_run_http_result_page",
			nodeRunId: "node_run_http_result_page",
			graphNodeId: "ai_complete",
			draft: buildOutputDraftGraph(),
			createdAt: "2026-05-23T12:00:00.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;
		const nodeResultContent = publishTestArtifact(db, {
			artifact_kind: "flow.node_result.content",
			mime: "text/plain",
			text: "HTTP_FLOW_RESULT_CONTENT_BODY_SECRET",
		});
		const outputContent = publishTestArtifact(db, {
			artifact_kind: "flow.output_node.content",
			mime: "text/plain",
			text: "HTTP_FLOW_OUTPUT_CONTENT_BODY_SECRET",
		});
		const resultText = `${"http-result-preview-".repeat(
			10_000,
		)}HTTP_FLOW_RESULT_TEXT_TAIL_SECRET`;
		const result = publishNodeResult(db, {
			node_result_id: "node_result_http_page",
			node_run_id: "node_run_http_result_page",
			value: { kind: "text", text: resultText },
			artifact_links: [
				{
					artifact_id: nodeResultContent.artifact_id,
					role: "attachment",
					ordinal: 0,
				},
				{
					artifact_id: outputContent.artifact_id,
					role: "evidence",
					ordinal: 0,
				},
			],
			created_at: "2026-05-23T12:00:01.000Z",
		});
		createNodeRun(db, {
			node_run_id: "node_run_http_output_page",
			flow_run_id: "flow_run_http_result_page",
			graph_node_id: "output",
			status: "ready",
			created_at: "2026-05-23T12:00:02.000Z",
		});
		startNodeRun(
			db,
			"node_run_http_output_page",
			"2026-05-23T12:00:02.000Z",
		);
		publishOutputNode(db, {
			output_node_run_id: "node_run_http_output_page",
			producer_node_run_id: "node_run_http_result_page",
			source_node_result_id: result.node_result_id,
			created_at: "2026-05-23T12:00:03.000Z",
		});

		const listener = await listenAppServerNodeHttpServer(context);
		try {
			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_result_page`,
			);
			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/flow-runs/flow_run_http_missing`,
			);
			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/flow-runs/flow_run_http_result_page`,
			);

			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				kind: "flow_run",
				session_id: "session_app_server",
				flow_run_id: "flow_run_http_result_page",
				node_results: [
					{
						node_result_id: "node_result_http_page",
						node_run_id: "node_run_http_result_page",
						graph_node_id: "ai_complete",
						value_kind: "text",
						result_preview: { truncated: true },
					},
				],
				output_node_emissions: [
					{
						output_emission_id: "node_run_http_output_page",
						node_run_id: "node_run_http_output_page",
						graph_node_id: "output",
						source_node_result_id: "node_result_http_page",
						output_preview: { truncated: true },
					},
				],
			});
			expect(missing).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_app_server",
					flow_run_id: "flow_run_http_missing",
				},
			});
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_http_result_page",
				},
			});
			const serialized = JSON.stringify(page.body);
			expect(serialized).not.toContain("content_refs_json");
			expect(serialized).not.toContain("decision_value_json");
			expect(serialized).not.toContain("result_text");
			expect(serialized).not.toContain("output_text");
			expect(serialized).not.toContain("payload_json");
			expect(serialized).not.toContain("result_json");
			expect(serialized).not.toContain("diagnostics_json");
			expect(serialized).not.toContain("HTTP_FLOW_RESULT_TEXT_TAIL_SECRET");
			expect(serialized).not.toContain("HTTP_FLOW_RESULT_CONTENT_BODY_SECRET");
			expect(serialized).not.toContain("HTTP_FLOW_OUTPUT_CONTENT_BODY_SECRET");
			expect(serialized).not.toContain(db.session.project_root);
			expect(serialized).not.toContain(db.session.db_path);

			const missingSerialized = JSON.stringify(missing.body);
			expect(missingSerialized).not.toContain("content_refs_json");
			expect(missingSerialized).not.toContain("decision_value_json");
			expect(missingSerialized).not.toContain("result_text");
			expect(missingSerialized).not.toContain("output_text");
			expect(missingSerialized).not.toContain("payload_json");
			expect(missingSerialized).not.toContain("result_json");
			expect(missingSerialized).not.toContain("diagnostics_json");
			expect(missingSerialized).not.toContain(
				"HTTP_FLOW_RESULT_TEXT_TAIL_SECRET",
			);
			expect(missingSerialized).not.toContain(
				"HTTP_FLOW_RESULT_CONTENT_BODY_SECRET",
			);
			expect(missingSerialized).not.toContain(
				"HTTP_FLOW_OUTPUT_CONTENT_BODY_SECRET",
			);
			expect(missingSerialized).not.toContain(db.session.project_root);
			expect(missingSerialized).not.toContain(db.session.db_path);

			const wrongSessionSerialized = JSON.stringify(wrongSession.body);
			expect(wrongSessionSerialized).not.toContain("content_refs_json");
			expect(wrongSessionSerialized).not.toContain("decision_value_json");
			expect(wrongSessionSerialized).not.toContain("result_text");
			expect(wrongSessionSerialized).not.toContain("output_text");
			expect(wrongSessionSerialized).not.toContain("payload_json");
			expect(wrongSessionSerialized).not.toContain("result_json");
			expect(wrongSessionSerialized).not.toContain("diagnostics_json");
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_FLOW_RESULT_TEXT_TAIL_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_FLOW_RESULT_CONTENT_BODY_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain(
				"HTTP_FLOW_OUTPUT_CONTENT_BODY_SECRET",
			);
			expect(wrongSessionSerialized).not.toContain(db.session.project_root);
			expect(wrongSessionSerialized).not.toContain(db.session.db_path);
		} finally {
			await listener.close();
		}
	});
});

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
