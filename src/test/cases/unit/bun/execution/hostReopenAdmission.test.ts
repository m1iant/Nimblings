import { describe, expect, it } from "vitest";

import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { ExecutionIntentionalYieldError } from "../../../../../execution/types";
import type { ModelRequest } from "../../../../../model";
import {
	beginSessionRuntimeClose,
	completeSessionRuntimeClose,
	prepareSessionRuntimeStartup,
	recoverSessionStartup,
} from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { createCurrentTestFlowServices, persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Flow host-reopen attempt admission", () => {
	it.each([
		{ ability: true, denyOnReopen: false },
		{ ability: false, denyOnReopen: false },
		{ ability: true, denyOnReopen: true },
	])("re-admits a real reopened attempt with current policy and input Guard (%j)", async ({ ability, denyOnReopen }) => {
		let db = await openTempSessionDb();
		const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
		const now = () => clock.tick();
		prepareSessionRuntimeStartup(db, now());
		const graph = createGraphFixtureBuilder().start("start")
			.typeScriptNode("seed", { code: 'return "ship";' })
			.aiNode("work", {
				context_mode: "fresh", initial_prompt: "Keep the original task after Continue.",
				input_guard: { expression: { kind: "check", checker: { kind: "enum", input: { kind: "control_handoff" }, values: ["ship"] } } },
			}).end("end").edge("start_seed", "start", "seed").edge("seed_work", "seed", "work").edge("work_end", "work", "end").build();
		if (ability) graph.nodes.find(node => node.graph_node_id === "work")!.ability_request = {
			id: "reopened_work_policy", tools: { toolIds: { allow: ["tool:ai_node.complete"] } },
		};
		await persistCompiledGraph(db, "host_reopen_admission", graph);
		const original = createCurrentTestFlowServices({
			db, now, ids: createDeterministicIdSource("before-reopen"),
			afterFlowExecutionStart(boundary) {
				if (boundary.kind === "model_call") throw new ExecutionIntentionalYieldError("test_host_close_at_real_model_boundary");
			},
			modelCompletion: () => { throw new Error("The first host must yield before provider dispatch."); },
		});
		const started = await original.flowRunService.startGraphVersionRun({ graphVersionId: "host_reopen_admission", clientCommandId: "run_before_reopen", requestedBy: { actorId: "actor_captain" } });
		if (started.status !== "accepted") throw new Error(JSON.stringify(started));
		const flowRunId = started.flowRunId;
		await expect(original.flowRuntimeService.kick({ flowRunId: flowRunId })).rejects.toBeInstanceOf(ExecutionIntentionalYieldError);
		const old = db.sqlite.prepare("SELECT node_run_id,status FROM node_runs WHERE flow_run_id=? AND graph_node_id='work'").get(flowRunId) as { node_run_id: string; status: string };
		expect(old.status).toBe("running");
		const snapshot = db.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(flowRunId);
		const oldPolicy = db.sqlite.prepare("SELECT * FROM guard_policy_decisions WHERE node_run_id=?").all(old.node_run_id);
		expect(oldPolicy).toHaveLength(ability ? 1 : 0);
		const oldGuards = db.sqlite.prepare("SELECT * FROM guard_checks WHERE node_run_id=?").all(old.node_run_id);
		expect(oldGuards).toHaveLength(1);
		await original.agentRuntime.stop();
		beginSessionRuntimeClose(db, now());
		completeSessionRuntimeClose(db, now());
		db = await reopenTempSessionDb(db);
		prepareSessionRuntimeStartup(db, now());
		recoverSessionStartup({ db, now });
		expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "paused" });
		expect(db.sqlite.prepare("SELECT status FROM node_runs WHERE node_run_id=?").get(old.node_run_id)).toEqual({ status: "interrupted" });
		const requests: ModelRequest[] = [];
		const next = createCurrentTestFlowServices({
			db, now, ids: createDeterministicIdSource("after-reopen"),
			policyResolver: input => resolveNodeAbilityPolicy(denyOnReopen && input.graphNodeId === "work"
				? { ...input, projectPolicy: { id: "current_host_denial", tools: { toolIds: { deny: ["tool:ai_node.complete"] } } } }
				: input),
			modelCompletion: ({ request }) => { requests.push(request); return "Reopened work finished."; },
		});
		try {
			expect(requests).toEqual([]);
			expect(await next.executionControlService.resumeFlowRun({ flowRunId: flowRunId, clientCommandId: "continue_reopened_flow", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			await next.drainSchedulerUntilIdle({ flowRunId: flowRunId });
			const attempts = db.sqlite.prepare("SELECT node_run_id,attempt,status FROM node_runs WHERE flow_run_id=? AND graph_node_id='work' ORDER BY attempt").all(flowRunId) as Array<{ node_run_id: string; attempt: number; status: string }>;
			expect(attempts).toEqual([{ node_run_id: old.node_run_id, attempt: 1, status: "interrupted" }, { node_run_id: expect.any(String), attempt: 2, status: denyOnReopen ? "failed" : "succeeded" }]);
			const retry = attempts[1]!.node_run_id;
			expect(db.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual(snapshot);
			expect(db.sqlite.prepare("SELECT json_extract(payload_json,'$.previous_node_run_id') AS previous FROM events WHERE event_type='node_run.attempt_linked' AND subject_id=? AND json_extract(payload_json,'$.kind')='host_reopen'").all(retry)).toEqual([{ previous: old.node_run_id }]);
			expect(db.sqlite.prepare("SELECT outcome FROM guard_policy_decisions WHERE node_run_id=?").all(retry)).toEqual(ability ? [{ outcome: denyOnReopen ? "denied" : "allowed" }] : []);
			expect(db.sqlite.prepare("SELECT guard_id,outcome FROM guard_checks WHERE node_run_id=?").all(retry)).toEqual([{ guard_id: "input_guard", outcome: "passed" }]);
			expect(db.sqlite.prepare("SELECT * FROM guard_policy_decisions WHERE node_run_id=?").all(old.node_run_id)).toEqual(oldPolicy);
			expect(db.sqlite.prepare("SELECT * FROM guard_checks WHERE node_run_id=?").all(old.node_run_id)).toEqual(oldGuards);
			expect(requests).toHaveLength(denyOnReopen ? 0 : 1);
			if (!denyOnReopen) expect(requests[0]!.provenance.node_run_id).toBe(retry);
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: denyOnReopen ? "failed" : "succeeded" });
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		} finally { await next.agentRuntime.stop(); }
	});
});
