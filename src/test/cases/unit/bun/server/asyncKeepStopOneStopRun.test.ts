import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postAgentSpawnStopRoute, postShellProcessStopRoute, readSessionPage } from "../../../../../server";
import { cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { readSessionBackgroundAgents } from "../../../../../server/sessions/sessionBackgroundAgents";
import type { ModelToolCall } from "../../../../../model";
import { submitCommand } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { keepPidAlive, keepRequestText, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// Table 3.2 A3/A4: real admission, execution and page commands; no SQL assertions or synthetic stop results.
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 10_000, intervalMs: 10 });
const stopBody = (world: AsyncKeepWorld) => ({ client_command_id: world.ids.next("stop"), payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
const command = (name: string) => `echo $$ > ${name}.pid; while [ ! -f ${name}.release ]; do sleep 0.02; done; printf '${name}-RESULT-%s' $((40+2))`;
function toolResultOf(call: KeepRequest | undefined, toolCallId: string) {
	const result = call?.request.input.find((item) => item.tool_result?.toolCallId === toolCallId)?.tool_result;
	if (!result) throw new Error(`No tool result for ${toolCallId}`);
	return result;
}
async function pidOf(world: AsyncKeepWorld, name: string) {
	const path = join(world.db.session.project_root, `${name}.pid`);
	await until(() => existsSync(path), "the owned command starts");
	const pid = Number(readFileSync(path, "utf8").trim());
	expect(keepPidAlive(pid)).toBe(true);
	return pid;
}
const release = (world: AsyncKeepWorld, name: string) => writeFileSync(join(world.db.session.project_root, `${name}.release`), "release");
const stopRun = async (world: AsyncKeepWorld, flowRunId: string) => {
	const page = await world.flowRun(flowRunId);
	if (page && ["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) return;
	const result = await cancelFlowRunCommand(world.context, { flowRunId: flowRunId, clientCommandId: world.ids.next("stop_run"), requestedBy: { actorId: "actor_captain" } });
	expect(result).toMatchObject({ status: "completed" });
	return result;
};
async function startFlow(world: AsyncKeepWorld, draft: Parameters<AsyncKeepWorld["saveGraph"]>[0]) {
	const saved = await world.saveGraph(draft);
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	if (!started.flowRunId) throw new Error(JSON.stringify(started));
	return started.flowRunId;
}
const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "STOP-RUN-QUESTION" }).end("end").edge("in", "start", "ask").edge("out", "ask", "end").build();
const nodeGraph = () => createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
	.aiNode("worker", { context_mode: "fresh", initial_prompt: "NODE-WORK", teammate_ref: { teammateId: "reviewer" } }).end("end")
	.edge("in", "start", "worker").edge("out", "worker", "end").build();

describe("async keep stopping one resource and stopping a Run", () => {
	it("async keep A3/R4: a foreground spawn cannot be stopped through the background Agent page command", async () => {
		await withAsyncKeepWorld({ tag: "a3-foreground-refusal", script: (call) => call.actorId !== "actor_captain" ? { text: "CHILD-ANSWER" } : call.index === 0 ? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "FOREGROUND-TASK" })] } : { text: "DONE" } }, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId !== "actor_captain");
			const original = world.sendCaptain("SPAWN FOREGROUND");
			try {
				const child = await held.entered;
				const spawn = (await world.tools()).find((row) => row.tool_id === "tool:agent.spawn")!;
				expect(await postAgentSpawnStopRoute(world.context, { sessionId: world.context.sessionId, agentSpawnId: spawn.tool_invocation_id }, stopBody(world))).toMatchObject({ body: { status: "failed", error: { code: "agent_stop_requires_background" } } });
				expect((await world.turns(child.request.provenance!.conversation_id!))[0]!.status).toBe("running");
				held.release(); await original;
				expect((await world.turns())[0]!.status).toBe("completed");
			} finally { held.release(); await original; }
		});
	});

	it("async keep A3/R4: the Agent page refuses to stop a foreground child owned by a graph node", async () => {
		await withAsyncKeepWorld({ tag: "a3-node-spawn-refusal", script: (call) => {
			if (call.request.provenance?.node_run_id) return call.turnRequest === 1
				? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "NODE-CHILD-TASK" })] }
				: { tools: [tool("complete", "tool:ai_node.complete", { text: "NODE-DONE" })] };
			return { text: "CHILD-ANSWER" };
		} }, async (world) => {
			const held = world.model.holdRequest((call) => !call.request.provenance?.node_run_id && call.actorId !== "actor_captain");
			const draft = createGraphFixtureBuilder().start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "NODE-SPAWN" }).end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			const flowRunId = await startFlow(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const child = await held.entered;
				const node = world.model.requests.find((call) => call.request.provenance?.node_run_id)!;
				const spawn = (await world.tools(node.request.provenance!.conversation_id!)).find((row) => row.tool_id === "tool:agent.spawn")!;
				expect(await postAgentSpawnStopRoute(world.context, { sessionId: world.context.sessionId, agentSpawnId: spawn.tool_invocation_id }, stopBody(world))).toMatchObject({ body: { status: "failed", error: { code: "agent_stop_forbidden" } } });
				expect((await world.turns(child.request.provenance!.conversation_id!))[0]?.status).toBe("running");
				held.release(); await running;
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("succeeded");
			} finally { held.release(); await stopRun(world, flowRunId); await running; }
		});
	});

	it("async keep A3/R5, A3/R13: stopping a background Teammate cancels its task and real command and tells its caller once", async () => {
		await withAsyncKeepWorld({ tag: "a3-background-teammate", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => {
			if (call.actorId !== "actor_captain") return call.turnRequest === 1 ? { tools: [tool("child_shell", "tool:shell.exec", { command: command("child"), mode: "background" })] } : { text: "LATE CHILD" };
			return call.index === 0 ? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "BACKGROUND-TASK", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } })] } : { text: "NOTED" };
		} }, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId !== "actor_captain" && call.turnRequest === 2);
			const original = world.sendCaptain("SPAWN BACKGROUND");
			try {
				const child = await held.entered;
				const pid = await pidOf(world, "child");
				await original;
				const spawn = (await world.tools()).find((row) => row.tool_id === "tool:agent.spawn")!;
				expect(await postAgentSpawnStopRoute(world.context, { sessionId: world.context.sessionId, agentSpawnId: spawn.tool_invocation_id }, stopBody(world))).toMatchObject({ body: { status: "completed" } });
				await until(() => !keepPidAlive(pid), "the child's command really exits");
				expect((await world.turns(child.request.provenance!.conversation_id!))[0]!.status).toBe("cancelled");
				expect((await readSessionBackgroundAgents(world.context)).find((entry) => entry.agent_spawn_id === spawn.tool_invocation_id)).toMatchObject({ state: "cancelled", stopped_by: { kind: "user" } });
				held.release(); await world.waitForAgentsIdle();
				await until(async () => (await world.items()).some((item) => item.runtime_notice?.kind === "agent_spawn_result" && item.runtime_notice.agent_spawn_id === spawn.tool_invocation_id), "the stopped child's notice reaches its caller");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const notices = (await world.items()).filter((item) => item.runtime_notice?.kind === "agent_spawn_result" && item.runtime_notice.agent_spawn_id === spawn.tool_invocation_id);
				expect(notices).toHaveLength(1);
				expect(notices[0]!.runtime_notice).toMatchObject({ child_turn_id: child.turnId, child_status: "cancelled" });
				expect(world.model.requests.some((call) => call.actorId === "actor_captain" && call.request.input.some((item) => item.provenance?.ref === notices[0]!.item_id))).toBe(true);
			} finally { held.release(); release(world, "child"); await original; }
		});
	});

	it("async keep A3/R7, A3/R13: stopping a background Shell ends its actual PID and tells its launching conversation once", async () => {
		await withAsyncKeepWorld({ tag: "a3-shell", script: (call) => call.index === 0 ? { tools: [tool("shell", "tool:shell.exec", { command: command("background"), mode: "background" })] } : { text: "NOTED" } }, async (world) => {
			try {
				await world.sendCaptain("START COMMAND");
				const pid = await pidOf(world, "background");
				const shell = (await world.tools()).find((row) => row.tool_id === "tool:shell.exec")!;
				expect(await postShellProcessStopRoute(world.context, { sessionId: world.context.sessionId, operationId: shell.tool_invocation_id }, stopBody(world))).toMatchObject({ body: { status: "completed" } });
				await until(() => !keepPidAlive(pid), "the stopped background PID exits");
				await until(async () => (await world.items()).some((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shell.tool_invocation_id)), "this command's stop notice reaches Captain");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				// The notice may already have left before Stop recorded confirmation; the next legal request must update it.
				await world.sendCaptain("REPORT CONFIRMED STOP"); await world.waitForCaptainIdle();
				const page = await world.processes();
				expect(page.status).toBe("ok");
				if (page.status !== "ok") throw new Error("Processes page is unavailable");
				expect(page.processes.find((entry) => entry.operation_id === shell.tool_invocation_id)).toMatchObject({ state: "stopped", can_stop: false, stopped_by: { kind: "user" } });
				const notices = (await world.items()).filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shell.tool_invocation_id));
				expect(notices).toHaveLength(1);
				const noticeInput = world.model.requests.flatMap((call) => call.request.input).find((item) => item.provenance?.ref === notices[0]!.item_id);
				expect(noticeInput?.text).toContain("[Runtime notice, not a user message]");
				expect(world.model.requests.some(call => keepRequestText(call).includes("Its end after the stop was confirmed."))).toBe(true);
			} finally { release(world, "background"); }
		});
	});

	it.each([false, true])("async keep A3/R9, A3/R13: cancelling a reminder after it fired=%s returns the actual result without a new cancellation notice", async (fired) => {
		let reminderId = "";
		let cancelNext = false;
		await withAsyncKeepWorld({ tag: `a3-reminder-${fired}`, script: (call) => {
			if (call.index === 0) return { tools: [tool("set", "tool:captain.reminder_set", { delay_seconds: 120, note: "CANCEL-REMINDER" })] };
			if (cancelNext && call.turnRequest === 1) { cancelNext = false; return { tools: [tool("cancel", "tool:captain.reminder_cancel", { reminder_id: reminderId })] }; }
			return { text: "DONE" };
		} }, async (world) => {
			await world.sendCaptain("SET REMINDER");
			reminderId = (await world.tools()).find((row) => row.reminder)!.reminder!.reminder_id;
			if (fired) {
				world.clock.advanceBy(121_000); checkCaptainReminders(world.context);
				await until(async () => (await world.turns()).length === 2 && (await world.turns())[1]!.status === "completed", "the due reminder is delivered");
			}
			cancelNext = true; await world.sendCaptain("CANCEL IT");
			const response = world.model.requests.at(-1)!;
			expect(toolResultOf(response, "cancel")).toMatchObject({ ok: true, structured: { status: fired ? "already_fired" : "cancelled", reminder_id: reminderId } });
			expect((await world.tools()).find((row) => row.reminder?.reminder_id === reminderId)?.reminder?.state).toBe(fired ? "delivered" : "cancelled");
			world.clock.advanceBy(121_000); checkCaptainReminders(world.context); await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
			const notices = (await world.items()).filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.reminders.some((entry) => entry.reminder_id === reminderId));
			expect(notices).toHaveLength(fired ? 1 : 0);
		});
	});

	it.each([false, true])("async keep A4/R1, A4/R11: Stop Run with Captain waiting=%s returns cancelled and cancels the pending questionnaire", async (waiting) => {
		let saved!: Awaited<ReturnType<AsyncKeepWorld["saveGraph"]>>;
		await withAsyncKeepWorld({ tag: `a4-captain-wait-${waiting}`, script: (call) => waiting && call.index === 0 ? { tools: [tool("run", "tool:graph.run", { graph_id: saved.graphId, graph_version_id: saved.graphVersionId })] } : { text: "FLOW-END-NOTED" } }, async (world) => {
			saved = await world.saveGraph(inputGraph());
			let sending: ReturnType<AsyncKeepWorld["sendCaptain"]> | undefined;
			let flowRunId: string | undefined;
			try {
				if (waiting) {
					sending = world.sendCaptain("RUN AND WAIT");
					await until(async () => (await readSessionPage(world.context)).active_flow_run_ids.length === 1, "Captain's graph call is admitted");
					flowRunId = (await readSessionPage(world.context)).active_flow_run_ids[0]!;
				} else flowRunId = await startFlow(world, inputGraph());
				await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
				await until(async () => (await world.flowRun(flowRunId!))?.flow_status === "waiting_input", "the InputNode waits");
				expect((await world.conversation()).pending_input_requests).toHaveLength(1);
				expect(await stopRun(world, flowRunId)).toMatchObject({ status: "completed" });
				if (sending) await sending;
				await until(async () => (await world.turns()).some((turn) => turn.status === "completed"), "Captain receives the end");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("cancelled");
				expect((await world.conversation()).pending_input_requests).toEqual([]);
				const notices = (await world.items()).filter((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId);
				expect(notices).toHaveLength(waiting ? 0 : 1);
				if (!waiting) expect(world.model.requests.some((call) => call.request.input.some((item) => item.provenance?.ref === notices[0]!.item_id && item.text.includes("has ended: cancelled.")))).toBe(true);
				if (waiting) {
					expect(toolResultOf(world.model.requests.find((call) => call.actorId === "actor_captain" && call.turnRequest === 2), "run")).toMatchObject({ ok: false, structured: { execution_phase: "terminal", status: "cancelled", flow_run_id: flowRunId } });
					// A second delivery can share the waiting Turn: inspect the actual input Items, not only notice Turns.
					expect(world.model.requests.flatMap((call) => call.request.input).filter((item) => item.text.startsWith(`[Runtime notice, not a user message] FlowRun ${flowRunId} `))).toEqual([]);
				}
			} finally { if (flowRunId) await stopRun(world, flowRunId); else await world.closeComponents(); await sending; }
		});
	});

	it("async keep A4/R3, A4/R12: Stop Run cancels the node Turn and preserves its queued Teammate message as direct chat", async () => {
		await withAsyncKeepWorld({ tag: "a4-node-message", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => call.request.provenance?.node_run_id ? { tools: [tool("complete", "tool:ai_node.complete", { text: "OBSOLETE NODE RESULT" })] } : { text: "DIRECT-CHAT-ANSWER" } }, async (world) => {
			const held = world.model.holdRequest((call) => Boolean(call.request.provenance?.node_run_id));
			const flowRunId = await startFlow(world, nodeGraph());
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const node = await held.entered;
				// Exercise a queued user command. The Teammate message HTTP route would Guide this live node instead.
				expect(submitCommand(world.db, { command_type: "ainode.send_message", conversation_id: node.request.provenance!.conversation_id!, client_command_id: "a4_queued_direct", input: { text: "QUEUED-DIRECT-MESSAGE" }, now: world.now() }).kind).toBe("accepted");
				await stopRun(world, flowRunId);
				held.release(); await running;
				// No explicit drain: the runtime itself must turn the queued message into a direct chat Turn and run it.
				const conversationId = node.request.provenance!.conversation_id!;
				await until(async () => (await world.turns(conversationId)).some((turn) => turn.node_run_id === undefined && turn.status === "completed"), "the queued message's direct chat Turn completes");
				await world.waitForAgentsIdle();
				const turns = await world.turns(conversationId);
				expect(turns[0]).toMatchObject({ turn_id: node.turnId, status: "cancelled" });
				expect(turns.map((turn) => ({ status: turn.status, node: turn.node_run_id }))).toEqual([{ status: "cancelled", node: node.request.provenance!.node_run_id }, { status: "completed", node: undefined }]);
				expect(turns.at(-1)?.node_run_id).toBeUndefined();
				expect(turns.at(-1)?.input_item?.body).toMatchObject({ kind: "text", text: "QUEUED-DIRECT-MESSAGE" });
				const directOutputs = (await world.items(node.request.provenance!.conversation_id!)).filter((item) => item.producer_turn_id === turns.at(-1)!.turn_id && item.item_kind === "assistant_output");
				expect(directOutputs.some((item) => item.body.kind === "text" && item.body.text === "DIRECT-CHAT-ANSWER")).toBe(true);
				expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "worker")?.status).toBe("cancelled");
			} finally { held.release(); await stopRun(world, flowRunId); await running; }
		});
	});

	it.each(["AINode", "ShellNode"] as const)("async keep A4/R6, A4/R8: Stop Run cancels the running %s command and its actual PID exits", async (kind) => {
		await withAsyncKeepWorld({ tag: `a4-node-shell-${kind}`, script: (call) => call.request.provenance?.node_run_id ? { tools: [tool("shell", "tool:shell.exec", { command: command("node") })] } : { text: "NOTED" } }, async (world) => {
			const builder = createGraphFixtureBuilder().start("start");
			const draft = (kind === "AINode" ? builder.aiNode("worker", { context_mode: "fresh", initial_prompt: "RUN SHELL" }) : builder.shellNode("worker", { command: command("node") }))
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			const flowRunId = await startFlow(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const pid = await pidOf(world, "node");
				await stopRun(world, flowRunId);
				await until(() => !keepPidAlive(pid), "the node command is physically stopped");
				await running;
				expect((await world.flowRun(flowRunId))?.nodes.find((node) => node.graph_node_id === "worker")?.status).toBe("cancelled");
				if (kind === "AINode") {
					const conversation = world.model.requests.find((call) => call.request.provenance?.node_run_id)!.request.provenance!.conversation_id!;
					expect((await world.tools(conversation)).find((row) => row.tool_id === "tool:shell.exec")?.outcome).toBe("cancelled");
				}
			} finally { release(world, "node"); await stopRun(world, flowRunId); await running; }
		});
	});
});
