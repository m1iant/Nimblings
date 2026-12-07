import { describe, expect, it } from "vitest";

import { resumeReopenedTurn } from "../../../../support/fixtures/server/reopenAssertions.support";
import { postFlowRunResumeRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import type { RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";

// The user's rule (11-14): after the host is reopened nothing goes on by itself; a Flow stays paused until the user clicks Continue.
// This covers the Flows with no half-done node: the host is killed after one ShellNode succeeded and before the next one started.
// The next host must leave the Flow paused with no new node work and no model call, and Continue must then finish it.

const QUIET_MS = 1_500;

function flowFacts(restart: RestartHostRun, flowRunId: string) {
	const db = restart.requireHost().db!;
	return {
		status: (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status,
		nodes: db.sqlite.prepare("SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY rowid").all(flowRunId) as Array<{ graph_node_id: string; status: string }>,
	};
}

async function continueFlow(restart: RestartHostRun, flowRunId: string) {
	const host = restart.requireHost();
	const result = await postFlowRunResumeRoute(host.context!, { sessionId: host.sessionId!, flowRunId: flowRunId },
		{ client_command_id: `continue_${flowRunId}`, payload: { requested_by: { actor_id: "actor_captain" } } });
	expect(result.body, JSON.stringify(result.body)).toMatchObject({ status: "completed" });
}

async function killBetweenSteps(restart: RestartHostRun) {
	restart.startChild();
	const cut = await restart.waitForEvent("dying_between_steps", 60_000);
	expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
	expect(cut.flow_status).not.toBe("paused");
	return cut;
}

describe("restart: a Flow with no half-done node stays paused until Continue", { timeout: testTime(120_000) }, () => {
	it("background run: paused after the restart, no new node work, Continue finishes it", async () => {
		await withRestartHost("flow_between_steps_background", async (restart) => {
			const cut = await killBetweenSteps(restart);
			const flowRunId = String(cut.flow_run_id);
			await restart.startNextHost(() => ({ text: "noted the Flow end" }));
			// Leave the next host time to do whatever it does on its own.
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
			const before = flowFacts(restart, flowRunId);
			expect(before.status, JSON.stringify(before)).toBe("paused");
			expect(before.nodes.filter((node) => node.graph_node_id === "second" && node.status !== "ready"), JSON.stringify(before)).toEqual([]);
			expect(restart.model!.requests).toHaveLength(0);

			await continueFlow(restart, flowRunId);
			await waitUntil(() => flowFacts(restart, flowRunId).status === "succeeded", "the Flow to finish after Continue", { timeoutMs: 30_000 });
			expect(flowFacts(restart, flowRunId).nodes.filter((node) => node.graph_node_id === "second").map((node) => node.status)).toEqual(["succeeded"]);
			await waitUntil(async () => (await restart.turns()).every((turn) => !["queued", "running"].includes(turn.status)), "Captain idle", { timeoutMs: 30_000 });
			restart.assertSound();
		});
	});

	it("Captain foreground wait: Continue ends the original Flow but only explicit Captain Resume opens a new reply", async () => {
		await withRestartHost("flow_between_steps_foreground", async (restart) => {
			const cut = await killBetweenSteps(restart);
			const flowRunId = String(cut.flow_run_id);
			await restart.startNextHost(() => ({ text: "noted the Flow end" }));
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
			const before = flowFacts(restart, flowRunId);
			expect(before.status, JSON.stringify(before)).toBe("paused");
			expect(before.nodes.filter((node) => node.graph_node_id === "second" && node.status !== "ready"), JSON.stringify(before)).toEqual([]);
			// The old Captain Turn is interrupted, independently of the Flow's paused/Continue state.
			const source = restart.requireHost().db!.sqlite.prepare("SELECT turn_id FROM turns WHERE conversation_id='conversation_captain' AND status='interrupted'").get() as { turn_id: string };
			expect((await restart.conversation()).retryable_interrupted_turn_id).toBe(source.turn_id);
			expect(restart.model!.requests).toHaveLength(0);

			await continueFlow(restart, flowRunId);
			await waitUntil(() => flowFacts(restart, flowRunId).status === "succeeded", "the Flow to finish after Continue", { timeoutMs: 30_000 });
			await waitUntil(async () => (await restart.turns()).every((turn) => !["queued", "running", "waiting_tool"].includes(turn.status)), "Captain idle", { timeoutMs: 30_000 });
			expect(restart.model!.requests).toHaveLength(0);
			expect(restart.requireHost().db!.sqlite.prepare("SELECT * FROM captain_flow_terminal_deliveries").all()).toEqual([]);
			expect(await resumeReopenedTurn(restart, "captain", { ...cut, turn_id: source.turn_id,
				conversation_id: "conversation_captain", actor_id: "actor_captain" }, "resume_completed_original_flow")).toMatchObject({ status: "completed" });
			expect(restart.model!.requests).toHaveLength(1);
			expect(restart.requireHost().db!.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY created_at,flow_run_id").all()).toEqual([{ flow_run_id: flowRunId }]);
			restart.assertSound();
		});
	});
});
