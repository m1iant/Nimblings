import { describe, expect, it } from "vitest";
import { postFlowRunResumeRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { reattachCaptainFlowRunWaiters } from "../../../../../server/captain/captainFlowRunReattach";
import { readFlowRunTerminalDeliveriesSync } from "../../../../../storage";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { resumeReopenedTurn } from "../../../../support/fixtures/server/reopenAssertions.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

// A real host cut no longer reattaches graph.run or resumes Captain implicitly.
// Legacy wait/read/write failure handling remains covered by graph-run-reattach-error-boundaries.test.ts.
describe("restart: graph.run keeps its original Flow and waits for explicit Captain Resume", () => {
	for (const resumeBeforeEnd of [false, true]) it("Resume " + (resumeBeforeEnd ? "before" : "after") + " the original Flow end never repeats its tool or Run", async () => {
		await withRestartHost("graph-run-wait-error", async (run) => {
			run.startChild();
			const before = await run.waitForEvent("graph_waiting");
			expect(await run.waitForChildExit()).toMatchObject({ signal: "SIGKILL" });
			const host = await run.startNextHost(() => ({ text: "I received the original Flow's update." }));
			const db = host.db!, flowRunId = String(before.flow_run_id);
			const source = db.sqlite.prepare("SELECT turn_id FROM turns WHERE conversation_id='conversation_captain' AND status='interrupted'").get() as { turn_id: string };
			expect((await run.conversation()).retryable_interrupted_turn_id).toBe(source.turn_id);
			expect(run.model!.requests).toHaveLength(0);
			expect(reattachCaptainFlowRunWaiters(host.context!)).toEqual([]);
			const tool = () => db.sqlite.prepare("SELECT tool_invocation_id,result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(String(before.tool_invocation_id));
			const originalTool = tool();
			expect(db.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get(String(before.tool_invocation_id)))
				.toEqual({ operation_status: "crashed", outcome: "unknown" });
			expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toEqual([]);
			const resume = () => resumeReopenedTurn(run, "captain", { ...before, turn_id: source.turn_id,
				conversation_id: "conversation_captain", actor_id: "actor_captain" }, "resume_original_graph");
			if (resumeBeforeEnd) expect(await resume()).toMatchObject({ status: "completed" });

			const input = db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
			await host.context!.executionControlService!.answerInputRequest({ inputRequestId: input.input_request_id, answer: "Continue", clientCommandId: "answer_original_flow", requestedBy: { actorId: "actor_captain" } });
			const continued = await postFlowRunResumeRoute(host.context!, { sessionId: host.sessionId!, flowRunId: flowRunId },
				{ client_command_id: "continue_original_flow", payload: { requested_by: { actor_id: "actor_captain" } } });
			expect(continued.body).toMatchObject({ status: "completed" });
			await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE flow_run_id=? AND status='succeeded'").get(flowRunId)), "the original Flow completes after Continue");
			if (!resumeBeforeEnd) {
				await host.context!.captainInteractionService!.waitForIdle?.();
				expect(run.model!.requests).toHaveLength(0);
				expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toEqual([]);
				expect(await resume()).toMatchObject({ status: "completed" });
			}
			await waitUntil(() => readFlowRunTerminalDeliveriesSync(db, flowRunId).length === 1, "the real Flow end is delivered once after Captain opens");
			await host.context!.captainInteractionService!.waitForIdle?.();
			expect(tool()).toEqual(originalTool);
			expect(db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY created_at,flow_run_id").all()).toEqual([{ flow_run_id: flowRunId }]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:graph.run'").get()).toEqual({ n: 1 });
			expect(requestText(run.model!.requests[0]!)).toContain("Its outcome is unknown");
			expect(run.model!.requests.some(call => requestText(call).includes(flowRunId))).toBe(true);
			expect(reattachCaptainFlowRunWaiters(host.context!)).toEqual([]);
			expect(readFlowRunTerminalDeliveriesSync(db, flowRunId)).toHaveLength(1);
			run.assertSound();
		});
	}, testTime(60_000));
});
