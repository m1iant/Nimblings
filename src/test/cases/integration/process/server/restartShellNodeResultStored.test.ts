import { describe, expect, it } from "vitest";

import { postFlowRunResumeRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import type { RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";

// The stop and queue squad inferred that a Flow could be left in waiting_tool after a restart with nobody running its loop: startup
// recovery wakes only queued, running, waiting_agent and waiting_input Flows, and the background scheduler polls only queued, running
// and waiting_agent ones. Their case (a shell call the user moved to the background, inside a Flow) cannot happen: a call inside a
// graph node cannot be moved (tool-detachment-fact-owner.ts isMovableKind). A Flow is in waiting_tool only while a tool of it is
// unsettled; these cases kill the host on either side of that and check that the next host never leaves the Flow waiting.

async function continueNextHostFinishesTheFlow(restart: RestartHostRun, flowRunId: string) {
	const host = await restart.startNextHost(() => ({ text: "noted the Flow end" }));
	const db = host.db!;
	const flowRunStatus = () => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status;
	expect(flowRunStatus()).toBe("paused");
	expect(restart.model!.requests).toHaveLength(0);
	const continued = await postFlowRunResumeRoute(host.context!, { sessionId: host.sessionId!, flowRunId: flowRunId },
		{ client_command_id: "continue_stored_result", payload: { requested_by: { actor_id: "actor_captain" } } });
	expect(continued.body).toMatchObject({ status: "completed" });
	await waitUntil(() => ["succeeded", "failed", "cancelled", "interrupted"].includes(flowRunStatus()), "the Flow to end", { timeoutMs: 30_000 })
		.catch((error: unknown) => { throw new Error(`${String(error)}; Flow ${flowRunStatus()}, nodes ${JSON.stringify(db.sqlite.prepare("SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=?").all(flowRunId))}`); });
	expect(flowRunStatus()).toBe("succeeded");
	await waitUntil(async () => (await restart.turns()).every((turn) => !["queued", "running"].includes(turn.status)), "Captain idle", { timeoutMs: 30_000 });
	restart.assertSound();
}

describe("restart: a Flow whose tool result was stored just before a hard kill", { timeout: testTime(120_000) }, () => {
	it("a ShellNode's command result stored, the node not yet moved on: the next host parks it and Continue uses the stored result once", async () => {
		await withRestartHost("shellnode_result_stored_node_running", async (restart) => {
			restart.startChild();
			const cut = await restart.waitForEvent("dying_with_shellnode_result_stored", 60_000);
			expect(Number(cut.delegated_before)).toBeGreaterThan(0);
			// The Flow was running at the cut; startup still parks it until the user chooses Continue.
			expect(cut.flow_status).toBe("running");
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			await continueNextHostFinishesTheFlow(restart, String(cut.flow_run_id));
		});
	});

	it("an AINode's foreground command in flight with the Flow waiting on it: the next host pauses the Flow for an explicit new attempt", async () => {
		await withRestartHost("flow-retry-ai-tool-kill", async (restart) => {
			restart.startChild();
			const cut = await restart.waitForEvent("flow_cut_ready");
			expect(cut.flow_status).toBe("waiting_tool");
			restart.signalChild("SIGKILL");
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			const host = await restart.startNextHost(() => ({ text: "noted the Flow end" }));
			const db = host.db!;
			const flowRunId = String(cut.flow_run_id);
			// The old Captain graph.run dispatch gate is avoided here: the shared fixture starts the saved
			// snapshot through the real Run service, then waits for the actual foreground shell PID.
			expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "paused" });
			const old = (cut.nodes as Array<{ node_run_id: string; graph_node_id: string }>).find(n => n.graph_node_id === "work")!;
			const paused = db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='flow_run.paused' ORDER BY event_seq DESC LIMIT 1").get(flowRunId) as { payload_json: string };
			expect(JSON.parse(paused.payload_json)).toMatchObject({ reason: "host_reopen", retry_node_run_ids: [old.node_run_id] });
			expect(restart.model!.requests).toEqual([]);
		});
	});
});
