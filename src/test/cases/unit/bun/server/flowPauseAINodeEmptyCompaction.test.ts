import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { applyHostModelLimits } from "../../../../../core";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import { estimateModelRequestInputTokens } from "../../../../../modelContext";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 10_000, intervalMs: 10 });
const isNode = (call: KeepRequest) => Boolean(call.request.provenance?.node_run_id);
const isCompaction = (call: KeepRequest) => call.request.tool_choice === "none" && call.request.input.at(-1)?.title === "Context checkpoint request";
afterEach(() => applyHostModelLimits(undefined));

describe("Flow Pause during an AINode's budget-triggered compaction that answers with no checkpoint text", () => {
	it.each([
		["empty text", ""],
		["whitespace only", " \n\t "],
	] as const)("pauses after the failed compaction (%s) and Continue ends the node with the existing compaction failure", async (ignoredLabel, text) => {
		let normalCalls = 0;
		await withAsyncKeepWorld({
			tag: "flow-pause-ai-node-empty-compaction",
			script: (call) => {
				if (!isNode(call)) return { text: "NOTED" };
				if (isCompaction(call)) return { text };
				normalCalls += 1;
				if (normalCalls === 2) {
					// The first tool's history plus the checkpoint ask fits; another equal-sized step does not.
					const checkpointEstimate = estimateModelRequestInputTokens(buildContextCompactionRequestFrom(call.request));
					applyHostModelLimits({ [call.request.model.model_id]: { context_window: checkpointEstimate + 256 + 128, usable_percent: 100, max_output_tokens: 128 } });
				}
				if (normalCalls <= 2) return { tools: [{ tool_call_id: `budget_seed_${normalCalls}`, tool_id: "tool:shell.exec", arguments_json: { command: "printf 'BUDGET-HISTORY-%08000d' $((40+2)) > history-seed.txt && dd if=history-seed.txt bs=16384 2>/dev/null" } }] };
				throw new Error("A normal third node request must be rejected locally by history_exceeds_budget.");
			},
		}, async (world) => {
			const held = world.model.holdRequest((call) => isNode(call) && isCompaction(call));
			const saved = await world.saveGraph(createGraphFixtureBuilder().start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Run two shell steps, then complete." })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build());
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			if (!started.flowRunId) throw new Error(JSON.stringify(started));
			const flowRunId = started.flowRunId;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const compaction = await held.entered;
				expect(normalCalls).toBe(2);
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				held.release();
				await until(async () => ["paused", "failed"].includes((await world.flowRun(flowRunId))?.flow_status ?? ""), "the failed compaction releases the Pause");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("paused");
				expect(world.model.requests.filter(isNode)).toHaveLength(3);

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => ["succeeded", "failed"].includes((await world.flowRun(flowRunId))?.flow_status ?? ""), "Continue settles the node");
				const node = world.db.sqlite.prepare("SELECT status, error_json FROM node_runs WHERE graph_node_id='worker'").get() as { status: string; error_json: string };
				expect(node.status).toBe("failed");
				expect(node.error_json).toContain("AI_NODE_CONTEXT_COMPACTION_INSUFFICIENT");
				// The threshold compaction failed first, so the over-budget request that followed did not compact again.
				expect(node.error_json).toContain("compacting its history did not make it fit. History is never dropped silently");
				// No further model request was made for the node after the failed compaction.
				expect(world.model.requests.filter(isNode)).toHaveLength(3);
				expect(compaction.turnId).toBeTruthy();
			} catch (error) {
				console.error("ai_node_empty_compaction_failure", inspect({ error,
					flow: (await world.flowRun(flowRunId))?.flow_status,
					turns: world.db.sqlite.prepare("SELECT turn_id,status FROM turns").all(),
					nodes: world.db.sqlite.prepare("SELECT node_run_id,status,error_json FROM node_runs").all(),
				}, { depth: null }));
				throw error;
			} finally {
				held.release();
				const page = await world.flowRun(flowRunId);
				if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) await cancelFlowRunCommand(world.context, control(world, flowRunId));
				await running;
			}
		});
	});
});
