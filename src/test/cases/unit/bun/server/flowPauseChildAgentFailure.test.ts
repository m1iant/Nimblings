import { describe, expect, it } from "vitest";
import { postSessionStopRoute } from "../../../../../server";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { pausedRoundFailureTurnIds } from "../../../../../execution/agents/agentPausedTurnFailures";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// A foreground child Agent's model call fails while a Flow Pause holds the child Turn:
// the Pause settles, and after Continue the child fails as it would have without the
// Pause (no second model call); the parent receives the failure and goes on.
const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 10_000, intervalMs: 10 });
const isChild = (call: { request: { provenance?: { node_run_id?: string } }; actorId?: string }) => !call.request.provenance?.node_run_id && call.actorId !== "actor_captain";
function expectRememberedFailures(world: AsyncKeepWorld, turnIds: string[]) {
	expect(pausedRoundFailureTurnIds(world.context.agentRuntime!)).toEqual(turnIds);
}

async function startChildFlow(world: AsyncKeepWorld) {
	const draft = createGraphFixtureBuilder().start("start")
		.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate a foreground task, then complete." })
		.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
	const saved = await world.saveGraph(draft);
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	if (!started.flowRunId) throw new Error(JSON.stringify(started));
	return started.flowRunId;
}

async function stopChildFlow(world: AsyncKeepWorld, flowRunId: string) {
	const page = await world.flowRun(flowRunId);
	if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status))
		await cancelFlowRunCommand(world.context, control(world, flowRunId));
}

describe("Flow Pause over a failing foreground child Agent", () => {
	it.each([false, true])("keeps fallback failure details when the provider omits its error (paused: %s)", async (paused) => {
		await withAsyncKeepWorld({
			tag: `child-fallback-failure-${paused}`,
			script: (call) => {
				if (isChild(call)) return { events: [{ kind: "completed", response: { status: "failed" } }] };
				if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
				return call.turnRequest === 1
					? { tools: [{ tool_call_id: "spawn_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Do the child work.", mode: "foreground", target: { kind: "new" } } }] }
					: { tools: [{ tool_call_id: "complete_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE-AFTER-FALLBACK-FAILURE" } }] };
			},
		}, async (world) => {
			const held = world.model.holdRequest(isChild);
			const flowRunId = await startChildFlow(world);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const child = await held.entered;
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "waiting_agent", "the parent waits for the child");
				if (paused) expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				held.release();
				if (paused) {
					await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "Pause remembers the fallback failure");
					expectRememberedFailures(world, [child.turnId!]);
					expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				}
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "the parent receives the child's fallback failure");
				expect((await world.turns(child.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === child.turnId)?.status).toBe("failed");
				expect(world.model.requests.filter(isChild)).toHaveLength(1);
				const parent = world.model.requests.filter((call) => call.request.provenance?.graph_node_id === "worker");
				expect(parent).toHaveLength(2);
				const result = parent[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_child");
				expect(result?.tool_result).toMatchObject({ ok: false, structured: {
					code: "agent_model_failed", message: "Agent ModelCall ended failed.", retryable: false,
				} });
				expectRememberedFailures(world, []);
			} finally {
				held.release();
				await stopChildFlow(world, flowRunId);
				await running;
			}
		});
	});

	it("settles to paused when the child's model call fails during the Pause and Continue fails the child once without calling the model again", async () => {
		await withAsyncKeepWorld({
			tag: "flow-pause-child-failure",
			script: (call) => {
				if (isChild(call)) return { fail: { code: "provider_unavailable", message: "CHILD-MODEL-DOWN" } };
				if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
				return call.turnRequest === 1
					? { tools: [{ tool_call_id: "spawn_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Do the child work.", mode: "foreground", target: { kind: "new" } } }] }
					: { tools: [{ tool_call_id: "complete_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE-AFTER-CHILD-FAILURE" } }] };
			},
		}, async (world) => {
			const held = world.model.holdRequest(isChild);
			const draft = createGraphFixtureBuilder().start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate a foreground task, then complete." })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			const saved = await world.saveGraph(draft);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			const flowRunId = started.flowRunId!;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const child = await held.entered;
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const conversationId = first.request.provenance!.conversation_id!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				const childConversationId = child.request.provenance!.conversation_id!;
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "waiting_agent", "the node waits for its foreground child");
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				held.release();

				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the Pause settles after the child's failed model call");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker")).toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === child.turnId)?.status).toBe("paused");
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status).toBe("paused");
				expectRememberedFailures(world, [child.turnId!]);

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Continue fails the child and the parent finishes the node");
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === child.turnId)?.status).toBe("failed");
				expect(world.model.requests.filter(isChild)).toHaveLength(1);
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				expect(next[1]!.turnId).toBe(first.turnId);
				const result = next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_child");
				expect(result?.tool_result).toMatchObject({ toolCallId: "spawn_child", ok: false });
				expect(result?.text).toContain("CHILD-MODEL-DOWN");
				expectRememberedFailures(world, []);
			} finally {
				held.release();
				const page = await world.flowRun(flowRunId);
				if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) await cancelFlowRunCommand(world.context, control(world, flowRunId));
				await running;
			}
		});
	});

	it.each(["cancel_flow", "session_stop"] as const)("releases the paused failure on %s and a new Flow's child succeeds once in the same runtime", async (ending) => {
		let failChildren = true;
		await withAsyncKeepWorld({
			tag: `flow-pause-child-failure-${ending}`,
			script: (call) => {
				if (isChild(call)) return failChildren
					? { fail: { code: "provider_unavailable", message: "OLD-CHILD-MODEL-DOWN" } }
					: { text: "NEW-CHILD-RESULT-42" };
				if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
				return call.turnRequest === 1
					? { tools: [{ tool_call_id: "spawn_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Do the foreground child work.", mode: "foreground", target: { kind: "new" } } }] }
					: { tools: [{ tool_call_id: "complete_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE-AFTER-NEW-CHILD" } }] };
			},
		}, async (world) => {
			const runtime = world.context.agentRuntime!;
			const held = world.model.holdRequest(isChild);
			const firstFlow = await startChildFlow(world);
			const runs = [world.context.flowRuntimeService!.kick({ flowRunId: firstFlow })];
			const flowRunIds = [firstFlow];
			try {
				const oldChild = await held.entered;
				await until(async () => (await world.flowRun(firstFlow))?.flow_status === "waiting_agent", "the first Flow waits for its child's model");
				expect(await pauseFlowRunCommand(world.context, control(world, firstFlow))).toMatchObject({ status: "completed" });
				held.release();
				await until(async () => (await world.flowRun(firstFlow))?.flow_status === "paused", "the first failure is held by Pause");
				expect((await world.turns(oldChild.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === oldChild.turnId)?.status).toBe("paused");
				expectRememberedFailures(world, [oldChild.turnId!]);
				console.info("paused_failure_lifecycle_resource", JSON.stringify({ ending, ...world.db.session, firstFlow, oldChildTurnId: oldChild.turnId }));
				if (ending === "cancel_flow") {
					expect(await cancelFlowRunCommand(world.context, control(world, firstFlow))).toMatchObject({ status: "completed" });
				} else {
					// Node Interrupt ends only that node's Turn; Session Stop ends this paused child and Flow.
					expect(await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, {
						client_command_id: world.ids.next("stop"), payload: { requested_by: { actor_id: "actor_captain" } },
					})).toMatchObject({ body: { status: "applied" } });
				}
				await until(async () => (await world.flowRun(firstFlow))?.flow_status === "cancelled", "the ending command cancels the paused Flow");
				expect((await world.turns(oldChild.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === oldChild.turnId)?.status).toBe("cancelled");
				expectRememberedFailures(world, []);
				expect(world.model.requests.filter((call) => call.turnId === oldChild.turnId)).toHaveLength(1);
				await world.waitForAgentsIdle();
				await world.waitForCaptainIdle();

				failChildren = false;
				const secondFlow = await startChildFlow(world);
				flowRunIds.push(secondFlow);
				expect(secondFlow).not.toBe(firstFlow);
				runs.push(world.context.flowRuntimeService!.kick({ flowRunId: secondFlow }));
				await until(async () => (await world.flowRun(secondFlow))?.flow_status === "succeeded", "a new Flow succeeds after the old paused failure was discarded");
				expect(world.context.agentRuntime).toBe(runtime);
				const newChild = world.model.requests.filter(isChild).find((call) => call.turnId !== oldChild.turnId)!;
				expect(newChild).toBeDefined();
				expect(world.model.requests.filter((call) => call.turnId === newChild.turnId)).toHaveLength(1);
				const completed = (await world.turns(newChild.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === newChild.turnId)!;
				expect(completed.status).toBe("completed");
				const outputs = (await world.items(newChild.request.provenance!.conversation_id!))
					.filter((item) => item.producer_turn_id === newChild.turnId && item.item_kind === "assistant_output");
				expect(outputs.map((item) => item.body.kind === "text" ? item.body.text : "")).toContain("NEW-CHILD-RESULT-42");
				const parentRequests = world.model.requests.filter((call) => call.request.provenance?.flow_run_id === secondFlow && Boolean(call.request.provenance?.node_run_id));
				expect(parentRequests).toHaveLength(2);
				const result = parentRequests[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_child");
				expect(result?.tool_result).toMatchObject({ toolCallId: "spawn_child", ok: true });
				expect(result?.text).toContain("NEW-CHILD-RESULT-42");
				expectRememberedFailures(world, []);
			} catch (error) {
				console.error("paused_failure_lifecycle_failure", error, world.db.sqlite.prepare("SELECT turn_id,parent_turn_id,status FROM turns").all(),
					world.db.sqlite.prepare("SELECT flow_run_id,status FROM flow_runs").all());
				throw error;
			} finally {
				held.release();
				for (const flowRunId of flowRunIds) await stopChildFlow(world, flowRunId);
				await Promise.allSettled(runs);
			}
		});
	});
});
