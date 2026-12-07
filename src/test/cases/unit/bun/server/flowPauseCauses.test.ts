import { describe, expect, it } from "vitest";
import { pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// REFACTOR-ASYNC-20261113 / WP22 / DONE-4-C. Durable pause provenance, not UI text.
describe("Flow pause cause follows the initiating action", () => {
	it("two user pauses keep distinct causes; reads append nothing and Continue needs no model broadcast", async () => {
		await withAsyncKeepWorld({ tag: "flow-pause-causes", script: () => ({ text: "No pause broadcast is requested." }) }, async w => {
			const graph = await w.saveGraph(createGraphFixtureBuilder().start("start").inputNode("question", { prompt: "Keep the original question." })
				.end("end").edge("s", "start", "question").edge("e", "question", "end").build());
			const run = await w.context.flowRunService.startGraphVersionRun({ ...graph, clientCommandId: "pause_cause_start", requestedBy: { actorId: "actor_captain" } });
			if (!run.flowRunId) throw new Error(JSON.stringify(run));
			const flowRun = run.flowRunId;
			await w.context.flowRuntimeService!.kick({ flowRunId: flowRun });
			const events = (kind: string) => w.db.sqlite.prepare("SELECT event_seq,caused_by_event_seq,payload_json FROM events WHERE event_type=? AND subject_id=? ORDER BY event_seq")
				.all(kind, flowRun) as Array<{ event_seq: number; caused_by_event_seq: number | null; payload_json: string }>;
			const questions = w.db.sqlite.prepare("SELECT * FROM input_requests ORDER BY rowid").all();
			for (const index of [1, 2]) {
				const control = { flowRunId: flowRun, clientCommandId: `user_pause_${index}`, requestedBy: { actorId: "actor_captain" } };
				expect(await pauseFlowRunCommand(w.context, control)).toMatchObject({ status: "completed" });
				await waitUntil(() => Boolean(w.db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE flow_run_id=? AND status='paused'").get(flowRun)), "Flow settles the user pause");
				const initiating = events("flow_run.pausing").at(-1)!;
				const settled = events("flow_run.paused").at(-1)!;
				expect(JSON.parse(initiating.payload_json)).toEqual({ reason: "user_pause" });
				expect(JSON.parse(settled.payload_json)).toEqual({ reason: "user_pause" });
				expect(settled.caused_by_event_seq).toBe(initiating.event_seq);
				expect(events("flow_run.paused")).toHaveLength(index);
				const count = w.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get();
				await w.flowRun(flowRun); await w.flowRun(flowRun);
				expect(w.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(count);
				expect(await resumeFlowRunCommand(w.context, { ...control, clientCommandId: `user_continue_${index}` })).toMatchObject({ status: "completed" });
				await w.context.flowRuntimeService!.kick({ flowRunId: flowRun });
				expect(w.model.requests).toEqual([]);
				expect(w.db.sqlite.prepare("SELECT * FROM input_requests ORDER BY rowid").all()).toEqual(questions);
			}
		});
	});
});
