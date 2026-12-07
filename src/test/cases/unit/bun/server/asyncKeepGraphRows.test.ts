import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postSessionStopRoute, readCommandDetail, readSessionPage } from "../../../../../server";
import { answerInputRequestCommand, cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand, runGraphVersionCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { postSessionExecutionControlRoute, resumeQueuedFlowRun } from "../../../../../server/sessions/sessionExecutionCommands";
import { isTerminalFlowRunStatus } from "../../../../../core";
import type { DraftGraph } from "../../../../../graph";
import type { ModelToolCall } from "../../../../../model";
import { prepareSessionRuntimeStartup, readCurrentRuntimeEpochSync, readFlowRunReopenRetryFactsSync, submitCommand } from "../../../../../storage";
import { createTypeScriptExecutionService, type TypeScriptExecutionService } from "../../../../../typescriptExecution";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { createKeepShellStopControl, keepPidAlive, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// WP19 / REFACTOR-ASYNC-20261113, table 3.4. Real graph execution and public read models; no SQL assertions.
type SavedGraph = Awaited<ReturnType<AsyncKeepWorld["saveGraph"]>>;
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 10_000, intervalMs: 10 });
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const requestedBy = { actorId: "actor_captain" };
const flowControl = (world: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: world.ids.next("control"), requestedBy });
const script = () => ({ text: "CAPTAIN-NOTED" });

async function start(world: AsyncKeepWorld, draft: DraftGraph) {
	if (!readCurrentRuntimeEpochSync(world.db)) prepareSessionRuntimeStartup(world.db,world.now());
	const saved = await world.saveGraph(draft);
	const result = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("start"), requestedBy });
	if (!result.flowRunId) throw new Error(`Flow did not start: ${JSON.stringify(result)}`);
	return { ...saved, flowRunId: result.flowRunId };
}
async function stop(world: AsyncKeepWorld, flowRunId: string) {
	const page = await world.flowRun(flowRunId);
	if (page && !isTerminalFlowRunStatus(page.flow_status)) expect(await cancelFlowRunCommand(world.context, flowControl(world, flowRunId))).toMatchObject({ status: "completed" });
}
async function answer(world: AsyncKeepWorld, text: string) {
	const pending = (await world.conversation()).pending_input_requests;
	expect(pending).toHaveLength(1);
	const result = await answerInputRequestCommand(world.context, { inputRequestId: pending[0]!.input_request_id, answer: { text }, clientCommandId: world.ids.next("answer"), requestedBy });
	expect(result).toMatchObject({ status: "completed" });
	return result;
}
const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "GRAPH-ROW-QUESTION" }).end("end").edge("in", "start", "ask").edge("out", "ask", "end").build();
function queue(world: AsyncKeepWorld) {
	const read = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: "session:flow" });
	if (read.body.status !== "ok") throw new Error(JSON.stringify(read.body));
	return read.body;
}
async function queueAction(world: AsyncKeepWorld, action: "hold" | "release") {
	const result = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, { client_command_id: world.ids.next(action), payload: { queue_scope: "session:flow", expected_snapshot_event_seq: queue(world).snapshot_event_seq, requested_by: { actor_id: "actor_captain" } } });
	expect(result.body).toMatchObject({ status: "completed" });
}
async function sessionControl(world: AsyncKeepWorld, action: "pause" | "continue") {
	const sequence = (await readSessionPage(world.context)).execution_control!.control_sequence;
	return postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, { client_command_id: world.ids.next(action), payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } } });
}
const sessionStop = (world: AsyncKeepWorld, action: "stop" | "kill") => postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action }, { client_command_id: world.ids.next(action), payload: { requested_by: { actor_id: "actor_captain" } } });
async function pageRun(world: AsyncKeepWorld, saved: SavedGraph) {
	const result = await runGraphVersionCommand(world.context, { ...saved, clientCommandId: world.ids.next("page_run"), requestedBy });
	if (result.status !== "accepted") throw new Error(`Page Run was not accepted: ${JSON.stringify(result)}`);
	return result.command_id;
}
function commandFlow(world: AsyncKeepWorld, commandId: string) {
	const detail = readCommandDetail(world.context, commandId);
	return detail.status === "ok" && detail.effect?.kind === "flow_run" ? detail.effect.flow_run_id : undefined;
}

/** Holds a real child's computed result before its existing execution boundary returns it. No result is invented.
 * This covers an in-flight result callback, not a child process still computing. Every case releases it in finally.
 */
function pendingTypeScriptResult(kind: "node" | "decision") {
	const real = createTypeScriptExecutionService();
	let enter!: () => void;
	let release!: () => void;
	const entered = new Promise<void>((resolve) => { enter = resolve; });
	const held = new Promise<void>((resolve) => { release = resolve; });
	let claimed = false;
	const service: TypeScriptExecutionService = {
		...real,
		async runTypeScriptNode(input) {
			const result = await real.runTypeScriptNode(input);
			if (input.code.includes("HOLD-RESULT")) {
				if (kind === "node" && !claimed) { claimed = true; enter(); await held; }
			}
			return result;
		},
		async runTypeScriptDecision(input) {
			const result = await real.runTypeScriptDecision(input);
			if (input.code.includes("HOLD-RESULT")) {
				if (kind === "decision" && !claimed) { claimed = true; enter(); await held; }
			}
			return result;
		},
	};
	return { service, entered, release: () => release() };
}
const heldBlockGraph = () => createGraphFixtureBuilder().start("start")
	.typeScriptNode("work", { code: "/* HOLD-RESULT */ return 'REAL-TYPESCRIPT-RESULT';" })
	.aiNode("after", { context_mode: "fresh", initial_prompt: "AFTER TYPESCRIPT" }).end("end")
	.edge("in", "start", "work").edge("next", "work", "after").edge("out", "after", "end").build();
const completeScript = (call: KeepRequest) => call.request.provenance?.node_run_id ? { tools: [tool("complete", "tool:ai_node.complete", { text: "AFTER-DONE" })] } : { text: "CAPTAIN-NOTED" };

describe("async keep R15 graph nodes", () => {
	it.each(["TypeScriptNode", "DecisionNode", "ToolNode", "InputNode"] as const)("async keep R15/E1: the %s result selects the actual outgoing branch", async (kind) => {
		await withAsyncKeepWorld({ tag: `r15-e1-${kind}`, script }, async (world) => {
			const builder = createGraphFixtureBuilder().start("start");
			if (kind === "TypeScriptNode") builder.typeScriptNode("work", { code: "return 'VALUE-' + (6 * 7);" });
			else if (kind === "DecisionNode") builder.decisionNode("work", { code: "return ['r', 'ight'].join('');" });
			else if (kind === "ToolNode") builder.toolNode("work", { tool_name: "tool:shell.exec", input: { command: "printf 'VALUE-%s' $((40+2))" } });
			else builder.inputNode("work", { prompt: "WHICH BRANCH?" });
			if (kind !== "DecisionNode") builder.decisionNode("route", { code: "return JSON.stringify(ctx.handoff).includes('VALUE-' + (6 * 7)) ? 'right' : 'left';" }).edge("route", "work", "route");
			const decision = kind === "DecisionNode" ? "work" : "route";
			const draft = builder.end("right", "Right").end("left", "Left").edge("in", "start", "work")
				.edge("right-edge", decision, "right", { condition: { kind: "decision_case", value: "right" } })
				.edge("left-edge", decision, "left", { condition: { kind: "default" } }).build();
			const { flowRunId: flowRunId } = await start(world, draft);
			try {
				await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
				if (kind === "InputNode") expect(await answer(world, ["VALUE", 40 + 2].join("-"))).toMatchObject({ status: "completed" });
				const page = await world.flowRun(flowRunId);
				expect(page?.flow_status).toBe("succeeded");
				expect(page?.node_results.find((row) => row.graph_node_id === "work")?.result_preview.text).toContain(kind === "DecisionNode" ? "right" : "VALUE-42");
				expect(page?.nodes.find((row) => row.graph_node_id === decision)).toMatchObject({ status: "succeeded", selected_edge_id: "right-edge" });
				expect(page?.nodes.find((row) => row.graph_node_id === "right")?.status).toBe("succeeded");
				expect(page?.nodes.some((row) => row.graph_node_id === "left")).toBe(false);
			} finally { await stop(world, flowRunId); }
		});
	});

	it.each(["throw", "timeout", "tool_failure"] as const)("async keep R15/E2: %s makes its actual node fail", async (failure) => {
		await withAsyncKeepWorld({ tag: `r15-e2-${failure}`, script }, async (world) => {
			const builder = createGraphFixtureBuilder().start("start");
			const draft = (failure === "tool_failure"
				? builder.toolNode("work", { tool_name: "tool:shell.exec", input: { command: "exit 7" } })
				: builder.typeScriptNode("work", { code: failure === "throw" ? "throw new Error(['KEEP', 'TS', 6 * 7].join('-'));" : "while (true) {} return 'unreachable';" }))
				.end("end").edge("in", "start", "work").edge("out", "work", "end").build();
			const { flowRunId: flowRunId } = await start(world, draft);
			try {
				await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
				const page = await world.flowRun(flowRunId);
				expect(page?.flow_status).toBe("failed");
				expect(page?.nodes.find((row) => row.graph_node_id === "work")).toMatchObject({ status: "failed", has_error: true });
				const error = page?.presentation?.visits.find((row) => row.graph_node_id === "work")?.attempts[0]?.error;
				if (failure === "tool_failure") expect(error).toMatchObject({ code: "shell_exit_nonzero", message: expect.stringContaining("exited with code 7") });
				else {
					expect(error?.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: failure === "throw" ? "TYPESCRIPT_RUNTIME_ERROR" : "TYPESCRIPT_TIMEOUT" })]));
					if (failure === "throw") expect(error?.message).toContain("KEEP-TS-42");
				}
				expect(page?.nodes.some((row) => row.graph_node_id === "end")).toBe(false);
			} finally { await stop(world, flowRunId); }
		});
	});

	it.each(["TypeScriptNode", "DecisionNode"] as const)("async keep R15/E4: recovery parks the %s callback in flight until explicit Continue", async (kind) => {
		const gate = pendingTypeScriptResult(kind === "TypeScriptNode" ? "node" : "decision");
		await withAsyncKeepWorld({ tag: `r15-e4-${kind}`, script, typescript: gate.service }, async (world) => {
			const draft = kind === "TypeScriptNode" ? heldBlockGraph() : createGraphFixtureBuilder().start("start")
				.decisionNode("work", { code: "/* HOLD-RESULT */ return 'done';" }).end("end", "Done").end("other", "Other")
				.edge("in", "start", "work").edge("out", "work", "end", { condition: { kind: "decision_case", value: "done" } })
				.edge("other", "work", "other", { condition: { kind: "default" } }).build();
			const { flowRunId: flowRunId } = await start(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				await gate.entered;
				expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "work")?.status).toBe("running");
				const copy = await world.snapshotAndRecover();
				const recovered = await copy.flowRun(flowRunId);
				expect(recovered?.flow_status).toBe("paused");
				expect(recovered?.nodes.find((row) => row.graph_node_id === "work")?.status).toBe("interrupted");
				// A paused scheduler waits for Continue/Stop; join it after the explicit Stop below.
				const parked = copy.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
				await copy.waitForCaptainIdle(); await copy.waitForAgentsIdle();
				expect((await copy.flowRun(flowRunId))?.nodes).toEqual(recovered?.nodes);
				expect((await copy.flowRun(flowRunId))?.active_operations).toEqual([]);
				expect((await copy.flowRun(flowRunId))?.node_results.some((row) => row.graph_node_id === "work")).toBe(false);
				// Host recovery emits no Flow-end notice and starts no replacement work.
				expect(copy.model.requests.filter((call) => call.request.provenance?.node_run_id)).toEqual([]);
				await stop(copy,flowRunId); await parked;
			} finally { gate.release(); await stop(world, flowRunId); await running; }
		});
	});

	it.each(["stop_run", "session_stop", "session_kill"] as const)("async keep R15/A4, R15/G3, R15/G4: %s cancels a pending InputNode and its Flow", async (action) => {
		await withAsyncKeepWorld({ tag: `r15-input-${action}`, script }, async (world) => {
			const { flowRunId: flowRunId } = await start(world, inputGraph());
			try {
				await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
				expect((await world.conversation()).pending_input_requests).toHaveLength(1);
				if (action === "stop_run") await stop(world, flowRunId);
				else {
					const result = await sessionStop(world, action === "session_stop" ? "stop" : "kill");
					expect(result.body.status).toBe("applied");
					if (action === "session_kill") await until(async () => (await readSessionPage(world.context)).stop_actions?.some((row) => row.kind === "kill" && row.phase === "completed") === true, "Kill cleanup completes");
				}
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("cancelled");
				expect((await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "ask")?.status).toBe("cancelled");
				expect((await world.conversation()).pending_input_requests).toEqual([]);
			} finally { await stop(world, flowRunId); }
		});
	});

	it("async keep R15/A5: Flow Pause preserves the same InputNode question and Continue can answer it", async () => {
		await withAsyncKeepWorld({ tag: "r15-a5-input", script }, async (world) => {
			const { flowRunId: flowRunId } = await start(world, inputGraph());
			try {
				await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
				const id = (await world.conversation()).pending_input_requests[0]!.input_request_id;
				expect(await pauseFlowRunCommand(world.context, flowControl(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("paused");
				expect((await world.conversation()).pending_input_requests.map((row) => row.input_request_id)).toEqual([id]);
				expect(await resumeFlowRunCommand(world.context, flowControl(world, flowRunId))).toMatchObject({ status: "completed" });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_input");
				expect((await world.conversation()).pending_input_requests.map((row) => row.input_request_id)).toEqual([id]);
				await answer(world, "PRESERVED-ANSWER");
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("succeeded");
				expect((await world.flowRun(flowRunId))?.node_results.find((row) => row.graph_node_id === "ask")?.result_preview.text).toContain("PRESERVED-ANSWER");
			} finally { await stop(world, flowRunId); }
		});
	});

	it.each(["flow_pause", "session_pause", "hold"] as const)("async keep R15/A5, R15/G1, R15/G2: %s lets the actual TypeScript result settle with its own control boundary", async (action) => {
		const gate = pendingTypeScriptResult("node");
		await withAsyncKeepWorld({ tag: `r15-control-${action}`, script: completeScript, typescript: gate.service }, async (world) => {
			const { flowRunId: flowRunId } = await start(world, heldBlockGraph());
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				await gate.entered;
				if (action === "flow_pause") {
					expect(await pauseFlowRunCommand(world.context, flowControl(world, flowRunId))).toMatchObject({ status: "completed" });
					expect((await world.flowRun(flowRunId))?.flow_status).toBe("pausing");
				} else if (action === "session_pause") expect((await sessionControl(world, "pause")).body.status).toBe("completed");
				else await queueAction(world, "hold");
				gate.release();
				await until(async () => (await world.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "work")?.status === "succeeded", "the real TypeScript result is published");
				if (action === "flow_pause") {
					await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "Flow pauses after the result");
					await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
					expect(world.model.requests).toEqual([]);
					expect(await resumeFlowRunCommand(world.context, flowControl(world, flowRunId))).toMatchObject({ status: "completed" });
				} else if (action === "session_pause") {
					await until(async () => (await readSessionPage(world.context)).execution_control!.status === "paused", "Session reaches its paused checkpoint");
					await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
					expect(world.model.requests).toEqual([]);
					expect((await world.flowRun(flowRunId))?.nodes.some((row) => row.graph_node_id === "after" && row.status === "succeeded")).toBe(false);
					expect((await sessionControl(world, "continue")).body.status).toBe("completed");
				}
				await running;
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("succeeded");
				expect(world.model.requests.some((call) => call.request.provenance?.graph_node_id === "after")).toBe(true);
				if (action === "hold") expect(queue(world).held).toBe(true);
			} finally {
				gate.release();
				if ((await readSessionPage(world.context)).execution_control!.status !== "running") await sessionControl(world, "continue");
				await stop(world, flowRunId); await running;
			}
		});
	});
});

describe("async keep R15 recovery of durable results and questions", () => {
	it("async keep R15/E4: a recovered pending InputNode keeps the same question and can continue after its answer", async () => {
		await withAsyncKeepWorld({ tag: "r15-e4-question", script }, async (world) => {
			const { flowRunId: flowRunId } = await start(world, inputGraph());
			try {
				await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
				const id = (await world.conversation()).pending_input_requests[0]!.input_request_id;
				const copy = await world.snapshotAndRecover();
				expect((await copy.flowRun(flowRunId))?.flow_status).toBe("paused");
				expect(copy.recovery?.flowRunIds).not.toContain(flowRunId);
				expect((await copy.conversation()).pending_input_requests.map((row) => row.input_request_id)).toEqual([id]);
				expect(await resumeFlowRunCommand(copy.context, flowControl(copy, flowRunId))).toMatchObject({ status: "completed" });
				expect((await copy.flowRun(flowRunId))?.flow_status).toBe("waiting_input");
				await answer(copy, "RECOVERED-ANSWER");
				expect((await copy.flowRun(flowRunId))?.flow_status).toBe("succeeded");
				expect((await copy.flowRun(flowRunId))?.node_results.find((row) => row.graph_node_id === "ask")?.result_preview.text).toContain("RECOVERED-ANSWER");
			} finally { await stop(world, flowRunId); }
		});
	});

	it("async keep R15/E4: an InputNode question survives when host recovery parks another live branch", async () => {
		await withAsyncKeepWorld({ tag: "r15-e4-parallel-question", script: completeScript }, async (world) => {
			const held = world.model.holdRequest((call) => Boolean(call.request.provenance?.node_run_id));
			const draft = createGraphFixtureBuilder().start("start")
				.typeScriptNode("fork", { code: "return JSON.stringify({ question: 'ASK', work: 'DO' });" })
				.inputNode("ask", { prompt: "PARALLEL-QUESTION" })
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "PARALLEL-WORK" })
				.typeScriptNode("join", { code: "return 'BOTH-DONE';" }).end("end")
				.edge("in", "start", "fork").edge("question", "fork", "ask").edge("work", "fork", "worker")
				.edge("answer", "ask", "join", { input_name: "question" }).edge("done", "worker", "join", { input_name: "work" })
				.edge("out", "join", "end").build();
			const { flowRunId: flowRunId } = await start(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				await held.entered;
				await until(async () => (await world.conversation()).pending_input_requests.length === 1, "the sibling InputNode asks its real question");
				const originalQuestions=(await world.conversation()).pending_input_requests;
				const copy = await world.snapshotAndRecover();
				expect((await copy.flowRun(flowRunId))?.flow_status).toBe("paused");
				expect((await copy.conversation()).pending_input_requests).toEqual(originalQuestions);
				expect((await copy.flowRun(flowRunId))?.nodes.find((row) => row.graph_node_id === "ask")?.status).toBe("waiting_input");
				expect(readFlowRunReopenRetryFactsSync(copy.db,flowRunId).map(row=>row.graph_node_id)).toEqual(["worker"]);
			} finally { held.release(); await stop(world, flowRunId); await running; }
		});
	});

	it("async keep R15/E4: a successful ToolNode result survives recovery and Continue does not execute its command again", async () => {
		await withAsyncKeepWorld({ tag: "r15-e4-tool-result", script }, async (world) => {
			const draft = createGraphFixtureBuilder().start("start")
				.toolNode("write", { tool_name: "tool:shell.exec", input: { command: "printf ONCE >> calls.log; echo $$ > tool.pid; while [ ! -f tool.release ]; do sleep 0.02; done; printf TOOL-DONE" } })
				.typeScriptNode("after", { code: "return 'AFTER-TOOL';" }).end("end")
				.edge("in", "start", "write").edge("next", "write", "after").edge("out", "after", "end").build();
			const { flowRunId: flowRunId } = await start(world, draft);
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				await until(() => existsSync(join(world.db.session.project_root, "tool.pid")), "the real ToolNode command starts");
				expect(await pauseFlowRunCommand(world.context, flowControl(world, flowRunId))).toMatchObject({ status: "completed" });
				writeFileSync(join(world.db.session.project_root, "tool.release"), "release");
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "paused", "the ToolNode result is committed before the pause");
				const resultId = (await world.flowRun(flowRunId))?.node_results.find((row) => row.graph_node_id === "write")?.node_result_id;
				expect(resultId).toBeTruthy();
				const copy = await world.snapshotAndRecover();
				expect((await copy.flowRun(flowRunId))?.node_results.find((row) => row.graph_node_id === "write")?.node_result_id).toBe(resultId);
				expect(await resumeFlowRunCommand(copy.context, flowControl(copy, flowRunId))).toMatchObject({ status: "completed" });
				expect((await copy.flowRun(flowRunId))?.flow_status).toBe("succeeded");
				expect((await copy.flowRun(flowRunId))?.node_results.filter((row) => row.graph_node_id === "write")).toHaveLength(1);
				expect(readFileSync(join(copy.db.session.project_root, "calls.log"), "utf8")).toBe("ONCE");
			} finally { writeFileSync(join(world.db.session.project_root, "tool.release"), "release"); await stop(world, flowRunId); await running; }
		});
	});
});

describe("async keep R16 queued FlowRuns", () => {
	it("async keep R16/queue admission: two page Runs leave the second queued and apply it only after the first Flow ends", async () => {
		await withAsyncKeepWorld({ tag: "r16-page-queue", script }, async (world) => {
			const saved = await world.saveGraph(inputGraph());
			const first = await pageRun(world, saved);
			const firstFlow = commandFlow(world, first)!;
			const second = await pageRun(world, saved);
			try {
				expect(queue(world).items.map((row) => row.command_id)).toEqual([second]);
				expect(readCommandDetail(world.context, second)).toMatchObject({ command_status: "queued" });
				expect((await readSessionPage(world.context)).active_flow_run_ids).toEqual([firstFlow]);
				await answer(world, "FIRST-ANSWER");
				// No explicit dispatch: when the first Flow ends, the runtime itself takes the Run queue's head.
				await until(() => Boolean(commandFlow(world, second)), "the queued Run is applied after the first Flow ends");
				const secondFlow = commandFlow(world, second)!;
				expect(secondFlow).toBeTruthy();
				expect(secondFlow).not.toBe(firstFlow);
				expect(readCommandDetail(world.context, second)).toMatchObject({ command_status: "applied" });
				expect((await world.flowRun(secondFlow))?.flow_status).toBe("waiting_input");
				await answer(world, "SECOND-ANSWER");
				expect((await world.flowRun(secondFlow))?.flow_status).toBe("succeeded");
			} finally { await stop(world, firstFlow); const id = commandFlow(world, second); if (id) await stop(world, id); }
		});
	});

	it.each([{ condition: "active_flow", code: "active_flow_run_exists" }, { condition: "held_queue", code: "flow_queue_held" }, { condition: "pending_queue", code: "flow_queue_pending" }] as const)("async keep R16/queue admission: Captain graph.run is refused with $code when $condition", async ({ condition, code }) => {
		let saved!: SavedGraph;
		let attempted = false;
		await withAsyncKeepWorld({ tag: `r16-captain-${condition}`, script: (call) => {
			if (!attempted && call.turnRequest === 1 && call.request.input.some((item) => item.title === "Current user message" && item.text.includes("TRY CAPTAIN FlowRun"))) {
				attempted = true;
				return { tools: [tool("run", "tool:graph.run", { graph_id: saved.graphId, graph_version_id: saved.graphVersionId, mode: "background" })] };
			}
			return { text: "REFUSAL-NOTED" };
		} }, async (world) => {
			saved = await world.saveGraph(inputGraph());
			let active: string | undefined;
			try {
				if (condition === "active_flow") {
					const commandId = await pageRun(world, saved);
					active = commandFlow(world, commandId)!;
				} else if (condition === "held_queue") await queueAction(world, "hold");
				if (condition === "pending_queue") {
					// Admit through the real storage command entry, before a host dispatches it; do not forge queue state.
					expect(submitCommand(world.db, { client_command_id: world.ids.next("waiting_run"), command_type: "graph.run", graph_id: saved.graphId, graph_snapshot_id: saved.graphVersionId, now: world.now() }).kind).toBe("accepted");
				}
				const pendingBefore = queue(world).items.map((row) => row.command_id);
				if (condition === "pending_queue") { expect(pendingBefore).toHaveLength(1); expect((await readSessionPage(world.context)).active_flow_run_ids).toEqual([]); }
				await world.sendCaptain("TRY CAPTAIN FlowRun");
				const result = world.model.requests.at(-1)!.request.input.find((item) => item.tool_result?.toolCallId === "run")?.tool_result;
				expect(result).toMatchObject({ ok: false, structured: { kind: "graph.input_failed", diagnostics: [expect.objectContaining({ code })] } });
				expect(queue(world).items.map((row) => row.command_id)).toEqual(pendingBefore);
				expect((await readSessionPage(world.context)).active_flow_run_ids).toEqual(active ? [active] : []);
			} finally { if (active) await stop(world, active); }
		});
	});

	it("async keep R16/G1: Session Continue applies the queued Run after a Pause kept it queued", async () => {
		await withAsyncKeepWorld({ tag: "r16-g1", script }, async (world) => {
			const saved = await world.saveGraph(inputGraph());
			const activeCommand = await pageRun(world, saved);
			const active = commandFlow(world, activeCommand)!;
			const pending = await pageRun(world, saved);
			try {
				expect((await sessionControl(world, "pause")).body.status).toBe("completed");
				await stop(world, active);
				// A negative check: even asked to dispatch the Run queue explicitly, a paused Session keeps its head queued.
				await resumeQueuedFlowRun(world.context);
				await until(async () => (await readSessionPage(world.context)).execution_control!.status === "paused", "Session is paused before checking its queued Run");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect(readCommandDetail(world.context, pending)).toMatchObject({ command_status: "queued" });
				expect((await readSessionPage(world.context)).active_flow_run_ids).toEqual([]);
				expect((await sessionControl(world, "continue")).body.status).toBe("completed");
				await until(() => Boolean(commandFlow(world, pending)), "Continue applies the head Run");
				const id = commandFlow(world, pending)!;
				await until(async () => (await world.flowRun(id))?.flow_status === "waiting_input", "the resumed queued Flow reaches its InputNode");
			} finally {
				if ((await readSessionPage(world.context)).execution_control!.status !== "running") await sessionControl(world, "continue");
				await stop(world, active); const id = commandFlow(world, pending); if (id) await stop(world, id);
			}
		});
	});

	it("async keep R16/G2: a held Run queue starts no Flow until Release applies its head", async () => {
		await withAsyncKeepWorld({ tag: "r16-g2", script }, async (world) => {
			const saved = await world.saveGraph(inputGraph());
			await queueAction(world, "hold");
			const pending = await pageRun(world, saved);
			try {
				expect(queue(world).held).toBe(true);
				expect(readCommandDetail(world.context, pending)).toMatchObject({ command_status: "queued" });
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect((await readSessionPage(world.context)).active_flow_run_ids).toEqual([]);
				await queueAction(world, "release");
				await until(() => Boolean(commandFlow(world, pending)), "Release applies the held Run");
				const id = commandFlow(world, pending)!;
				await until(async () => (await world.flowRun(id))?.flow_status === "waiting_input", "the released Flow starts");
			} finally { const id = commandFlow(world, pending); if (id) await stop(world, id); }
		});
	});

	it.each(["stop", "kill"] as const)("async keep R16/G3, R16/G4: Session %s retains the queued Run under Hold until Release", async (action) => {
		await withAsyncKeepWorld({ tag: `r16-${action}`, script }, async (world) => {
			const saved = await world.saveGraph(inputGraph());
			const activeCommand = await pageRun(world, saved);
			const active = commandFlow(world, activeCommand)!;
			const pending = await pageRun(world, saved);
			try {
				expect((await sessionStop(world, action)).body.status).toBe("applied");
				if (action === "kill") await until(async () => (await readSessionPage(world.context)).stop_actions?.some((row) => row.kind === "kill" && row.phase === "completed") === true, "Kill completes before testing Release");
				expect((await world.flowRun(active))?.flow_status).toBe("cancelled");
				expect(queue(world).held).toBe(true);
				expect(queue(world).items.map((row) => row.command_id)).toEqual([pending]);
				expect(readCommandDetail(world.context, pending)).toMatchObject({ command_status: "queued" });
				await queueAction(world, "release");
				await until(() => Boolean(commandFlow(world, pending)), "Release applies the Run retained by the stop action");
				const id = commandFlow(world, pending)!;
				await until(async () => (await world.flowRun(id))?.flow_status === "waiting_input", "the retained Run actually executes");
			} finally { await stop(world, active); const id = commandFlow(world, pending); if (id) await stop(world, id); }
		});
	});

	it("async keep R16/G4: a new page Run is refused during real process cleanup and the retained Run still needs Release afterwards", async () => {
		const control = createKeepShellStopControl();
		const wrap = control.wrap;
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const held = new Promise<void>((resolve) => { release = resolve; });
		control.wrap = (real) => {
			const controller = wrap(real);
			return { ...controller, async stop(input) { enter(); await held; return controller.stop(input); } };
		};
		await withAsyncKeepWorld({ tag: "r16-kill-admission", stopControl: control, script: (call) => call.index === 0
			? { tools: [tool("bg", "tool:shell.exec", { command: "echo $$ > cleanup.pid; while [ ! -f cleanup.release ]; do sleep 0.02; done", mode: "background" })] }
			: { text: "CAPTAIN-NOTED" } }, async (world) => {
			let active: string | undefined;
			let pending: string | undefined;
			try {
				await world.sendCaptain("START CLEANUP TARGET");
				await until(() => existsSync(join(world.db.session.project_root, "cleanup.pid")), "the real background cleanup target starts");
				const pid = Number(readFileSync(join(world.db.session.project_root, "cleanup.pid"), "utf8").trim());
				const saved = await world.saveGraph(inputGraph());
				active = commandFlow(world, await pageRun(world, saved))!;
				pending = await pageRun(world, saved);
				expect((await sessionStop(world, "kill")).body.status).toBe("applied");
				await entered;
				expect(keepPidAlive(pid)).toBe(true);
				const refused = await runGraphVersionCommand(world.context, { ...saved, clientCommandId: world.ids.next("during_kill"), requestedBy });
				// The refusal carries the storage reason as it is (main 15b2bab1 fixed the old mapping to graph_stale).
				expect(refused).toMatchObject({ status: "failed", error: { code: "session_kill_in_progress" } });
				expect(queue(world).items.map((row) => row.command_id)).toEqual([pending]);
				release();
				await until(async () => (await readSessionPage(world.context)).stop_actions?.some((row) => row.kind === "kill" && row.phase === "completed") === true, "the real Kill cleanup completes");
				await until(() => !keepPidAlive(pid), "the real cleanup target exits");
				expect(queue(world).held).toBe(true);
				expect(readCommandDetail(world.context, pending)).toMatchObject({ command_status: "queued" });
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect((await readSessionPage(world.context)).active_flow_run_ids).toEqual([]);
				await queueAction(world, "release");
				await until(() => Boolean(commandFlow(world, pending!)), "Release starts the retained Run after cleanup");
			} finally {
				release(); writeFileSync(join(world.db.session.project_root, "cleanup.release"), "release");
				if (active) await stop(world, active);
				const id = pending && commandFlow(world, pending); if (id) await stop(world, id);
			}
		});
	});

	it("async keep R16/refused at start: a Teammate made busy after queue admission fails the command without a Flow or notice", async () => {
		await withAsyncKeepWorld({ tag: "r16-late-teammate", teammates: [teammateDefinition("reviewer", "Reviewer")], script }, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId === world.teammates.get("reviewer")!.actorId);
			const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
				.typeScriptNode("work", { code: "return 'SHOULD-NOT-RUN';" }).end("end").edge("in", "start", "work").edge("out", "work", "end").build();
			const saved = await world.saveGraph(draft);
			await queueAction(world, "hold");
			const pending = await pageRun(world, saved);
			try {
				await world.sendTeammate("reviewer", "BUSY NOW");
				await held.entered;
				await queueAction(world, "release");
				await until(() => { const detail = readCommandDetail(world.context, pending); return detail.status === "ok" && detail.command_status === "failed"; }, "the queued Run is rejected when its Teammate is busy");
				expect(readCommandDetail(world.context, pending)).toMatchObject({ command_status: "failed", failure_code: "flow_teammates_busy" });
				held.release(); await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const session = await readSessionPage(world.context);
				expect(session.active_flow_run_ids).toEqual([]);
				expect(session.recent_flow_runs).toEqual([]);
				expect((await world.items()).filter((item) => item.runtime_notice)).toEqual([]);
				expect(world.model.requests.some((call) => call.request.provenance?.node_run_id)).toBe(false);
			} finally { held.release(); await world.waitForAgentsIdle(); }
		});
	});
});
