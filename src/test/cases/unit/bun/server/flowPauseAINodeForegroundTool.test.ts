import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postConversationPauseRoute, submitAINodeMessageCommand, readSessionPage } from "../../../../../server";
import { answerInputRequestCommand, pauseFlowRunCommand, resumeFlowRunCommand, cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { readConversationRoomSync } from "../../../../../storage";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { keepPidAlive, withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// Flow Pause while an AINode's Turn waits on a real foreground shell.exec:
// once the command ends naturally the Flow must settle to `paused`, and Continue
// must finish the same node with the command's result in the next model request.
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 10_000, intervalMs: 10 });
const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const command = (name: string) => `echo $$ > ${name}.pid; while [ ! -f ${name}.release ]; do sleep 0.02; done; printf '${name}-RESULT-%s' $((40+2))`;
const release = (world: AsyncKeepWorld, name: string) => writeFileSync(join(world.db.session.project_root, `${name}.release`), "release");
async function pidOf(world: AsyncKeepWorld, name: string) {
	const path = join(world.db.session.project_root, `${name}.pid`);
	await until(() => existsSync(path), "the node's real command starts");
	return Number(readFileSync(path, "utf8").trim());
}
const workerDraft = () => createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
	.aiNode("worker", { context_mode: "fresh", initial_prompt: "RUN SHELL", teammate_ref: { teammateId: "reviewer" } }).end("end")
	.edge("in", "start", "worker").edge("out", "worker", "end").build();
const shellThenComplete = (name: string) => (call: { request: { provenance?: { node_run_id?: string } }; turnRequest: number }) => {
	if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
	if (call.turnRequest === 1) return { tools: [tool("shell", "tool:shell.exec", { command: command(name) })] };
	return { tools: [tool("complete", "tool:ai_node.complete", { text: "NODE-DONE" })] };
};
async function startWorker(world: AsyncKeepWorld) {
	const saved = await world.saveGraph(workerDraft());
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	return started.flowRunId!;
}
async function stopRun(world: AsyncKeepWorld, flowRunId: string) {
	const page = await world.flowRun(flowRunId);
	if (page && ["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) return;
	await cancelFlowRunCommand(world.context, control(world, flowRunId));
}

describe("Flow Pause over an AINode foreground command", () => {
	it("settles to paused after the command ends and Continue finishes the same node with the command result", async () => {
		await withAsyncKeepWorld({ tag: "flow-pause-ai-foreground", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => {
			if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
			if (call.turnRequest === 1) return { tools: [tool("shell", "tool:shell.exec", { command: command("pause_ai") })] };
			return { tools: [tool("complete", "tool:ai_node.complete", { text: "NODE-DONE" })] };
		} }, async (world) => {
			const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "RUN SHELL", teammate_ref: { teammateId: "reviewer" } }).end("end")
				.edge("in", "start", "worker").edge("out", "worker", "end").build();
			const saved = await world.saveGraph(draft);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			const flowRunId = started.flowRunId!;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const pid = await pidOf(world, "pause_ai");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_tool");
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const conversationId = first.request.provenance!.conversation_id!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				release(world, "pause_ai");
				await until(() => !keepPidAlive(pid), "the command exits naturally");
				await until(async () => (await world.tools(conversationId)).some((row) => row.tool_id === "tool:shell.exec" && row.outcome === "success"), "the command publishes its natural result");

				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the Flow settles to paused after the foreground command ends");
				const paused = await world.flowRun(flowRunId);
				expect(paused?.nodes.find((row) => row.graph_node_id === "worker")).toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status).toBe("paused");
				expect(world.model.requests.filter((call) => call.request.provenance?.graph_node_id === "worker")).toHaveLength(1);

				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Continue finishes the paused node");
				const done = await world.flowRun(flowRunId);
				const workerNodes = done?.nodes.filter((row) => row.graph_node_id === "worker") ?? [];
				expect(workerNodes.map((row) => [row.node_run_id, row.status])).toEqual([[nodeRunId, "succeeded"]]);
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status).toBe("completed");
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				expect(next[1]!.turnId).toBe(first.turnId);
				const result = next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "shell");
				expect(result?.text).toContain("pause_ai-RESULT-42");
			} finally { release(world, "pause_ai"); await stopRun(world, flowRunId); await running; }
		});
	});

	it("Interrupt stops the foreground command and the next reply finishes the same open node in a new Turn", async () => {
		await withAsyncKeepWorld({ tag: "flow-pause-ai-interrupt", teammates: [teammateDefinition("reviewer", "Reviewer")], script: call => call.index === 0 ? shellThenComplete("interrupt_ai")(call) : { tools: [tool("complete", "tool:ai_node.complete", { text: "NODE-DONE" })] } }, async (world) => {
			const flowRunId = await startWorker(world);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const pid = await pidOf(world, "interrupt_ai");
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const conversationId = first.request.provenance!.conversation_id!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				expect(await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId }, { client_command_id: "interrupt_ai", payload: { expected_turn_id: first.turnId!, requested_by: { actor_id: "actor_captain" } } })).toMatchObject({ body: { status: "completed" } });
				await until(() => !keepPidAlive(pid), "the interrupted command exits");
				await until(async () => (await world.tools(conversationId)).some((row) => row.tool_id === "tool:shell.exec" && row.outcome === "interrupted"), "the interrupted command result settles");
				await until(() => readConversationRoomSync(world.db, conversationId).kind === "waiting_reply", "the interrupted node waits for a new reply");
				expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "worker")).toMatchObject({ node_run_id: nodeRunId, status: "running" });
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status).toBe("interrupted");
				expect(await submitAINodeMessageCommand(world.context, { nodeRunId, messageText: "Finish it.", clientCommandId: "reply_after_interrupt", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "accepted" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Continue finishes the interrupted node");
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				expect(next[1]!.turnId).not.toBe(first.turnId);
				expect(next[1]!.request.input.some((item) => item.tool_result?.toolCallId === "shell")).toBe(true);
			} finally { release(world, "interrupt_ai"); await stopRun(world, flowRunId); await running; }
		});
	});

	it("Session Pause over the same AINode foreground command pauses the Session and Session Continue finishes the node", async () => {
		await withAsyncKeepWorld({ tag: "flow-pause-ai-session", teammates: [teammateDefinition("reviewer", "Reviewer")], script: shellThenComplete("session_ai") }, async (world) => {
			const sessionControl = (action: "pause" | "continue", sequence: number) => postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, { client_command_id: world.ids.next(action), payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } } });
			const sessionStatus = async () => ((await readSessionPage(world.context)) as unknown as { execution_control: { status: string } }).execution_control.status;
			const flowRunId = await startWorker(world);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const pid = await pidOf(world, "session_ai");
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				expect((await sessionControl("pause", 0)).body).toMatchObject({ status: "completed" });
				expect(await sessionStatus()).toBe("pausing");
				release(world, "session_ai");
				await until(() => !keepPidAlive(pid), "the command exits naturally");
				await until(async () => await sessionStatus() === "paused", "the Session settles to paused after the command");
				expect(world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId)).toHaveLength(1);
				expect((await sessionControl("continue", 1)).body).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Session Continue finishes the node");
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				expect(next[1]!.turnId).toBe(first.turnId);
				expect(next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "shell")?.text).toContain("session_ai-RESULT-42");
			} finally { release(world, "session_ai"); await stopRun(world, flowRunId); await running; }
		});
	});

	it("parallel branches, one AINode waiting on its foreground command and one waiting on a question, settle to paused and finish after Continue and the answer", async () => {
		await withAsyncKeepWorld({ tag: "flow-pause-ai-tool-input", teammates: [teammateDefinition("reviewer", "Reviewer")], script: shellThenComplete("tool_input") }, async (world) => {
			const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.typeScriptNode("fork", { code: 'return JSON.stringify({ a: "go", b: "go" });' })
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "RUN SHELL", teammate_ref: { teammateId: "reviewer" } })
				.inputNode("ask", { prompt: "PARALLEL-QUESTION" })
				.typeScriptNode("join", { code: 'return ctx.inputs.a.text + "|" + ctx.inputs.b.text;' }).end("end")
				.edge("s", "start", "fork").edge("fa", "fork", "worker").edge("fb", "fork", "ask")
				.edge("ja", "worker", "join", { input_name: "a" }).edge("jb", "ask", "join", { input_name: "b" }).edge("e", "join", "end").build();
			const saved = await world.saveGraph(draft);
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
			const flowRunId = started.flowRunId!;
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const pid = await pidOf(world, "tool_input");
				await until(async () => (await world.conversation()).pending_input_requests.length === 1, "the question branch waits");
				const question = (await world.conversation()).pending_input_requests[0]!;
				const first = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				release(world, "tool_input");
				await until(() => !keepPidAlive(pid), "the command exits naturally");
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "both waiting branches settle to paused");
				expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "worker")).toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				expect((await world.conversation()).pending_input_requests[0]?.input_request_id).toBe(question.input_request_id);
				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "worker")?.status === "succeeded", "Continue finishes the tool branch");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_input");
				expect(await answerInputRequestCommand(world.context, { inputRequestId: question.input_request_id, answer: { text: "ANSWERED" }, clientCommandId: world.ids.next("answer"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "the answer finishes the question branch and the join");
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				expect(next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "shell")?.text).toContain("tool_input-RESULT-42");
				expect((await world.flowRun(flowRunId))?.node_results.find((row) => row.graph_node_id === "join")?.result_preview.text).toContain("NODE-DONE|ANSWERED");
			} finally { release(world, "tool_input"); await stopRun(world, flowRunId); await running; }
		});
	});

	it("a second Flow Pause in the same live node execution after Continue also settles to paused and Continue finishes the node", async () => {
		await withAsyncKeepWorld({ tag: "flow-pause-ai-repause", teammates: [teammateDefinition("reviewer", "Reviewer")], script: shellThenComplete("repause_ai") }, async (world) => {
			const firstHeld = world.model.holdRequest((call) => call.request.provenance?.graph_node_id === "worker" && call.turnRequest === 1);
			const flowRunId = await startWorker(world);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const first = await firstHeld.entered;
				const conversationId = first.request.provenance!.conversation_id!;
				const nodeRunId = first.request.provenance!.node_run_id!;
				// First Pause: during the model call. The node execution parks at its checkpoint.
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				firstHeld.release();
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the first Pause settles after the model call");
				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				// The same execution goes on and runs the returned foreground command.
				const pid = await pidOf(world, "repause_ai");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_tool");
				// Second Pause: during the command, in the same live node execution.
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				release(world, "repause_ai");
				await until(() => !keepPidAlive(pid), "the command exits naturally");
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the second Pause settles after the command ends");
				expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "worker")).toMatchObject({ node_run_id: nodeRunId, status: "paused" });
				expect((await world.turns(conversationId)).find((turn) => turn.turn_id === first.turnId)?.status).toBe("paused");
				expect(world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId)).toHaveLength(1);
				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "the second Continue finishes the node");
				const next = world.model.requests.filter((call) => call.request.provenance?.node_run_id === nodeRunId);
				expect(next).toHaveLength(2);
				expect(next[1]!.turnId).toBe(first.turnId);
				expect(next[1]!.request.input.find((item) => item.tool_result?.toolCallId === "shell")?.text).toContain("repause_ai-RESULT-42");
			} finally { firstHeld.release(); release(world, "repause_ai"); await stopRun(world, flowRunId); await running; }
		});
	});
});
