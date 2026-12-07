import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { readFlowRunPage } from "../../../../../server";
import { recordGuardFacts } from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { buildOutputGuardDraftGraph } from "../../../../support/harnesses/flowHarness";

describe("server FlowRun page GuardCheck summaries", () => {
	it("reads the bound GuardCheck and omits deleted repair and raw result facts", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_snapshot_guard_page",
			flowRunId: "flow_run_guard_page",
			nodeRunId: "node_run_guard_page",
			graphNodeId: "candidate",
			draft: buildOutputGuardDraftGraph(),
			createdAt: "2026-05-21T02:40:00.000Z",
		});
		recordGuardFacts(db, {
			node_run_id: "node_run_guard_page",
			guard_check_id: "guard_check_page",
			guard_id: "output_guard",
			outcome: "failed",
			result: {
				ok: false,
				code: "GUARD_SECRET_FAILED",
				reason: "secret-guard-result",
			},
			created_at: "2026-05-21T02:40:01.000Z",
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		const page = await readFlowRunPage(context, "flow_run_guard_page");

		expect(page).toMatchObject({
			status: "ok",
			guard_checks: [
				{
					guard_check_id: "guard_check_page",
					guard_id: "output_guard",
					outcome: "failed",
					flow_run_id: "flow_run_guard_page",
					node_run_id: "node_run_guard_page",
					graph_version_id: "graph_snapshot_guard_page",
					graph_node_id: "candidate",
					attempt: 1,
					has_result: true,
					result_ok: false,
				},
			],
		});
		// The failed check's reason is shown on the attempt, but only through the
		// presentation projection; the raw result body and repair plan stay hidden.
		expect(page?.presentation?.visits[0]?.attempts[0]?.guard).toEqual({
			output_guard: "failed",
			reason: "secret-guard-result",
		});
		expect(page?.guard_checks[0]).not.toHaveProperty("result_json");
		const serialized = JSON.stringify(page);
		expect(serialized).not.toContain("GUARD_SECRET_FAILED");
		expect(serialized).not.toContain("result_json");
		expect(serialized).not.toContain("repair");
	});
});
