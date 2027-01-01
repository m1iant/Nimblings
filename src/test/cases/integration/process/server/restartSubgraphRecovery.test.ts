import { describe, expect, it } from "vitest";
import { postFlowRunResumeRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import type { RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";

const QUIET_MS = 1_200;

function flowFacts(restart: RestartHostRun, flowRunId: string) {
	const db = restart.requireHost().db!;
	return {
		status: (
			db.sqlite
				.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
				.get(flowRunId) as { status: string }
		).status,
		nodes: db.sqlite
			.prepare("SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY rowid")
			.all(flowRunId) as Array<{ graph_node_id: string; status: string }>,
		variables: db.sqlite
			.prepare("SELECT variable_name, value_json FROM flow_variables WHERE flow_run_id=? AND is_set=1")
			.all(flowRunId) as Array<{ variable_name: string; value_json: string }>,
	};
}

async function continueFlow(restart: RestartHostRun, flowRunId: string) {
	const host = restart.requireHost();
	const result = await postFlowRunResumeRoute(
		host.context!,
		{ sessionId: host.sessionId!, flowRunId },
		{
			client_command_id: `continue_subgraph_${flowRunId}`,
			payload: { requested_by: { actor_id: "actor_captain" } },
		},
	);
	expect(result.body, JSON.stringify(result.body)).toMatchObject({ status: "completed" });
}

describe("restart: real SIGKILL mid-subgraph recovery", { timeout: testTime(120_000) }, () => {
	it("SIGKILL between inner subgraph steps preserves scoped variables, stays paused on reopen, and completes on Continue", async () => {
		await withRestartHost("subgraph_kill_mid_steps", async (restart) => {
			restart.startChild();
			const cut = await restart.waitForEvent("dying_mid_subgraph_steps", 60_000);
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			const flowRunId = String(cut.flow_run_id);

			await restart.startNextHost(() => ({ text: "noted" }));
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));

			const before = flowFacts(restart, flowRunId);
			expect(before.status, JSON.stringify(before)).toBe("paused");
			expect(
				before.nodes.some((node) => node.graph_node_id.endsWith("__step_1") && node.status === "succeeded"),
			).toBe(true);
			expect(
				before.nodes.filter((node) => node.graph_node_id.endsWith("__step_2") && node.status !== "ready"),
			).toEqual([]);
			const scopedVar = before.variables.find((v) => v.variable_name.endsWith("__local_count"));
			expect(scopedVar && JSON.parse(scopedVar.value_json)).toBe(15);

			await continueFlow(restart, flowRunId);
			await waitUntil(
				() => flowFacts(restart, flowRunId).status === "succeeded",
				"the subgraph Flow to finish after Continue",
				{ timeoutMs: 30_000 },
			);
			const after = flowFacts(restart, flowRunId);
			expect(
				after.nodes.some((node) => node.graph_node_id.endsWith("__step_2") && node.status === "succeeded"),
			).toBe(true);
			const finalScore = after.variables.find((v) => v.variable_name === "final_score");
			expect(finalScore && JSON.parse(finalScore.value_json)).toBe(30);
			restart.assertSound();
		});
	});

	it("SIGKILL mid-subgraph AINode model call pauses cleanly and completes inner AINode + receive on Continue", async () => {
		await withRestartHost("subgraph_kill_mid_ai_turn", async (restart) => {
			restart.startChild();
			const cut = await restart.waitForEvent("dying_mid_subgraph_ai", 60_000);
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			const flowRunId = String(cut.flow_run_id);

			await restart.startNextHost((call) => {
				if (call.request.provenance?.node_run_id) {
					return {
						tools: [
							{
								tool_call_id: "complete_recovered_ai",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: "RECOVERED-SUBGRAPH-AI" },
							},
						],
					};
				}
				return { text: "noted" };
			});
			await new Promise((resolve) => setTimeout(resolve, QUIET_MS));

			const before = flowFacts(restart, flowRunId);
			expect(before.status, JSON.stringify(before)).toBe("paused");
			expect(restart.model!.requests).toHaveLength(0);

			await continueFlow(restart, flowRunId);
			await waitUntil(
				() => flowFacts(restart, flowRunId).status === "succeeded",
				"the subgraph AI Flow to finish after Continue",
				{ timeoutMs: 30_000 },
			);
			const after = flowFacts(restart, flowRunId);
			const verdict = after.variables.find((v) => v.variable_name === "verdict");
			expect(verdict && JSON.parse(verdict.value_json)).toBe("received:RECOVERED-SUBGRAPH-AI");
			expect(restart.model!.requests.length).toBeGreaterThanOrEqual(1);
			restart.assertSound();
		});
	});
});
