import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { applyHostModelLimits } from "../../../../../core";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import { estimateModelRequestInputTokens } from "../../../../../modelContext";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 10_000, intervalMs: 10 });
const isChild = (call: KeepRequest) => !call.request.provenance?.node_run_id && call.actorId !== "actor_captain";
const isCompaction = (call: KeepRequest) => call.request.tool_choice === "none" && call.request.input.at(-1)?.title === "Context checkpoint request";
const childModel = "flow-pause-budget-child";
afterEach(() => applyHostModelLimits(undefined));

describe("Flow Pause during a child's budget-triggered forced compaction", () => {
	// The compaction call fails at the provider, or completes with no usable checkpoint text (empty or whitespace only): the same
	// "compaction did not help" path either way, including under a Flow Pause.
	it.each([
		["the provider fails the compaction call", { fail: { code: "provider_unavailable", message: "BUDGET-COMPACTION-DOWN" } }],
		["the compaction call answers with empty text", { text: "" }],
		["the compaction call answers with whitespace only", { text: " \n\t " }],
	] as const)("pauses after a failed forced compaction (%s) and Continue delivers the budget failure without another child model request", async (ignoredLabel, compactionReply) => {
		let normalCalls = 0;
		let constrainedWindow = 0;
		await withAsyncKeepWorld({
			tag: "flow-pause-budget-compaction",
			teammates: [teammateDefinition("budget-worker", "Do the assigned task. Reference clause. ".repeat(4_000), childModel)],
			script: (call) => {
				if (isChild(call)) {
					if (isCompaction(call)) return compactionReply;
					normalCalls += 1;
					if (normalCalls === 2) {
						// The first tool's history plus the checkpoint ask fits. Adding another
						// equal-sized tool step exceeds the window; fixed instructions dominate,
						// so a small history does not yet pay for proactive compaction.
						const checkpointEstimate = estimateModelRequestInputTokens(buildContextCompactionRequestFrom(call.request));
						constrainedWindow = checkpointEstimate + 256 + 128;
						applyHostModelLimits({ [childModel]: { context_window: constrainedWindow, usable_percent: 100, max_output_tokens: 128 } });
						console.info("budget_window", JSON.stringify({ normalEstimate: estimateModelRequestInputTokens(call.request), checkpointEstimate, constrainedWindow }));
					}
					if (normalCalls <= 2) return { tools: [{ tool_call_id: `budget_seed_${normalCalls}`, tool_id: "tool:shell.exec", arguments_json: { command: "printf 'BUDGET-HISTORY-%08000d' $((40+2)) > history-seed.txt && dd if=history-seed.txt bs=16384 2>/dev/null" } }] };
					throw new Error("A normal third child request must be rejected locally by history_exceeds_budget.");
				}
				if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
				return call.turnRequest === 1
					? { tools: [{ tool_call_id: "spawn_budget_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Run two foreground shell steps, then answer.", mode: "foreground", target: { kind: "teammate", teammate_id: "budget-worker" } } }] }
					: { tools: [{ tool_call_id: "complete_budget_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE-AFTER-BUDGET-FAILURE" } }] };
			},
		}, async (world) => {
			const held = world.model.holdRequest((call) => isChild(call) && isCompaction(call));
			const saved = await world.saveGraph(createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "budget-worker" }] } }).start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate the foreground task to the bound Teammate, then complete." })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build());
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			if (!started.flowRunId) throw new Error(JSON.stringify(started));
			const flowRunId = started.flowRunId;
			// Page reads refresh runtime admission in a transaction. Poll only stored status;
			// keep the actual page assertions once at the established Pause/Continue boundaries.
			const status = () => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string }).status;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			const drainFailures: unknown[] = [];
			try {
				await until(() => {
					expect(["succeeded", "failed", "cancelled", "interrupted"]).not.toContain(status());
					return world.model.requests.some((call) => isChild(call) && isCompaction(call));
				}, "history exceeds the budget and the actual forced compaction starts");
				const compaction = await held.entered;
				const parent = world.model.requests.find((call) => call.request.provenance?.node_run_id)!;
				const nodeRunId = parent.request.provenance!.node_run_id!;
				const childConversationId = compaction.request.provenance!.conversation_id!;
				expect(normalCalls).toBe(2);
				expect(compaction.request.limits?.context_window).toBe(constrainedWindow);
				expect(compaction.request.input.some((item) => item.tool_result?.toolCallId === "budget_seed_1")).toBe(true);
				expect(compaction.request.input.some((item) => item.tool_result?.toolCallId === "budget_seed_2")).toBe(false);
				void world.context.agentRuntime!.drainTurn(compaction.turnId!).catch((error) => drainFailures.push(error));
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				console.info("budget_compaction_resource", JSON.stringify({ ...world.db.session, flowRunId: flowRunId, childTurnId: compaction.turnId, constrainedWindow }));
				held.release();
				await until(() => ["paused", "failed"].includes(status()), "the failed budget compaction releases the Pause");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("paused");
				for (const call of [parent, compaction]) expect((await world.turns(call.request.provenance!.conversation_id!))
					.find((turn) => turn.turn_id === call.turnId)?.status).toBe("paused");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				expect(world.model.requests.filter(isChild)).toHaveLength(3);

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(() => ["succeeded", "failed"].includes(status()), "Continue delivers the failed child and completes the node");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("succeeded");
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === compaction.turnId)?.status).toBe("failed");
				expect(world.model.requests.filter(isChild)).toHaveLength(3);
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				const result = next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_budget_child");
				expect(result?.tool_result).toMatchObject({ toolCallId: "spawn_budget_child", ok: false });
				expect(result?.text).toContain("agent_context_compaction_insufficient");
				expect(result?.text).toContain("its history must be compacted before this call");
			} catch (error) {
				console.error("budget_compaction_failure", inspect({ error, drainFailures,
					flow: (await world.flowRun(flowRunId))?.flow_status,
					turns: world.db.sqlite.prepare("SELECT turn_id,parent_turn_id,status FROM turns").all(),
					nodes: world.db.sqlite.prepare("SELECT node_run_id,status,error_json FROM node_runs").all(),
					requests: world.model.requests.filter(isChild).map((call) => ({ turn: call.turnId, choice: call.request.tool_choice, limits: call.request.limits })),
					toolErrors: world.db.sqlite.prepare("SELECT tool_id,error_json FROM tool_invocations WHERE error_json IS NOT NULL").all(),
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
