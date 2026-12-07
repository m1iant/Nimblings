import { describe, expect, it } from "vitest";

import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { resumeReopenedTurn } from "../../../../support/fixtures/server/reopenAssertions.support";
import { testTime } from "../../../../support/common/testTime";

// A Captain graph.run whose Run Command was never admitted, cut by a real hard kill of the host (async-behavior-table.md K28): the
// next host interrupts that Turn and offers a new-Turn Resume. Its recorded tool result still says that no Flow started and
// that this Turn does not continue, without an "outcome unknown" wrapper or an instruction to resume it.

const NOT_ADMITTED_TEXT = "The host restarted before this FlowRun was admitted. This call did not start a Flow and did not execute any Graph node. The Turn that made this call was interrupted by the restart and does not continue; its earlier work is kept. The Graph can be run again.";

describe("restart: a graph.run that was not admitted", { timeout: testTime(90_000) }, () => {
	it("restart K28: explicit Resume keeps the no-Flow result and never reruns the unadmitted call", async () => {
		await withRestartHost("unadmitted_graph_run", async (restart) => {
			restart.startChild();
			const before = await restart.waitForEvent("dying_before_admission");
			expect(before).toMatchObject({ graph_run_calls: 1, run_commands: 0 });
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			await restart.startNextHost(() => ({ text: "understood" }));
			const [cut] = await restart.turns();
			expect(cut).toMatchObject({ status: "interrupted" });
			expect((await restart.conversation()).retryable_interrupted_turn_id).toBe(cut!.turn_id);
			expect(restart.model!.requests).toHaveLength(0);
			expect(restart.requireHost().db!.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
			expect(await resumeReopenedTurn(restart, "captain", { ...before, turn_id: cut!.turn_id,
				conversation_id: "conversation_captain", actor_id: "actor_captain" }, "resume_unadmitted")).toMatchObject({ status: "completed" });
			await waitUntil(async () => (await restart.turns()).at(-1)?.status === "completed", "the next Captain Turn", { timeoutMs: 20_000 });
			expect(restart.model!.requests).toHaveLength(1);
			const next = restart.model!.requests[0];
			const text = next ? requestText(next) : "";
			expect(text).toContain(NOT_ADMITTED_TEXT);
			expect(text).not.toContain("resume this Turn");
			expect(text).not.toContain("Its outcome is unknown");
			expect(restart.requireHost().db!.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
			expect(restart.requireHost().db!.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:graph.run'").get()).toEqual({ n: 1 });
			restart.assertSound();
		});
	});
});
