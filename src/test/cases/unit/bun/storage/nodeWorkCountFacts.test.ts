import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import { createRunningGraphNodeFixture } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	createAINodeTurn, completeAINodeTurn, createNodeRun,
	startNodeRun, startModelCall, completeModelCall, submitCommand,
	failRuntimeException,
} from "../../../../../storage";
import { readNodeWorkCountSync } from "../../../../../storage/flowRuns/nodeWorkCountPolicy";

describe("Node terminal work-count facts", () => {
	it.each([
		{ kind: "actual", count: 1 },
		{ kind: "transport", count: 0 },
		{ kind: "unproven", count: 1 },
		{ kind: "protection", count: 0 },
		{ kind: "cancelled", count: 0 },
	])("counts $kind from real terminal facts and keeps a new Run independent", async ({ kind, count }) => {
		const db = await openTempSessionDb();
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("fork", { code: `return JSON.stringify({ left: "left", right: "right" });` })
			.aiNode("left", { context_mode: "fresh", initial_prompt: "left" })
			.aiNode("right", { context_mode: "fresh", initial_prompt: "right" })
			.typeScriptNode("join", { code: `return "joined";` }).end("end")
			.edge("fork_in", "start", "fork").edge("left_in", "fork", "left").edge("right_in", "fork", "right")
			.edge("left_out", "left", "join", { input_name: "left" })
			.edge("right_out", "right", "join", { input_name: "right" })
			.edge("join_end", "join", "end").build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "facts", flowRunId: "flow", nodeRunId: "left1", graphNodeId: "left", draft: graph,
		});
		const left = createAINodeTurn(db, { node_run_id: "left1", prompt: "left" });
		createNodeRun(db, { node_run_id: "right1", flow_run_id: "flow", graph_node_id: "right", status: "ready" });
		startNodeRun(db, "right1");
		const right = createAINodeTurn(db, { node_run_id: "right1", prompt: "right" });
		completeAINodeTurn(db, { node_run_id: "right1", turn_id: right.turn_id, result: { text: "success" } });
		if (kind === "transport") {
			const call = startModelCall(db, { model_call_id: "timeout", turn_id: left.turn_id, provider_id: "fixture", model_id: "fixture" });
			completeModelCall(db, { model_call_id: call.model_call_id, operation_status: "crashed", outcome: "failure",
				error: { code: "provider_timeout", retryable: true, message: "Timeout" } });
		}
		if (kind === "cancelled") {
			expect(submitCommand(db, { command_type: "flow.stop", flow_run_id: "flow", client_command_id: "stop" }).kind).toBe("accepted");
		} else {
			expect(failRuntimeException(db, {
				flow_run_id: "flow", node_run_id: "left1", turn_id: left.turn_id,
				error: { diagnostics: [{ code: kind === "protection" ? "TOOL_CONSECUTIVE_FAILURE_LIMIT" : kind === "actual" ? "ACTUAL_FAILURE" : "MODEL_CALL_FAILED", message: "Recorded cause" }] },
			})).toEqual({ kind: "failed" });
		}
		expect(readNodeWorkCountSync(db, "flow", "left").consecutive_failures).toBe(count);
		expect(readNodeWorkCountSync(db, "flow", "right").consecutive_failures).toBe(0);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow'").get())
			.toEqual({ status: kind === "cancelled" ? "cancelled" : "failed" });
		expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE node_run_id='right1'").get()).toEqual({ status: "succeeded" });
		if (kind !== "cancelled") {
			const restarted = submitCommand(db, { command_type: "flow.restart", flow_run_id: "flow", client_command_id: "restart" });
			if (restarted.kind !== "accepted" || !restarted.command.applied_flow_run_id) throw new Error("Restart rejected");
			expect(restarted.command.applied_flow_run_id).not.toBe("flow");
			expect(readNodeWorkCountSync(db, restarted.command.applied_flow_run_id, "left")).toMatchObject({ execution_count: 0, consecutive_failures: 0 });
			expect(readNodeWorkCountSync(db, "flow", "left").consecutive_failures).toBe(count);
		}
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});
});
