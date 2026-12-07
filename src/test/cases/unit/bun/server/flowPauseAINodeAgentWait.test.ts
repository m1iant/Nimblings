import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
	cancelFlowRunCommand,
	pauseFlowRunCommand,
	resumeFlowRunCommand,
} from "../../../../../server/flowRuns/flowCommandHandlers";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import {
	keepPidAlive,
	withAsyncKeepWorld,
	type AsyncKeepWorld,
	type KeepRequest,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";

const control = (world: AsyncKeepWorld, flowRunId: string) => ({
	flowRunId: flowRunId,
	clientCommandId: world.ids.next("control"),
	requestedBy: { actorId: "actor_captain" },
});
const until = (check: () => boolean | Promise<boolean>, label: string) =>
	waitUntil(check, label, { timeoutMs: 10_000, intervalMs: 10 });
const agentTool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({
	tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"],
});
const isChildRequest = (call: KeepRequest) =>
	!call.request.provenance?.node_run_id && call.actorId !== "actor_captain";

async function startAgentFlow(world: AsyncKeepWorld, teammateIds: string[] = []) {
	const draft = createGraphFixtureBuilder({ contract: { teammate_refs: teammateIds.map((teammateId) => ({ teammateId: teammateId })) } }).start("start")
		.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate foreground tasks, then complete." })
		.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
	const saved = await world.saveGraph(draft);
	const started = await world.context.flowRunService.startGraphVersionRun({
		...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" },
	});
	if (!started.flowRunId) throw new Error(JSON.stringify(started));
	return started.flowRunId;
}

async function waitForAgentFlow(world: AsyncKeepWorld, flowRunId: string, status: "paused" | "succeeded", label: string) {
	await until(async () => {
		const page = await world.flowRun(flowRunId);
		expect(["failed", "cancelled", "interrupted"], label).not.toContain(page?.flow_status);
		return page?.flow_status === status;
	}, label);
}

async function stopAgentFlow(world: AsyncKeepWorld, flowRunId: string) {
	const page = await world.flowRun(flowRunId);
	if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) {
		await cancelFlowRunCommand(world.context, control(world, flowRunId));
	}
}

async function reportAgentPauseFailure(world: AsyncKeepWorld, flowRunId: string, error: unknown, drainFailures: unknown[]) {
	console.error("agent_wait_adjacent_failure", inspect({
		error,
		drainFailures,
		drainErrorMessages: drainFailures.map((failure) => failure instanceof AggregateError
			? failure.errors.map((error) => ({ name: error?.name, message: error?.message, text: String(error), code: error?.code }))
			: String(failure)),
		flow: { flowRunId: flowRunId, status: (await world.flowRun(flowRunId))?.flow_status },
		resources: world.db.session,
		nodes: world.db.sqlite.prepare("SELECT node_run_id, graph_node_id, status, error_json FROM node_runs WHERE flow_run_id=?").all(flowRunId),
		turns: world.db.sqlite.prepare("SELECT turn_id, actor_id, parent_turn_id, node_run_id, status FROM turns").all(),
		operations: world.db.sqlite.prepare("SELECT * FROM operations").all(),
		spawns: world.db.sqlite.prepare("SELECT * FROM agent_spawns").all(),
	}, { depth: null }));
}

describe("Flow Pause over an AINode foreground Agent wait", () => {
	it("holds a child model reply containing a real shell call until Continue and executes that call exactly once", async () => {
		await withAsyncKeepWorld({
			tag: "flow-pause-child-pending-shell",
			script: (call) => {
				if (call.actorId === "actor_captain") return { text: "NOTED" };
				if (call.request.provenance?.node_run_id) return call.turnRequest === 1
					? { tools: [agentTool("spawn_pending_shell_child", "tool:agent.spawn", { prompt: "Run a foreground shell and report its result.", mode: "foreground", target: { kind: "new" } })] }
					: { tools: [agentTool("complete_pending_shell_node", "tool:ai_node.complete", { text: "NODE-DONE-AFTER-PENDING-SHELL" })] };
				return call.turnRequest === 1
					? { tools: [agentTool("pending_shell", "tool:shell.exec", {
						command: "printf 'X-%s\\n' $((40+2)) >> pending_shell.executions; cat pending_shell.executions",
					})] }
					: { text: "CHILD-RESULT-AFTER-PENDING-SHELL" };
			},
		}, async (world) => {
			const held = world.model.holdRequest(isChildRequest);
			const flowRunId = await startAgentFlow(world);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			const outputPath = join(world.db.session.project_root, "pending_shell.executions");
			const drainFailures: unknown[] = [];
			try {
				const child = await held.entered;
				const parent = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const nodeRunId = parent.request.provenance!.node_run_id!;
				const childConversationId = child.request.provenance!.conversation_id!;
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "waiting_agent", "the node waits for the held child model call");
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				expect(existsSync(outputPath)).toBe(false);
				held.release();
				await waitForAgentFlow(world, flowRunId, "paused", "the tool-containing reply lets the Flow pause without running its command");
				await world.waitForAgentsIdle();
				expect(existsSync(outputPath)).toBe(false);
				expect((await world.tools(childConversationId)).filter((tool) => tool.tool_id === "tool:shell.exec")).toEqual([]);
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				for (const call of [parent, child]) {
					expect((await world.turns(call.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === call.turnId)?.status).toBe("paused");
					expect(world.model.requests.filter((request) => request.turnId === call.turnId)).toHaveLength(1);
				}
				console.info("pending_shell_pause_resource", JSON.stringify({ ...world.db.session, flowRunId: flowRunId, childTurnId: child.turnId }));

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await waitForAgentFlow(world, flowRunId, "succeeded", "Continue executes the pending shell once and passes its result up");
				expect(readFileSync(outputPath, "utf8")).toBe("X-42\n");
				const tools = (await world.tools(childConversationId)).filter((tool) => tool.tool_id === "tool:shell.exec");
				// Both call and result items expose the same invocation in the conversation page.
				expect(new Set(tools.map((tool) => tool.tool_invocation_id)).size).toBe(1);
				expect(tools.every((tool) => tool.outcome === "success")).toBe(true);
				expect(world.db.sqlite.prepare("SELECT COUNT(*) AS count FROM tool_invocations WHERE tool_id='tool:shell.exec'").get())
					.toEqual({ count: 1 });
				const childRequests = world.model.requests.filter((call) => call.turnId === child.turnId);
				expect(childRequests).toHaveLength(2);
				const result = childRequests[1]!.request.input.find((item) => item.tool_result?.toolCallId === "pending_shell");
				expect(result?.tool_result).toMatchObject({ toolCallId: "pending_shell", ok: true });
				expect(result?.text).toContain("X-42");
				const parentRequests = world.model.requests.filter((call) => call.turnId === parent.turnId);
				expect(parentRequests).toHaveLength(2);
				const childResult = parentRequests[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_pending_shell_child");
				expect(childResult?.tool_result).toMatchObject({ toolCallId: "spawn_pending_shell_child", ok: true });
				expect(childResult?.text).toContain("CHILD-RESULT-AFTER-PENDING-SHELL");
				for (const call of [parent, child]) expect((await world.turns(call.request.provenance!.conversation_id!))
					.find((turn) => turn.turn_id === call.turnId)?.status).toBe("completed");
				expect((await world.flowRun(flowRunId))?.nodes.filter((node) => node.graph_node_id === "worker"))
					.toMatchObject([{ node_run_id: nodeRunId, status: "succeeded" }]);
			} catch (error) {
				await reportAgentPauseFailure(world, flowRunId, error, drainFailures);
				throw error;
			} finally { held.release(); await stopAgentFlow(world, flowRunId); await running; }
		});
	});

	it("pauses its foreground child with the node and Continue finishes the same Turns with the child result", async () => {
		await withAsyncKeepWorld({
			tag: "flow-pause-ai-agent-wait",
			script: (call) => {
				if (!call.request.provenance?.node_run_id) return { text: "CHILD-RESULT-42" };
				return call.turnRequest === 1
					? { tools: [{
						tool_call_id: "spawn_child",
						tool_id: "tool:agent.spawn",
						arguments_json: { prompt: "Return CHILD-RESULT-42.", mode: "foreground", target: { kind: "new" } },
					}] }
					: { tools: [{
						tool_call_id: "complete_node",
						tool_id: "tool:ai_node.complete",
						arguments_json: { text: "NODE-DONE-WITH-CHILD" },
					}] };
			},
		}, async (world) => {
			const held = world.model.holdRequest((call) =>
				!call.request.provenance?.node_run_id && call.actorId !== "actor_captain");
			const draft = createGraphFixtureBuilder().start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "Delegate a foreground task, then complete." })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			const saved = await world.saveGraph(draft);
			const started = await world.context.flowRunService.startGraphVersionRun({
				...saved,
				clientCommandId: world.ids.next("run"),
				requestedBy: { actorId: "actor_captain" },
			});
			if (!started.flowRunId) throw new Error(JSON.stringify(started));
			const flowRunId = started.flowRunId;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			let childDrainFailure: unknown;
			try {
				await until(() => world.model.requests.some((call) =>
					!call.request.provenance?.node_run_id && call.actorId !== "actor_captain"), "the actual foreground child model request starts");
				const child = await held.entered;
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const conversationId = first.request.provenance!.conversation_id!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				const childConversationId = child.request.provenance!.conversation_id!;
				// The held child already has an active drain. Observe that same Promise
				// before Pause so its original error survives the Flow's error summary.
				void world.context.agentRuntime!.drainTurn(child.turnId!).catch((error) => {
					childDrainFailure = error;
				});
				await until(async () => (await world.flowRun(flowRunId))?.nodes.some((node) =>
					node.node_run_id === nodeRunId && node.status === "waiting_agent") === true, "the node waits for its foreground Agent");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_agent");
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status)
					.toBe("waiting_agent");
				const spawn = (await world.tools(conversationId)).find((tool) => tool.tool_id === "tool:agent.spawn")!;
				expect(spawn.operation_status).toBe("running");
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId)))
					.toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");

				held.release();
				await until(async () => {
					const page = await world.flowRun(flowRunId);
					expect(["failed", "cancelled", "interrupted"], "Pause must retain the live Flow")
						.not.toContain(page?.flow_status);
					return page?.flow_status === "paused";
				}, "the Flow pauses with its foreground child");
				await until(async () => (await world.turns(childConversationId)).some((turn) =>
					turn.turn_id === child.turnId && turn.status === "paused"), "the foreground child pauses with the node");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status)
					.toBe("paused");
				expect((await world.tools(conversationId)).find((tool) =>
					tool.tool_invocation_id === spawn.tool_invocation_id)?.outcome).not.toBe("success");
				expect(world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId))
					.toHaveLength(1);

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId)))
					.toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded",
					"Continue completes the same node after the foreground Agent wait");
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === child.turnId)?.status)
					.toBe("completed");
				expect((await world.tools(conversationId)).find((tool) =>
					tool.tool_invocation_id === spawn.tool_invocation_id)?.outcome).toBe("success");
				const done = await world.flowRun(flowRunId);
				expect(done?.nodes.filter((node) => node.graph_node_id === "worker").map((node) =>
					[node.node_run_id, node.status])).toEqual([[nodeRunId, "succeeded"]]);
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status)
					.toBe("completed");
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				expect(next[1]!.turnId).toBe(first.turnId);
				const result = next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_child");
				expect(result?.tool_result).toMatchObject({ toolCallId: "spawn_child", ok: true });
				expect(result?.text).toContain("CHILD-RESULT-42");
				expect(world.model.requests.filter((call) => call.turnId === child.turnId)).toHaveLength(1);
			} catch (error) {
				console.error("agent_wait_pause_failure", inspect({
					error,
					childDrainFailure,
					agentDrainErrorMessages: childDrainFailure instanceof AggregateError
						? childDrainFailure.errors.map((error) => ({
							name: error?.name, message: error?.message, text: String(error), code: error?.code,
						})) : undefined,
					firstAgentDrainError: childDrainFailure instanceof AggregateError
						? childDrainFailure.errors[0] : childDrainFailure,
					flow: { flowRunId: flowRunId, status: (await world.flowRun(flowRunId))?.flow_status },
					resources: world.db.session,
					nodes: world.db.sqlite.prepare("SELECT node_run_id, graph_node_id, status, error_json FROM node_runs WHERE flow_run_id=?").all(flowRunId),
					turns: world.db.sqlite.prepare("SELECT turn_id, parent_turn_id, node_run_id, status FROM turns").all(),
					turnEvents: world.db.sqlite.prepare("SELECT event_seq, event_type, subject_id, payload_json FROM events WHERE subject_kind='turn' ORDER BY event_seq").all(),
					spawns: world.db.sqlite.prepare("SELECT spawn.agent_spawn_id, spawn.child_turn_id, spawn.mode, operation.operation_status, operation.outcome, tool.error_json FROM agent_spawns spawn JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id").all(),
				}, { depth: null }));
				throw error;
			} finally {
				held.release();
				const page = await world.flowRun(flowRunId);
				if (page && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) {
					await cancelFlowRunCommand(world.context, control(world, flowRunId));
				}
				await running;
			}
		}).catch((error) => {
			console.error("agent_wait_harness_failure", inspect(error, { depth: null }));
			throw error;
		});
	});

	it("pauses a foreground child waiting on its own shell and Continue passes the shell and child results through the same Turns", async () => {
		await withAsyncKeepWorld({
			tag: "flow-pause-ai-child-shell",
			script: (call) => {
				if (call.actorId === "actor_captain") return { text: "NOTED" };
				if (call.request.provenance?.node_run_id) return call.turnRequest === 1
					? { tools: [agentTool("spawn_shell_child", "tool:agent.spawn", { prompt: "Run a foreground shell, then report.", mode: "foreground", target: { kind: "new" } })] }
					: { tools: [agentTool("complete_shell_node", "tool:ai_node.complete", { text: "NODE-DONE-AFTER-CHILD-SHELL" })] };
				return call.turnRequest === 1
					? { tools: [agentTool("child_shell", "tool:shell.exec", {
						command: "echo $$ > child_shell.pid; while [ ! -f child_shell.release ]; do sleep 0.02; done; printf 'CHILD-SHELL-RESULT-%s' $((40+2))",
					})] }
					: { text: "CHILD-RESULT-FROM-SHELL-42" };
			},
		}, async (world) => {
			const flowRunId = await startAgentFlow(world);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			const releasePath = join(world.db.session.project_root, "child_shell.release");
			const pidPath = join(world.db.session.project_root, "child_shell.pid");
			const drainFailures: unknown[] = [];
			try {
				await until(() => existsSync(pidPath), "the child's real foreground shell starts");
				const pid = Number(readFileSync(pidPath, "utf8").trim());
				expect(keepPidAlive(pid)).toBe(true);
				console.info("agent_wait_shell_resource", JSON.stringify({ ...world.db.session, flowRunId: flowRunId, pid }));
				const parent = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const child = world.model.requests.find(isChildRequest)!;
				const parentConversationId = parent.request.provenance!.conversation_id!;
				const childConversationId = child.request.provenance!.conversation_id!;
				const nodeRunId = parent.request.provenance!.node_run_id!;
				expect(world.db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(child.turnId!))
					.toEqual({ parent_turn_id: parent.turnId });
				void world.context.agentRuntime!.drainTurn(child.turnId!).catch((error) => drainFailures.push(error));
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "waiting_agent",
					"the node waits for its child while the child waits for the shell");
				expect((await world.turns(childConversationId)).find((turn) => turn.turn_id === child.turnId)?.status).toBe("waiting_tool");
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				writeFileSync(releasePath, "release");
				await until(() => !keepPidAlive(pid), "the child's shell exits naturally");
				await until(async () => (await world.tools(childConversationId)).some((tool) =>
					tool.tool_id === "tool:shell.exec" && tool.outcome === "success"), "the child shell's real result is durable");
				await waitForAgentFlow(world, flowRunId, "paused", "the Flow pauses after its child's foreground shell");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				for (const call of [parent, child]) {
					expect((await world.turns(call.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === call.turnId)?.status).toBe("paused");
					expect(world.model.requests.filter((request) => request.turnId === call.turnId)).toHaveLength(1);
				}

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await waitForAgentFlow(world, flowRunId, "succeeded", "Continue completes the child shell handoff and the node");
				for (const call of [parent, child]) {
					expect((await world.turns(call.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === call.turnId)?.status).toBe("completed");
				}
				expect((await world.flowRun(flowRunId))?.nodes.filter((node) => node.graph_node_id === "worker").map((node) =>
					[node.node_run_id, node.status])).toEqual([[nodeRunId, "succeeded"]]);
				const childRequests = world.model.requests.filter((call) => call.turnId === child.turnId);
				expect(childRequests).toHaveLength(2);
				const shellResult = childRequests[1]!.request.input.find((item) => item.tool_result?.toolCallId === "child_shell");
				expect(shellResult?.tool_result).toMatchObject({ toolCallId: "child_shell", ok: true });
				expect(shellResult?.text).toContain("CHILD-SHELL-RESULT-42");
				const parentRequests = world.model.requests.filter((call) => call.turnId === parent.turnId);
				expect(parentRequests).toHaveLength(2);
				const childResult = parentRequests[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_shell_child");
				expect(childResult?.tool_result).toMatchObject({ toolCallId: "spawn_shell_child", ok: true });
				expect(childResult?.text).toContain("CHILD-RESULT-FROM-SHELL-42");
			} catch (error) {
				await reportAgentPauseFailure(world, flowRunId, error, drainFailures);
				throw error;
			} finally {
				writeFileSync(releasePath, "release");
				await stopAgentFlow(world, flowRunId);
				await running;
				if (existsSync(pidPath)) {
					const pid = Number(readFileSync(pidPath, "utf8").trim());
					await until(() => !keepPidAlive(pid), "the case-owned child shell is gone");
				}
			}
		});
	});

	it("pauses a parent, child and grandchild and Continue hands each result to the next actual request", async () => {
		let childActorId: string | undefined;
		await withAsyncKeepWorld({
			tag: "flow-pause-ai-grandchild",
			// Nimblings cannot spawn; a Teammate owns this delegating middle Turn.
			teammates: [teammateDefinition("pause-middle", "Delegate a foreground grandchild, then report.")],
			script: (call) => {
				if (call.actorId === "actor_captain") return { text: "NOTED" };
				if (call.request.provenance?.node_run_id) return call.turnRequest === 1
					? { tools: [agentTool("spawn_middle", "tool:agent.spawn", { prompt: "Delegate a foreground grandchild, then report.", mode: "foreground", target: { kind: "teammate", teammate_id: "pause-middle" } })] }
					: { tools: [agentTool("complete_nested_node", "tool:ai_node.complete", { text: "NODE-DONE-AFTER-GRANDCHILD" })] };
				childActorId ??= call.actorId;
				if (call.actorId === childActorId) return call.turnRequest === 1
					? { tools: [agentTool("spawn_leaf", "tool:agent.spawn", { prompt: "Return GRANDCHILD-RESULT-42.", mode: "foreground", target: { kind: "new" } })] }
					: { text: "CHILD-RESULT-WITH-GRANDCHILD-42" };
				return { text: "GRANDCHILD-RESULT-42" };
			},
		}, async (world) => {
			const isGrandchild = (call: KeepRequest) => childActorId !== undefined && isChildRequest(call) && call.actorId !== childActorId;
			const held = world.model.holdRequest(isGrandchild);
			const flowRunId = await startAgentFlow(world, ["pause-middle"]);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			const drainFailures: unknown[] = [];
			try {
				await until(async () => {
					expect(["succeeded", "failed", "cancelled", "interrupted"]).not.toContain((await world.flowRun(flowRunId))?.flow_status);
					return world.model.requests.some(isGrandchild);
				}, "the real grandchild model request starts");
				const grandchild = await held.entered;
				const child = world.model.requests.find((call) => call.actorId === childActorId)!;
				const parent = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const nodeRunId = parent.request.provenance!.node_run_id!;
				expect(world.db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(child.turnId!))
					.toEqual({ parent_turn_id: parent.turnId });
				expect(world.db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(grandchild.turnId!))
					.toEqual({ parent_turn_id: child.turnId });
				console.info("agent_wait_nested_resource", JSON.stringify({ ...world.db.session, flowRunId: flowRunId, turns: [parent.turnId, child.turnId, grandchild.turnId] }));
				for (const call of [child, grandchild]) {
					void world.context.agentRuntime!.drainTurn(call.turnId!).catch((error) => drainFailures.push(error));
				}
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "waiting_agent", "the node waits for its child and grandchild");
				expect((await world.turns(child.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === child.turnId)?.status).toBe("waiting_agent");
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				held.release();
				await waitForAgentFlow(world, flowRunId, "paused", "the Flow pauses all three Agent generations");
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker"))
					.toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				for (const call of [parent, child, grandchild]) {
					expect((await world.turns(call.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === call.turnId)?.status).toBe("paused");
					expect(world.model.requests.filter((request) => request.turnId === call.turnId)).toHaveLength(1);
				}

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await waitForAgentFlow(world, flowRunId, "succeeded", "Continue completes the grandchild, child and parent in order");
				for (const call of [parent, child, grandchild]) {
					expect((await world.turns(call.request.provenance!.conversation_id!)).find((turn) => turn.turn_id === call.turnId)?.status).toBe("completed");
				}
				expect((await world.flowRun(flowRunId))?.nodes.filter((node) => node.graph_node_id === "worker").map((node) =>
					[node.node_run_id, node.status])).toEqual([[nodeRunId, "succeeded"]]);
				const childRequests = world.model.requests.filter((call) => call.turnId === child.turnId);
				expect(childRequests).toHaveLength(2);
				const grandchildResult = childRequests[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_leaf");
				expect(grandchildResult?.tool_result).toMatchObject({ toolCallId: "spawn_leaf", ok: true });
				expect(grandchildResult?.text).toContain("GRANDCHILD-RESULT-42");
				const parentRequests = world.model.requests.filter((call) => call.turnId === parent.turnId);
				expect(parentRequests).toHaveLength(2);
				const childResult = parentRequests[1]!.request.input.find((item) => item.tool_result?.toolCallId === "spawn_middle");
				expect(childResult?.tool_result).toMatchObject({ toolCallId: "spawn_middle", ok: true });
				expect(childResult?.text).toContain("CHILD-RESULT-WITH-GRANDCHILD-42");
				expect(world.model.requests.filter((call) => call.turnId === grandchild.turnId)).toHaveLength(1);
			} catch (error) {
				await reportAgentPauseFailure(world, flowRunId, error, drainFailures);
				throw error;
			} finally {
				held.release();
				await stopAgentFlow(world, flowRunId);
				await running;
			}
		});
	});
});
