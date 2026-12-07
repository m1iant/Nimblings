import { describe, expect, it } from "vitest";
import { type AppServerContext, handleAppServerHttpReadRequest } from "../../../../../server";
import { createAINodeTurn, failRuntimeException } from "../../../../../storage";
import { buildPromptAINodeDraftGraph, createRunningGraphNodeFixture } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("HTTP FlowRun terminal failure actions", () => {
	// Same-Run recovery summaries were retired with their only failure writer.
	it("serves terminal failure without legacy recovery actions and redacts private errors", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_failed_page", flowRunId: "flow_failed_page", nodeRunId: "node_failed_page",
			graphNodeId: "ai_complete", draft: buildPromptAINodeDraftGraph("Produce the result."),
		});
		const turn = createAINodeTurn(db, { node_run_id: "node_failed_page", prompt: "Produce the result." });
		failRuntimeException(db, {
			flow_run_id: "flow_failed_page", node_run_id: "node_failed_page", turn_id: turn.turn_id,
			error: { code: "model_failure", internal_note: "PRIVATE_FAILURE_BODY", project_root: db.session.project_root },
		});
		const services = createCurrentTestFlowServices({ db });
		const context: AppServerContext = { sessionId: db.session.session_id, db, flowRunService: services.flowRunService };
		const response = await handleAppServerHttpReadRequest(context, {
			method: "GET", path: `/sessions/${context.sessionId}/flow-runs/flow_failed_page`,
		});
		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({
			status: "ok", flow_status: "failed",
			actions: [{ action_id: "flow_run.restart" }],
		});
		expect(response.body).not.toContain("PRIVATE_FAILURE_BODY");
		expect(response.body).not.toContain(db.session.project_root);
		expect(response.body).not.toContain("recovery.resume");
		for (const path of [
			`/sessions/${context.sessionId}/flow-runs/missing`,
			"/sessions/other/flow-runs/flow_failed_page",
		]) {
			expect((await handleAppServerHttpReadRequest(context, { method: "GET", path })).statusCode).toBe(404);
		}
		await services.agentRuntime.stop();
	});
});
