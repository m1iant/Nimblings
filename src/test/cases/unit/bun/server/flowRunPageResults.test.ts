import { describe, expect, it } from "vitest";

import { buildOutputDraftGraph } from "../../../../support";
import type { AppServerContext } from "../../../../../server";
import { readFlowRunPage } from "../../../../../server";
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

describe("server FlowRun page result and output summaries", () => {
	it("rematerializes the unique Result and Output source locator without copied bodies", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_snapshot_result_page",
			flowRunId: "flow_run_result_page",
			nodeRunId: "node_run_result_page",
			graphNodeId: "ai_complete",
			draft: buildOutputDraftGraph(),
			createdAt: "2026-05-21T03:00:00.000Z",
		});
		const resultText = `${"result-preview-".repeat(
			10_000,
		)}secret-node-result-body`;
		const result = publishNodeResult(db, {
			node_result_id: "node_result_page",
			node_run_id: "node_run_result_page",
			value: { kind: "text", text: resultText },
			created_at: "2026-05-21T03:00:01.000Z",
		});
		createNodeRun(db, {
			node_run_id: "node_run_output_page",
			flow_run_id: "flow_run_result_page",
			graph_node_id: "output",
			status: "ready",
			created_at: "2026-05-21T03:00:02.000Z",
		});
		startNodeRun(
			db,
			"node_run_output_page",
			"2026-05-21T03:00:02.000Z",
		);
		publishOutputNode(db, {
			output_node_run_id: "node_run_output_page",
			producer_node_run_id: "node_run_result_page",
			source_node_result_id: result.node_result_id,
			created_at: "2026-05-21T03:00:03.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		const page = await readFlowRunPage(context, "flow_run_result_page");

		expect(page).toMatchObject({
			status: "ok",
			node_results: [
				{
					node_result_id: "node_result_page",
					node_run_id: "node_run_result_page",
					graph_node_id: "ai_complete",
					attempt: 1,
					value_kind: "text",
					result_preview: { truncated: true },
				},
			],
			output_node_emissions: [
				{
					output_emission_id: "node_run_output_page",
					node_run_id: "node_run_output_page",
					graph_node_id: "output",
					source_node_result_id: "node_result_page",
					output_preview: { truncated: true },
				},
			],
		});
		const serialized = JSON.stringify(page);
		expect(serialized).not.toContain("result_text");
		expect(serialized).not.toContain("output_text");
		expect(serialized).not.toContain("secret-node-result-body");
		expect(serialized).not.toContain("content_refs");
		expect(serialized).not.toContain("source_kind");
	});
});
