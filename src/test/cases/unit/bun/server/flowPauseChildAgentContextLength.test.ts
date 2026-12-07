import { describe, expect, it } from "vitest";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// A foreground child Agent's model call comes back "context too long" while a Flow Pause holds
// the child Turn. Nothing new may start before Continue (no compaction call, no other request);
// after Continue the request goes again, the second refusal compacts as usual and the child finishes.
const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 10_000, intervalMs: 10 });
const isChild = (call: KeepRequest) => !call.request.provenance?.node_run_id && call.actorId !== "actor_captain";
const isCompaction = (call: KeepRequest) => call.request.tool_choice === "none" && call.request.input.at(-1)?.title === "Context checkpoint request";
const shell = (id: string, command: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command } as ModelToolCall["arguments_json"] });

describe("Flow Pause over a child Agent whose context is refused", () => {
	it("starts no compaction while paused and, after Continue, compacts on the repeated refusal and finishes the child", async () => {
		let normalChildCalls = 0;
		await withAsyncKeepWorld({
			tag: "flow-pause-child-context",
			script: (call) => {
				if (isChild(call)) {
					if (isCompaction(call)) return { text: "CHECKPOINT: the child ran two earlier steps." };
					normalChildCalls += 1;
					if (normalChildCalls === 1) return { tools: [shell("step_one", "printf 'ONE-%s' $((40+1))")] };
					if (normalChildCalls === 2) return { tools: [shell("step_two", "printf 'TWO-%s' $((40+2))")] };
					// The held call and its repetition after Continue are both refused.
					if (normalChildCalls <= 4) return { fail: { code: "provider_context_length", message: "Input exceeds the context window." } };
					return { text: "CHILD-DONE-AFTER-COMPACTION" };
				}
				if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
				return call.turnRequest === 1
					? { tools: [{ tool_call_id: "spawn_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Run two steps, then answer.", mode: "foreground", target: { kind: "new" } } }] }
					: { tools: [{ tool_call_id: "complete_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE" } }] };
			},
		}, async (world) => {
			// The child's third request (after two tool steps) is held until the Pause is in.
			const held = world.model.holdRequest((call) => isChild(call) && !isCompaction(call) && world.model.requests.filter((other) => isChild(other) && !isCompaction(other)).length === 3);
			const draft = createGraphFixtureBuilder().start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate a foreground task, then complete." })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			const saved = await world.saveGraph(draft);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			const flowRunId = started.flowRunId!;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const third = await held.entered;
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				const childConversationId = third.request.provenance!.conversation_id!;
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				held.release();

				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the Pause settles after the refused child call");
				expect(world.model.requests.filter(isChild).map((call) => isCompaction(call) ? "compaction" : "normal")).toEqual(["normal", "normal", "normal"]);
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === third.turnId)?.status).toBe("paused");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker")).toMatchObject({ node_run_id: nodeRunId, status: "paused" });

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Continue compacts on the repeated refusal and the child finishes");
				const childCalls = world.model.requests.filter(isChild);
				expect(childCalls.map((call) => isCompaction(call) ? "compaction" : "normal")).toEqual(["normal", "normal", "normal", "normal", "compaction", "normal"]);
				expect(childCalls.every((call) => call.turnId === third.turnId)).toBe(true);
				// The request after the compaction carries the checkpoint text, and the child finished with its answer.
				expect(childCalls[5]!.request.input.some((item) => item.text?.includes("CHECKPOINT: the child ran two earlier steps."))).toBe(true);
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === third.turnId)?.status).toBe("completed");
				const parentNext = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(parentNext).toHaveLength(2);
				const result = parentNext[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_child");
				expect(result?.tool_result).toMatchObject({ toolCallId: "spawn_child", ok: true });
				expect(result?.text).toContain("CHILD-DONE-AFTER-COMPACTION");
			} finally {
				held.release();
				const page = await world.flowRun(flowRunId);
				if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) await cancelFlowRunCommand(world.context, control(world, flowRunId));
				await running;
			}
		});
	});
});
