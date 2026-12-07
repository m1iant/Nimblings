import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { postModelRetryWakeRoute } from "../../../../../server/http/modelRetryRoutes";
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 15_000, intervalMs: 10 });
const isChild = (call: KeepRequest) => !call.request.provenance?.node_run_id && call.actorId !== "actor_captain";

describe("Flow Pause during a foreground child's automatic retry wait", () => {
	it.each([
		{ timing: "after_retry_checkpoint", waitForCheckpoint: true },
		{ timing: "immediate_continue", waitForCheckpoint: false },
	])("$timing: no second request before Continue, then one successful child request", async ({ waitForCheckpoint }) => {
		await withAsyncKeepWorld({ tag: "flow-pause-child-retry-wait", script: (call) => {
			if (isChild(call)) return call.turnRequest === 1
				? { events: [{ kind: "failed", error: { code: "provider_unavailable", message: "RETRYABLE-CHILD-DISCONNECT", retryable: true } }] }
				: { text: "CHILD-RECONNECTED-42" };
			if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
			return call.turnRequest === 1
				? { tools: [{ tool_call_id: "spawn_retry_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Answer after reconnecting.", mode: "foreground", target: { kind: "new" } } }] }
				: { tools: [{ tool_call_id: "complete_retry_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE-AFTER-RETRY" } }] };
		} }, async (world) => {
			const saved = await world.saveGraph(createGraphFixtureBuilder().start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate a foreground task, then complete." })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build());
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			if (!started.flowRunId) throw new Error(JSON.stringify(started));
			const flowRunId = started.flowRunId;
			const drainErrors: unknown[] = [];
			const runtime = world.context.agentRuntime!;
			const originalDrain = runtime.drainTurn.bind(runtime);
			// The first drain promise each Turn is given, and whether it has settled: the old drain of the retry wait.
			const firstDrains = new Map<string, { promise: Promise<unknown>; settled: boolean }>();
			const observedDrain = vi.spyOn(runtime, "drainTurn").mockImplementation((turnId) => {
				const result = originalDrain(turnId);
				void result.catch((error) => drainErrors.push(error));
				if (!firstDrains.has(turnId)) {
					const entry = { promise: result, settled: false };
					firstDrains.set(turnId, entry);
					void result.then(() => { entry.settled = true; }, () => { entry.settled = true; });
				}
				return result;
			});
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				await until(() => {
					const child = world.model.requests.find(isChild);
					return !!child?.turnId && readTurnModelRetryStateSync(world.db, child.turnId)?.phase === "waiting";
				}, "the actual child's failed model call enters automatic retry waiting");
				const child = world.model.requests.find(isChild)!;
				const parent = world.model.requests.find((call) => call.request.provenance?.node_run_id)!;
				const nodeRunId = parent.request.provenance!.node_run_id!;
				expect(world.model.requests.filter(isChild)).toHaveLength(1);
				expect(readTurnModelRetryStateSync(world.db, child.turnId!)?.attempts_started).toBe(1);
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				console.info("retry_wait_resource", JSON.stringify({ ...world.db.session, flowRunId: flowRunId, childTurnId: child.turnId }));
				// Use the real 5-second first backoff: the child's provenance has no Flow ID to wake it early.
				await until(async () => {
					expect(world.model.requests.filter(isChild), "Pause must not allow the waiting retry to start another request").toHaveLength(1);
					const page = await world.flowRun(flowRunId);
					expect(["failed", "cancelled", "interrupted"]).not.toContain(page?.flow_status);
					return page?.flow_status === "paused";
				}, "the retry checkpoint lets the Flow settle to paused");
				for (const call of [parent, child]) expect((await world.turns(call.request.provenance!.conversation_id!))
					.find((turn) => turn.turn_id === call.turnId)?.status).toBe("paused");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				if (waitForCheckpoint) {
					// Exercise the waiting retry's checkpoint before Continue, independently of
					// the early paused presentation covered by the immediate-Continue case.
					await until(() => {
						expect(world.model.requests.filter(isChild), "The paused retry checkpoint must not dispatch attempt two").toHaveLength(1);
						return readTurnModelRetryStateSync(world.db, child.turnId!)?.phase === "closed";
					}, "the waiting retry exits at the Pause checkpoint");
					await world.waitForAgentsIdle();
					expect((await world.flowRun(flowRunId))?.flow_status).toBe("paused");
				}

				if (!waitForCheckpoint) {
					// The window this case guards: the old drain still sleeps in the first retry wait when Continue comes.
					expect(readTurnModelRetryStateSync(world.db, child.turnId!)?.phase, "the retry still waits at Continue").toBe("waiting");
					expect(firstDrains.get(child.turnId!)?.settled, "the old child drain is still alive at Continue").toBe(false);
				}
				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				if (!waitForCheckpoint) {
					// Continue has queued the child Turn again while the old drain still sleeps; only now does the old wait
					// end, through the product's retry-connection wake (woken: true proves that very wait was still there).
					expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(child.turnId!)).toEqual({ status: "queued" });
					expect(readTurnModelRetryStateSync(world.db, child.turnId!)?.phase, "the retry still waits after Continue").toBe("waiting");
					expect(firstDrains.get(child.turnId!)?.settled, "the old child drain is still alive after Continue").toBe(false);
					expect(world.model.requests.filter(isChild)).toHaveLength(1);
					const woken = postModelRetryWakeRoute(world.context, { sessionId: world.context.sessionId, conversationId: child.request.provenance!.conversation_id!, turnId: child.turnId! }, { reason: "manual" });
					expect(woken.body).toEqual({ status: "ok", woken: true });
				}
				await until(async () => {
					const page = await world.flowRun(flowRunId);
					expect(["failed", "cancelled", "interrupted"]).not.toContain(page?.flow_status);
					return page?.flow_status === "succeeded";
				}, "Continue completes the child and parent after one new request");
				const children = world.model.requests.filter(isChild);
				expect(children).toHaveLength(2);
				expect(children.map((call) => call.turnId)).toEqual([child.turnId, child.turnId]);
				expect((await world.turns(child.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === child.turnId)?.status).toBe("completed");
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				const result = next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_retry_child");
				expect(result?.tool_result).toMatchObject({ toolCallId: "spawn_retry_child", ok: true });
				expect(result?.text).toContain("CHILD-RECONNECTED-42");
			} catch (error) {
				console.error("retry_wait_failure", inspect({ error, drainErrors,
					turns: world.db.sqlite.prepare("SELECT turn_id,status,parent_turn_id FROM turns").all(),
					nodes: world.db.sqlite.prepare("SELECT node_run_id,status,error_json FROM node_runs").all(),
					flow: (await world.flowRun(flowRunId))?.flow_status,
				}, { depth: null }));
				throw error;
			} finally {
				const page = await world.flowRun(flowRunId);
				if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) await cancelFlowRunCommand(world.context, control(world, flowRunId));
				await running;
				observedDrain.mockRestore();
			}
		});
	});
});
