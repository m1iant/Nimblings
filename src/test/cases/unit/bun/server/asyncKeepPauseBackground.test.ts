import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postConversationPauseRoute, postToolCallMoveToBackgroundRoute, readSessionPage } from "../../../../../server";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { type CommandRequest, readConversationRoomSync, submitCommand } from "../../../../../storage";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { keepPidAlive, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// Table 3.2 A5/A6 (and the node form of A1). The graphs, real commands and execution controls run normally.
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 10_000, intervalMs: 10 });
const control = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const stopRun = async (world: AsyncKeepWorld, flowRunId: string) => {
	const page = await world.flowRun(flowRunId);
	if (page && ["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) return;
	const result = await cancelFlowRunCommand(world.context, control(world, flowRunId));
	expect(result).toMatchObject({ status: "completed" });
	return result;
};
const move = (world: AsyncKeepWorld, operationId: string) => postToolCallMoveToBackgroundRoute(world.context, { sessionId: world.context.sessionId, operationId }, { client_command_id: world.ids.next("move"), payload: { requested_by: { actor_id: "actor_captain" } } });
const command = (name: string) => `echo $$ > ${name}.pid.tmp && mv ${name}.pid.tmp ${name}.pid; while [ ! -f ${name}.release ]; do sleep 0.02; done; printf '${name}-RESULT-%s' $((40+2))`;
function toolResultOf(call: KeepRequest | undefined, toolCallId: string) {
	const result = call?.request.input.find((item) => item.tool_result?.toolCallId === toolCallId)?.tool_result;
	if (!result) throw new Error(`No tool result for ${toolCallId}`);
	return result;
}
async function pidOf(world: AsyncKeepWorld, name: string) {
	const path = join(world.db.session.project_root, `${name}.pid`);
	await until(() => existsSync(path), "the owned real command starts");
	const pid = Number(readFileSync(path, "utf8").trim());
	expect(keepPidAlive(pid)).toBe(true);
	return pid;
}
const release = (world: AsyncKeepWorld, name: string) => writeFileSync(join(world.db.session.project_root, `${name}.release`), "release");
async function startFlow(world: AsyncKeepWorld, draft: Parameters<AsyncKeepWorld["saveGraph"]>[0]) {
	const saved = await world.saveGraph(draft);
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	if (!started.flowRunId) throw new Error(JSON.stringify(started));
	return started.flowRunId;
}
const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "PRESERVED-QUESTION" }).end("end").edge("in", "start", "ask").edge("out", "ask", "end").build();

describe("async keep node conversation pause and Flow Pause", () => {
	it("async keep A1/R3, A5/R2, A5/R3, A5/R10, A5/R12: Flow Pause parks the node visit, direct chat is separate, and Continue completes the original visit", async () => {
		await withAsyncKeepWorld({ tag: "a5-chat", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => call.request.provenance?.node_run_id ? { tools: [tool("complete", "tool:ai_node.complete", { text: "PAUSED-NODE-RESULT" })] } : { text: "DIRECT-CHAT-RESULT" } }, async (world) => {
			const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "NODE-WORK", teammate_ref: { teammateId: "reviewer" } }).end("end")
				.edge("in", "start", "worker").edge("out", "worker", "end").build();
			const held = world.model.holdRequest((call) => Boolean(call.request.provenance?.node_run_id));
			const flowRunId = await startFlow(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const node = await held.entered;
				const conversationId = node.request.provenance!.conversation_id!;
				// This command is rejected by its real writer; the live node still belongs to the Flow.
				expect(submitCommand(world.db, { command_type: "turn.stop", client_command_id: "a1_node_turn_stop", conversation_id: conversationId, turn_id: node.turnId!, now: world.now() } as unknown as CommandRequest)).toMatchObject({ kind: "rejected", code: "command_type_unsupported" });
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				held.release();
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the Flow pauses at the node boundary");
				expect((await world.turns(conversationId))[0]).toMatchObject({ turn_id: node.turnId, status: "paused" });
				expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "worker")?.status).toBe("paused");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect((await world.items()).filter((item) => item.runtime_notice?.kind === "flow_terminal")).toEqual([]);
				await world.sendTeammate("reviewer", "DIRECT CHAT WHILE PAUSED"); await world.waitForAgentsIdle();
				const direct = (await world.turns(conversationId)).at(-1)!;
				expect(direct).toMatchObject({ status: "completed" });
				expect(direct.node_run_id).toBeUndefined();
				expect(direct.input_item?.body).toMatchObject({ kind: "text", text: "DIRECT CHAT WHILE PAUSED" });
				const directOutputs = (await world.items(conversationId)).filter((item) => item.producer_turn_id === direct.turn_id && item.item_kind === "assistant_output");
				expect(directOutputs.some((item) => item.body.kind === "text" && item.body.text === "DIRECT-CHAT-RESULT")).toBe(true);
				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Continue finishes the original visit");
				const original = (await world.turns(conversationId)).find((turn) => turn.turn_id === node.turnId)!;
				expect(original.status).toBe("completed");
				expect(original.final_result_preview?.text).toContain("PAUSED-NODE-RESULT");
			} finally { held.release(); await stopRun(world, flowRunId); await running; }
		});
	});

	it("async keep A5/R6: Interrupt of a node conversation stops its actual foreground Shell", async () => {
		await withAsyncKeepWorld({ tag: "a5-node-shell-interrupt", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => call.request.provenance?.node_run_id ? call.index === 0 ? { tools: [tool("shell", "tool:shell.exec", { command: command("interrupt_node") })] } : { tools: [tool("complete", "tool:ai_node.complete", { text: "RESUMED" })] } : { text: "NOTED" } }, async (world) => {
			const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start").aiNode("worker", { context_mode: "fresh", initial_prompt: "RUN SHELL", teammate_ref: { teammateId: "reviewer" } }).end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			const flowRunId = await startFlow(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const pid = await pidOf(world, "interrupt_node");
				const node = world.model.requests.find((call) => call.request.provenance?.node_run_id)!;
				expect(await postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: node.request.provenance!.conversation_id! }, { client_command_id: "a5_shell_interrupt", payload: { expected_turn_id: node.turnId!, requested_by: { actor_id: "actor_captain" } } })).toMatchObject({ body: { status: "completed" } });
				await until(() => !keepPidAlive(pid), "the interrupted node PID exits");
				const conversationId = node.request.provenance!.conversation_id!;
				await until(async () => (await world.tools(conversationId)).some((row) => row.tool_id === "tool:shell.exec" && row.outcome === "interrupted"), "the interrupted command result settles");
				await until(async () => readConversationRoomSync(world.db, conversationId).kind === "waiting_reply", "cleanup makes the interrupted node reply-ready");
				expect((await world.turns(conversationId))[0]).toMatchObject({ turn_id: node.turnId, status: "interrupted" });
				await world.sendTeammate("reviewer", "Finish the task now.");
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Continue finishes the original visit");
				const next = (await world.turns(conversationId)).at(-1)!;
				expect(next.turn_id).not.toBe(node.turnId);
				expect(next.node_run_id).toBe(node.request.provenance!.node_run_id);
				expect(next.final_result_preview?.text).toContain("RESUMED");
			} finally { release(world, "interrupt_node"); await stopRun(world, flowRunId); await running; }
		});
	});

	it.each([{ kind: "AINode", cells: "A5/R6" }, { kind: "ShellNode", cells: "A5/R8, A5/R10" }] as const)("async keep $cells: Flow Pause lets the $kind command finish naturally", async ({ kind }) => {
		await withAsyncKeepWorld({ tag: `a5-pause-shell-${kind}`, teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => {
			if (!call.request.provenance?.node_run_id) return { text: "NOTED" };
			if (call.request.provenance.graph_node_id === "worker" && call.turnRequest === 1) return { tools: [tool("shell", "tool:shell.exec", { command: command("pause_node") })] };
			return { tools: [tool("complete", "tool:ai_node.complete", { text: "NODE-DONE" })] };
		} }, async (world) => {
			const builder = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start");
			const draft = (kind === "AINode" ? builder.aiNode("worker", { context_mode: "fresh", initial_prompt: "RUN SHELL", teammate_ref: { teammateId: "reviewer" } }) : builder.shellNode("worker", { command: command("pause_node") }))
				.typeScriptNode("message", { code: "return 'AFTER-COMMAND';" })
				.aiNode("after", { context_mode: "fresh", initial_prompt: "AFTER SHELL" }).end("end")
				.edge("in", "start", "worker").edge("convert", "worker", "message").edge("next", "message", "after").edge("out", "after", "end").build();
			const nextHeld = world.model.holdRequest((call) => call.request.provenance?.graph_node_id === "after");
			const flowRunId = await startFlow(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const pid = await pidOf(world, "pause_node");
				const activeStatus = "waiting_tool";
				expect((await world.flowRun(flowRunId))?.flow_status).toBe(activeStatus);
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect(await world.flowRun(flowRunId)).toMatchObject({ flow_status: "pausing", control_state: "pausing" });
				expect(keepPidAlive(pid)).toBe(true);
				release(world, "pause_node");
				await until(() => !keepPidAlive(pid), "the command exits naturally after release");
				if (kind === "AINode") {
					const node = world.model.requests.find((call) => call.request.provenance?.graph_node_id === "worker")!;
					await until(async () => (await world.tools(node.request.provenance!.conversation_id!)).some((row) => row.tool_id === "tool:shell.exec" && row.outcome === "success"), "the command publishes its natural result");
					// Then the Flow pauses with the node Turn stopped before its next model request (main 9384f719 fixed it staying
					// pausing with a ready node); Continue lets the Turn go on and the later nodes run.
					await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the command settles and the Flow is paused");
					await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
					expect(world.model.requests.filter((call) => call.request.provenance?.graph_node_id === "worker")).toHaveLength(1);
					expect(world.model.requests.some((call) => call.request.provenance?.graph_node_id === "after")).toBe(false);
					expect((await world.items()).filter((item) => item.runtime_notice?.kind === "flow_terminal")).toEqual([]);
					const continuing = resumeFlowRunCommand(world.context, control(world, flowRunId));
					await nextHeld.entered;
					nextHeld.release(); expect(await continuing).toMatchObject({ status: "completed" });
					await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "Continue lets the node and the later nodes run");
					expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "worker")?.status).toBe("succeeded");
					return;
				}
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the command settles and the Flow is paused");
				const pausedPage = await world.flowRun(flowRunId);
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect(pausedPage?.nodes.find((row) => row.graph_node_id === "worker")?.status).toBe("succeeded");
				expect(pausedPage?.node_results.find((row) => row.graph_node_id === "worker")?.result_preview.text).toContain("pause_node-RESULT-42");
				expect(world.model.requests.some((call) => call.request.provenance?.graph_node_id === "after")).toBe(false);
				expect((await world.items()).filter((item) => item.runtime_notice?.kind === "flow_terminal")).toEqual([]);
				const continuing = resumeFlowRunCommand(world.context, control(world, flowRunId));
				await nextHeld.entered;
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("running");
				nextHeld.release(); expect(await continuing).toMatchObject({ status: "completed" });
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "the later node now executes");
				await until(() => !keepPidAlive(pid), "the original command exited naturally");
			} finally { nextHeld.release(); release(world, "pause_node"); await stopRun(world, flowRunId); await running; }
		});
	});

	it("async keep A5/R11: Flow Pause preserves the questionnaire and Captain's foreground graph wait through Continue", async () => {
		let saved!: Awaited<ReturnType<AsyncKeepWorld["saveGraph"]>>;
		await withAsyncKeepWorld({ tag: "a5-wait-question", script: (call) => call.index === 0 ? { tools: [tool("run", "tool:graph.run", { graph_id: saved.graphId, graph_version_id: saved.graphVersionId })] } : { text: "END NOTED" } }, async (world) => {
			saved = await world.saveGraph(inputGraph());
			const original = world.sendCaptain("RUN AND WAIT");
			let flowRunId: string | undefined;
			try {
				await until(async () => (await readSessionPage(world.context)).active_flow_run_ids.length === 1, "Captain starts the Flow");
				flowRunId = (await readSessionPage(world.context)).active_flow_run_ids[0]!;
				await until(async () => (await world.flowRun(flowRunId!))?.flow_status === "waiting_input", "the questionnaire waits");
				const question = (await world.conversation()).pending_input_requests[0]!;
				expect(await pauseFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("paused");
				expect((await world.conversation()).pending_input_requests[0]?.input_request_id).toBe(question.input_request_id);
				expect((await world.tools()).find((row) => row.tool_id === "tool:graph.run")?.operation_status).toBe("running");
				expect(await resumeFlowRunCommand(world.context, control(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_input");
				expect((await world.conversation()).pending_input_requests[0]?.input_request_id).toBe(question.input_request_id);
				expect((await world.tools()).find((row) => row.tool_id === "tool:graph.run")?.operation_status).toBe("running");
			} finally { if (flowRunId) await stopRun(world, flowRunId); else await world.closeComponents(); await original; }
		});
	});
});

describe("async keep moving foreground work to the background", () => {
	it("async keep A6/R1, A6/R13: moving Captain's real command returns to its Turn while the PID lives and later tells its end once", async () => {
		await withAsyncKeepWorld({ tag: "a6-captain-shell", script: (call) => call.index === 0 ? { tools: [tool("shell", "tool:shell.exec", { command: command("move") })] } : { text: "CAPTAIN CONTINUES" } }, async (world) => {
			const original = world.sendCaptain("FOREGROUND COMMAND");
			try {
				const pid = await pidOf(world, "move");
				const shell = (await world.tools()).find((row) => row.tool_id === "tool:shell.exec")!;
				expect(shell.background).toMatchObject({ can_move: true });
				expect(await move(world, shell.tool_invocation_id)).toMatchObject({ body: { status: "completed" } });
				await original;
				expect((await world.turns())[0]!.status).toBe("completed");
				expect(keepPidAlive(pid)).toBe(true);
				expect(toolResultOf(world.model.requests[1], "shell")).toMatchObject({ ok: true, structured: { moved_to_background: true } });
				release(world, "move");
				await until(() => !keepPidAlive(pid), "the moved command exits naturally");
				await until(async () => (await world.items()).some((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shell.tool_invocation_id)), "the moved command's result reaches Captain");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const notices = (await world.items()).filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shell.tool_invocation_id));
				expect(notices).toHaveLength(1);
				expect(notices[0]!.body.kind === "text" ? notices[0]!.body.text : "").toContain("Last of stdout:\nmove-RESULT-42");
				expect(world.model.requests.some((call) => call.request.input.some((item) => item.provenance?.ref === notices[0]!.item_id && item.text.includes("Last of stdout:\nmove-RESULT-42")))).toBe(true);
			} finally { release(world, "move"); await original; }
		});
	});

	it("async keep A6/R2: a Teammate's handback releases its real command but its Move to background button is refused", async () => {
		let fire: (() => void) | undefined;
		let delayMs = 0;
		await withAsyncKeepWorld({ tag: "a6-teammate-handback", teammates: [teammateDefinition("reviewer", "Reviewer")], shellHandbackSchedule: (callback, ms) => { fire = callback; delayMs = ms; return () => { fire = undefined; }; }, script: (call) => call.index === 0 ? { tools: [tool("shell", "tool:shell.exec", { command: command("handback"), handback_seconds: 30 })] } : { text: "TEAMMATE CONTINUES" } }, async (world) => {
			const conversationId = world.teammates.get("reviewer")!.conversationId;
			try {
				await world.sendTeammate("reviewer", "LONG COMMAND");
				const pid = await pidOf(world, "handback");
				const shell = (await world.tools(conversationId)).find((row) => row.tool_id === "tool:shell.exec")!;
				expect(await move(world, shell.tool_invocation_id)).toMatchObject({ body: { status: "failed", error: { code: "tool_call_not_movable" } } });
				expect(delayMs).toBe(30_000);
				world.clock.advanceBy(30_000);
				if (!fire) throw new Error("Handback timer was not armed");
				fire();
				await until(async () => (await world.turns(conversationId))[0]?.status === "completed", "handback allows the Teammate to finish its reply");
				expect(keepPidAlive(pid)).toBe(true);
				expect(toolResultOf(world.model.requests[1], "shell")).toMatchObject({ ok: true, structured: { moved_to_background: true, handed_back: true } });
				release(world, "handback");
				await until(() => !keepPidAlive(pid), "the handed-back command exits");
				await until(async () => (await world.items(conversationId)).some((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shell.tool_invocation_id)), "the Teammate receives its command's notice");
				await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				const notices = (await world.items(conversationId)).filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shell.tool_invocation_id));
				expect(notices).toHaveLength(1);
				expect(notices[0]!.body.kind === "text" ? notices[0]!.body.text : "").toContain("Last of stdout:\nhandback-RESULT-42");
				expect(world.model.requests.some((call) => call.actorId === world.teammates.get("reviewer")!.actorId && call.request.input.some((item) => item.provenance?.ref === notices[0]!.item_id && item.text.includes("Last of stdout:\nhandback-RESULT-42")))).toBe(true);
				expect(world.model.requests.every((call) => call.actorId === world.teammates.get("reviewer")!.actorId)).toBe(true);
			} finally { release(world, "handback"); }
		});
	});

	it("async keep A6/R10, A6/R11, A6/R14: moving graph.run immediately releases Captain's wait and later tells the Flow end once", async () => {
		let saved!: Awaited<ReturnType<AsyncKeepWorld["saveGraph"]>>;
		await withAsyncKeepWorld({ tag: "a6-graph", script: (call) => call.index === 0 ? { tools: [tool("run", "tool:graph.run", { graph_id: saved.graphId, graph_version_id: saved.graphVersionId })] } : { text: "CAPTAIN CONTINUES" } }, async (world) => {
			saved = await world.saveGraph(inputGraph());
			const original = world.sendCaptain("RUN FOREGROUND");
			let flowRunId: string | undefined;
			try {
				await until(async () => (await readSessionPage(world.context)).active_flow_run_ids.length === 1, "the graph call starts");
				const run = (await world.tools()).find((row) => row.tool_id === "tool:graph.run")!;
				flowRunId = (await readSessionPage(world.context)).active_flow_run_ids[0]!;
				await until(async () => (await world.flowRun(flowRunId!))?.flow_status === "waiting_input", "the Flow waits independently");
				expect(await move(world, run.tool_invocation_id)).toMatchObject({ body: { status: "completed" } });
				await original;
				expect((await world.turns())[0]!.status).toBe("completed");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_input");
				expect(toolResultOf(world.model.requests[1], "run")).toMatchObject({ ok: true, structured: { moved_to_background: true, mode: "background", flow_run_id: flowRunId } });
				await stopRun(world, flowRunId);
				await until(async () => (await world.items()).some((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId), "the moved Flow's result reaches Captain");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const notices = (await world.items()).filter((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId);
				expect(notices).toHaveLength(1);
				expect(notices[0]!.runtime_notice).toMatchObject({ status: "cancelled" });
				expect(world.model.requests.some((call) => call.request.input.some((item) => item.provenance?.ref === notices[0]!.item_id && item.text.includes("has ended: cancelled.")))).toBe(true);
			} finally { if (flowRunId) await stopRun(world, flowRunId); else await world.closeComponents(); await original; }
		});
	});
});
