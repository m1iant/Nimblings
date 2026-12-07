import { describe, expect, it } from "vitest";

import { buildLinearDraftGraph } from "../../../../support";
import type { AppServerContext } from "../../../../../server";
import { readFlowRunPage } from "../../../../../server";
import { recordGuardPolicyDecision } from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { withAbilityRequest } from "../../../../support/harnesses/flowHarness";

describe("server FlowRun page policy summaries", () => {
	it("summarizes the Snapshot-bound policy decision without its raw detail", async () => {
		const db = await openTempSessionDb();
		const draft = withAbilityRequest(
			buildLinearDraftGraph(),
			"ai_complete",
			{ id: "policy:flow-page" },
		);
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_snapshot_policy_page",
			flowRunId: "flow_run_policy_page",
			nodeRunId: "node_run_policy_page",
			graphNodeId: "ai_complete",
			draft,
			createdAt: "2026-05-21T01:50:00.000Z",
		});
		recordGuardPolicyDecision(db, {
			node_run_id: "node_run_policy_page",
			policy_decision_id: "policy_decision_page",
			policy_id: "policy:flow-page",
			outcome: "denied",
			reason_code: "runtime_unavailable",
			detail: {
				message: "secret-filtered-detail",
				evidence: "secret-policy-evidence",
			},
			created_at: "2026-05-21T01:50:01.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		const page = await readFlowRunPage(context, "flow_run_policy_page");

		expect(page).toMatchObject({
			status: "ok",
			guard_policy_decisions: [
				{
					policy_decision_id: "policy_decision_page",
					policy_id: "policy:flow-page",
					outcome: "denied",
					reason_code: "runtime_unavailable",
					flow_run_id: "flow_run_policy_page",
					node_run_id: "node_run_policy_page",
					graph_version_id: "graph_snapshot_policy_page",
					graph_node_id: "ai_complete",
					attempt: 1,
					has_detail: true,
				},
			],
		});
		const serialized = JSON.stringify(page);
		expect(serialized).not.toContain("secret-filtered-detail");
		expect(serialized).not.toContain("secret-policy-evidence");
		expect(serialized).not.toContain("detail_json");
	});
});
