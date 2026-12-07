import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { type AppServerContext } from "../../../../../server";
import { createAINodeTurn, failRuntimeException, readCommandByClientIdSync, readFlowRun } from "../../../../../storage";
import { buildPromptAINodeDraftGraph, createRunningGraphNodeFixture } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("HTTP terminal Flow Restart", () => {
	// The old same-Run Resume/Cancel scenario has no reachable setup anymore.
	it("restarts a failed Flow through the real router once while retaining its source history", async () => {
		const db = await openTempSessionDb();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_restart", flowRunId: "flow_source", nodeRunId: "node_source",
			graphNodeId: "ai_complete", draft: buildPromptAINodeDraftGraph("Produce the result."),
		});
		const turn = createAINodeTurn(db, { node_run_id: "node_source", prompt: "Produce the result." });
		failRuntimeException(db, { flow_run_id: "flow_source", node_run_id: "node_source", turn_id: turn.turn_id,
			error: { code: "model_failure", debug_body: "PRIVATE_FAILURE_BODY" } });
		const source = await readFlowRun(db, "flow_source");
		const services = createCurrentTestFlowServices({ db });
		const wakes: string[] = [];
		const context: AppServerContext = {
			sessionId: db.session.session_id, db, flowRunService: services.flowRunService,
			executionControlService: services.executionControlService, flowRuntimeService: services.flowRuntimeService, wakeFlowRuntime: (id) => { wakes.push(id); },
		};
		const body = JSON.stringify({ client_command_id: "restart_once", payload: { requested_by: { actor_id: "actor_captain" } } });
		const request = { method: "POST", path: `/sessions/${context.sessionId}/flow-runs/flow_source/restart`, body };
		const wrongSession = await handleAppServerHttpMutationRequest(context, { ...request, path: "/sessions/other/flow-runs/flow_source/restart" });
		expect(wrongSession.statusCode).toBe(404);
		expect(readCommandByClientIdSync(db, "restart_once")).toBeNull();
		const response = await handleAppServerHttpMutationRequest(context, request);
		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({ status: "completed", result_ref: { kind: "flow_run" } });
		const command = readCommandByClientIdSync(db, "restart_once");
		if (!command?.applied_flow_run_id) throw new Error("Missing restarted Flow identity");
		expect(command.applied_flow_run_id).not.toBe("flow_source");
		expect(await readFlowRun(db, command.applied_flow_run_id)).toMatchObject({ status: "queued", graph_version_id: source?.graph_version_id });
		expect(await readFlowRun(db, "flow_source")).toEqual(source);
		expect(wakes).toEqual([command.applied_flow_run_id]);
		const retried = await handleAppServerHttpMutationRequest(context, request);
		expect(retried.statusCode).toBe(200);
		expect(readCommandByClientIdSync(db, "restart_once")).toEqual(command);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 2 });
		for (const result of [response, retried]) expect(result.body).not.toContain("PRIVATE_FAILURE_BODY");
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		await services.agentRuntime.stop();
	});
});
