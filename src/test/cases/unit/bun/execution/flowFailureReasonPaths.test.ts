import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import {
	completeNodeWithoutResult,
	createNodeRun,
	readFlowRunTerminalFailureSync,
	type SessionDbHandle,
	startFlowRun,
	startNodeRun,
} from "../../../../../storage";
import { createCurrentTestFlowServices, persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// A Flow the scheduler itself ends as failed (a descendant ended as interrupted or
// cancelled, or the control closure did not complete) says why in flow_run.terminal, like the runtime-exception path does. Clock: 2030-01-01.

const graphVersionId = "gv_failure_paths";

/** start → fork → two branches → a join named `merge` (not the word "join") → end. */
function parallelGraph() {
	const ts = { code: 'return "ok";' };
	return createGraphFixtureBuilder().start("start").typeScriptNode("fork", ts).typeScriptNode("branch_a", ts).typeScriptNode("branch_b", ts)
		.typeScriptNode("merge", ts).end("end")
		.edge("s_f", "start", "fork").edge("f_a", "fork", "branch_a").edge("f_b", "fork", "branch_b")
		.edge("a_m", "branch_a", "merge", { input_name: "a" }).edge("b_m", "branch_b", "merge", { input_name: "b" }).edge("m_e", "merge", "end").build();
}

async function setup(suffix: string, graph?: ReturnType<typeof parallelGraph>) {
	const db = await openTempSessionDb();
	await persistCompiledGraph(db, graphVersionId, graph ?? createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: 'return "worked";' }).end("end")
		.edge("s_w", "start", "work").edge("w_e", "work", "end").build());
	const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
	const services = createCurrentTestFlowServices({ db, ids: createDeterministicIdSource(`failure-paths-${suffix}`), now: () => clock.tick() });
	const started = await services.flowRunService.startGraphVersionRun({ graphVersionId, clientCommandId: `client_${suffix}`, requestedBy: { actorId: "actor_captain" } });
	startFlowRun(db, started.flowRunId, clock.tick());
	const node = (id: string, graphNodeId: string, finish: "succeed" | "keep_running") => {
		createNodeRun(db, { node_run_id: id, flow_run_id: started.flowRunId, graph_node_id: graphNodeId, status: "ready", created_at: clock.tick() });
		startNodeRun(db, id, clock.tick());
		if (finish === "succeed") completeNodeWithoutResult(db, id, clock.tick());
	};
	return { db, services, clock, flowRunId: started.flowRunId, node };
}

const failedPayload = (db: SessionDbHandle, flowRunId: string) => {
	const row = db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='flow_run.terminal' AND subject_id=?").get(flowRunId) as { payload_json: string };
	return JSON.parse(row.payload_json) as { status: string; failure?: { kind: string; where: string; message: string } };
};

describe("a Flow the scheduler ends as failed records why", () => {
	it("a descendant that ended interrupted: kind descendant_interrupted, where names the node", async () => {
		const { db, services, flowRunId: flowRunId, node, clock } = await setup("descendant");
		node("node_failure_paths_start", "start", "succeed");
		node("node_failure_paths_work", "work", "keep_running");
		// The node ended as interrupted by something outside the scheduler (its failure event is the cause the Flow's end points at).
		const at = clock.tick();
		db.sqlite.prepare("UPDATE node_runs SET status='interrupted', terminal_at=? WHERE node_run_id='node_failure_paths_work'").run(at);
		db.sqlite.prepare("INSERT INTO events (event_type, occurred_at, subject_kind, subject_id, payload_json) VALUES ('node_run.terminal', ?, 'node_run', 'node_failure_paths_work', '{\"status\":\"interrupted\"}')").run(at);
		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		const payload = failedPayload(db, flowRunId);
		expect(payload.status).toBe("failed");
		expect(payload.failure).toMatchObject({ kind: "descendant_interrupted", where: "work" });
		expect(payload.failure?.message).toContain("work");
		expect(readFlowRunTerminalFailureSync(db, flowRunId)).toEqual(payload.failure);
	});

	it("a control closure that did not complete: kind closure_incomplete", async () => {
		const { db, services, flowRunId: flowRunId, node } = await setup("closure");
		// Start is marked succeeded without its terminal event: nothing is left to run and nothing is running, but the closure is not complete.
		node("node_failure_paths_start", "start", "keep_running");
		db.sqlite.prepare("UPDATE node_runs SET status='succeeded', terminal_at=? WHERE node_run_id='node_failure_paths_start'").run("2030-01-01T00:00:01.000Z");
		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		const payload = failedPayload(db, flowRunId);
		expect(payload.status).toBe("failed");
		expect(payload.failure).toMatchObject({ kind: "closure_incomplete" });
		expect(payload.failure?.where.length).toBeGreaterThan(0);
	});

	// A join that did not run says which join, by its graph node id, not the word "join".
	it("a parallel join that did not run in its fork's round: where is the join's graph node id", async () => {
		const { db, services, flowRunId: flowRunId, node } = await setup("join", parallelGraph());
		node("node_failure_paths_start", "start", "succeed");
		node("node_failure_paths_fork", "fork", "succeed");
		await services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
		const payload = failedPayload(db, flowRunId);
		expect(payload.status).toBe("failed");
		expect(payload.failure).toMatchObject({ kind: "closure_incomplete" });
		expect(payload.failure?.where).toBe("merge");
		expect(payload.failure?.message).toContain("merge");
	});
});
