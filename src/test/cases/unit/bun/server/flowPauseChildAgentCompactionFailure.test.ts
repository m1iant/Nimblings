import { describe, expect, it } from "vitest";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// A child Agent's request is refused for context length before any pause, so a forced
// compaction starts; the Flow Pause arrives while that compaction call runs, and the
// compaction fails. The paused child must not be failed on the spot: the Flow settles to
// paused, and after Continue the child fails as it would have without the pause (no new
// model call) and the parent receives that failure and finishes the node.
const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 10_000, intervalMs: 10 });
const isChild = (call: KeepRequest) => !call.request.provenance?.node_run_id && call.actorId !== "actor_captain";
const isCompaction = (call: KeepRequest) => call.request.tool_choice === "none" && call.request.input.at(-1)?.title === "Context checkpoint request";
const shell = (id: string, command: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command } as ModelToolCall["arguments_json"] });

describe("Flow Pause during a child Agent's forced compaction that fails", () => {
	// The compaction call fails at the provider, or completes with no usable checkpoint text: either way the child keeps the
	// provider's refused-context error, as every other failed compaction after a context-length refusal.
	it.each([
		["the provider fails the compaction call", { fail: { code: "provider_unavailable", message: "COMPACTION-DOWN" } }],
		["the compaction call answers with empty text", { text: "" }],
		["the compaction call answers with whitespace only", { text: " \n\t " }],
	] as const)("settles to paused and, after Continue, fails the child with the refused-context error without a new model call (%s)", async (ignoredLabel, compactionReply) => {
		let normalChildCalls = 0;
		await withAsyncKeepWorld({
			tag: "flow-pause-child-compaction-failure",
			script: (call) => {
				if (isChild(call)) {
					if (isCompaction(call)) return compactionReply;
					normalChildCalls += 1;
					if (normalChildCalls === 1) return { tools: [shell("step_one", "printf 'ONE-%s' $((40+1))")] };
					if (normalChildCalls === 2) return { tools: [shell("step_two", "printf 'TWO-%s' $((40+2))")] };
					return { fail: { code: "provider_context_length", message: "CHILD-CONTEXT-REFUSED" } };
				}
				if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
				return call.turnRequest === 1
					? { tools: [{ tool_call_id: "spawn_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Run two steps, then answer.", mode: "foreground", target: { kind: "new" } } }] }
					: { tools: [{ tool_call_id: "complete_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE-AFTER-CHILD-FAILURE" } }] };
			},
		}, async (world) => {
			// The forced compaction's call is held until the Pause is in.
			const held = world.model.holdRequest((call) => isChild(call) && isCompaction(call));
			const draft = createGraphFixtureBuilder().start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate a foreground task, then complete." })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			const saved = await world.saveGraph(draft);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			const flowRunId = started.flowRunId!;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const compaction = await held.entered;
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				const childConversationId = compaction.request.provenance!.conversation_id!;
				expect(world.model.requests.filter(isChild).map((call) => isCompaction(call) ? "compaction" : "normal")).toEqual(["normal", "normal", "normal", "compaction"]);
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				held.release();

				await until(async () => ["paused", "failed"].includes((await world.flowRun(flowRunId))?.flow_status ?? ""), "the Pause settles after the failed compaction");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("paused");
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === compaction.turnId)?.status).toBe("paused");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker")).toMatchObject({ node_run_id: nodeRunId, status: "paused" });

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => ["succeeded", "failed"].includes((await world.flowRun(flowRunId))?.flow_status ?? ""), "Continue fails the child and the parent finishes the node");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("succeeded");
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === compaction.turnId)?.status).toBe("failed");
				expect(world.model.requests.filter(isChild)).toHaveLength(4);
				const parentNext = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(parentNext).toHaveLength(2);
				const result = parentNext[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_child");
				expect(result?.tool_result).toMatchObject({ toolCallId: "spawn_child", ok: false });
				expect(result?.text).toContain("CHILD-CONTEXT-REFUSED");
			} finally {
				held.release();
				const page = await world.flowRun(flowRunId);
				if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) await cancelFlowRunCommand(world.context, control(world, flowRunId));
				await running;
			}
		});
	});
});
