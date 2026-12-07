import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getGraphVersionPageRoute,
	readGraphVersionPage,
} from "../../../../../server";
import { listFlowRuns } from "../../../../../storage";
import {
	buildPromptAINodeDraftGraph,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: storage-backed read model pages", () => {
	it("reads the exact immutable Snapshot page identically after physical reopen", async () => {
		let db = await openTempSessionDb();
		const graphVersionId = "graph_snapshot_page_no_runtime_work";
		await persistGraphVersion(
			db,
			graphVersionId,
			buildPromptAINodeDraftGraph("Inspect this confirmed graph."),
		);
		const context = pageContext(db);

		const before = await readGraphVersionPage(context, graphVersionId);
		expect(before).toMatchObject({
			status: "ok",
			session_id: "session_app_server",
			graph_version_id: graphVersionId,
			graph_id: testGraphIdForVersion(graphVersionId),
			revision_ordinal: 1,
			name: `Fixture ${graphVersionId}`,
			execution_profile: {
				rerun: "safe",
				recovery: "resume",
				reason: "Normalized test fixture",
			},
			graph_payload: { contract: { teammate_refs: [] } },
			actions: [
				{
					action_id: "graph_version.run",
					target_ref: {
						kind: "graph_version",
						session_id: "session_app_server",
						graph_version_id: graphVersionId,
					},
					disabled: false,
				},
			],
		});
		if (before?.status !== "ok") throw new Error("Expected Snapshot page.");
		expect(before).not.toHaveProperty("graph_hash");
		expect(before).not.toHaveProperty("teammate_refs");
		expect(before).not.toHaveProperty("teammate_ref_status");
		expect(before.graph).toMatchObject({
			view: "graph_version",
			graph_version_id: graphVersionId,
			nodes: expect.arrayContaining([
				expect.objectContaining({
					graph_node_id: "ai_complete",
					page_ref: {
						element_id: `graph-version:${graphVersionId}`,
						page_kind: "graph_version",
						target_ref: {
							kind: "graph_node",
							session_id: "session_app_server",
							graph_version_id: graphVersionId,
							graph_node_id: "ai_complete",
						},
					},
				}),
			]),
		});
		await expect(listFlowRuns(db)).resolves.toEqual([]);

		db = await reopenTempSessionDb(db);
		const after = await readGraphVersionPage(pageContext(db), graphVersionId);
		expect(after).toEqual(before);
		await expect(listFlowRuns(db)).resolves.toEqual([]);
	});

	it("fails closed for a missing exact Snapshot or wrong Session route", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_snapshot_route_boundary";
		await persistGraphVersion(
			db,
			graphVersionId,
			buildPromptAINodeDraftGraph("Route boundary."),
		);
		const context = pageContext(db);

		await expect(
			getGraphVersionPageRoute(context, {
				sessionId: "session_other",
				graphVersionId,
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_other",
				graph_version_id: graphVersionId,
			},
		});
		await expect(
			getGraphVersionPageRoute(context, {
				sessionId: "session_app_server",
				graphVersionId: "graph_snapshot_missing",
			}),
		).resolves.toEqual({
			http_status: 404,
			body: {
				status: "not_found",
				session_id: "session_app_server",
				graph_version_id: "graph_snapshot_missing",
			},
		});
		await expect(listFlowRuns(db)).resolves.toEqual([]);
	});
});

function pageContext(db: AppServerContext["db"]): AppServerContext {
	return {
		sessionId: "session_app_server",
		db,
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("Snapshot page reads must not start a FlowRun");
			},
		},
	};
}
