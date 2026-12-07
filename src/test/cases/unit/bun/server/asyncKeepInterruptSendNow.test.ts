import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postConversationPauseRoute, readSessionPage } from "../../../../../server";
import { postTurnInterruptRoute, postQueueRunNowRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { readSessionBackgroundAgents } from "../../../../../server/sessions/sessionBackgroundAgents";
import { answerInputRequestCommand, cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { keepPidAlive, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import type { ModelToolCall } from "../../../../../model";

// WP19 / REFACTOR-ASYNC-20261113, table 3.2 A1/A2. Only provider responses are scripted.
// A hold is on an actual ModelRequest; Shell barriers belong to each world's temporary workspace.
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
const currentText = (call: KeepRequest) => call.request.input.findLast((item) => item.title === "Current user message")?.text ?? "";
const requestItem = (call: KeepRequest, itemId: string) => call.request.input.find((item) => item.provenance?.ref === itemId);
const interruptReports = (call: KeepRequest) => call.request.input.filter((item) => item.text.startsWith("[Runtime report, not a user message] The user interrupted your earlier Turn "));
function expectInterruptOpening(call: KeepRequest, interruptedTurn: string, message: string) {
	const reports = interruptReports(call);
	expect(reports).toHaveLength(1);
	expect(reports[0]!.text).toContain(`The user interrupted your earlier Turn ${interruptedTurn}.`);
	expect(reports[0]!.text).toMatch(/Follow the user's current message\.$/);
	expect(reports[0]!.text).not.toContain("Resume");
	expect(reports[0]!.text).not.toContain("allows those notices to be delivered");
	expect(reports[0]!.text).not.toContain("Work still running goes on");
	const userAt = call.request.input.findIndex((item) => item.text.includes(message));
	expect(userAt).toBeGreaterThan(call.request.input.indexOf(reports[0]!));
	return reports[0]!.text;
}
const spawnNotices = async (world: AsyncKeepWorld, spawnId: string) => (await world.items()).filter((item) => item.runtime_notice?.kind === "agent_spawn_result" && item.runtime_notice.agent_spawn_id === spawnId);
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 10_000, intervalMs: 10 });
const captainStates = async (world: AsyncKeepWorld) => (await world.turns()).map((turn) => turn.status);
const interrupt = (world: AsyncKeepWorld, turnId: string, conversationId = "conversation_captain") => postConversationPauseRoute(world.context,
	{ sessionId: world.context.sessionId, conversationId }, { client_command_id: world.ids.next("interrupt"), payload: { expected_turn_id: turnId, requested_by: requestedBy } });
function sendNow(world: AsyncKeepWorld, turnId: string, text: string, conversationId = "conversation_captain", nodeRunId?: string) {
	const result = postTurnInterruptRoute(world.context,
		{ sessionId: world.context.sessionId, conversationId }, { client_command_id: world.ids.next("send_now"), payload: { expected_turn_id: turnId, ...(nodeRunId ? { expected_node_run_id: nodeRunId } : {}), message_text: text, requested_by: requestedBy } });
	// Cleanup may finish synchronously or remain admitted; both are successful, never an HTTP-200 failed body.
	expect(result).toMatchObject({ http_status: 200, body: { status: expect.stringMatching(/^(accepted|completed)$/), command_id: expect.any(String) } });
	return result;
}
function queue(world: AsyncKeepWorld) {
	const response = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: "conversation:conversation_captain" });
	if (response.body.status !== "ok") throw new Error(JSON.stringify(response.body));
	return response.body;
}
async function admit(world: AsyncKeepWorld, text: string) {
	const { postCaptainUserMessageRoute } = await import("../../../../../server");
	return postCaptainUserMessageRoute(world.context, { sessionId: world.context.sessionId }, { client_command_id: world.ids.next("queued"), payload: { message_text: text, conversation_id: "conversation_captain", requested_by: requestedBy } }, { completion: "admitted" });
}
const shellCommand = (name: string) => `echo $$ > ${name}.pid; while [ ! -f ${name}.release ]; do sleep 0.02; done; printf '${name}-RESULT-%s' $((40+2))`;
async function shellPid(world: AsyncKeepWorld, name: string) {
	const file = join(world.db.session.project_root, `${name}.pid`);
	await until(() => existsSync(file), "the owned shell writes its PID");
	const pid = Number(readFileSync(file, "utf8").trim());
	expect(keepPidAlive(pid)).toBe(true);
	return pid;
}
const releaseShell = (world: AsyncKeepWorld, name: string) => writeFileSync(join(world.db.session.project_root, `${name}.release`), "release");
async function startFlow(world: AsyncKeepWorld, draft: Parameters<AsyncKeepWorld["saveGraph"]>[0]) {
	const saved = await world.saveGraph(draft);
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	if (!started.flowRunId) throw new Error(JSON.stringify(started));
	return started.flowRunId;
}
const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "FLOW-QUESTION" }).end("end").edge("in", "start", "ask").edge("out", "ask", "end").build();
const nodeGraph = () => createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reviewer" }] } }).start("start")
	.aiNode("worker", { context_mode: "fresh", initial_prompt: "NODE-WORK", teammate_ref: { teammateId: "reviewer" } }).end("end")
	.edge("in", "start", "worker").edge("out", "worker", "end").build();
async function stopFlow(world: AsyncKeepWorld, flowRunId: string) {
	const page = await world.flowRun(flowRunId);
	if (page?.status === "ok" && !["succeeded", "failed", "cancelled", "interrupted"].includes(page.flow_status)) await cancelFlowRunCommand(world.context, { flowRunId: flowRunId, clientCommandId: world.ids.next("cleanup"), requestedBy: { actorId: "actor_captain" } });
}

describe("async keep local Interrupt and Send now", () => {
	it.each([false, true])("async keep A1/R10, A1/R11: Interrupt releases Captain's foreground graph wait; its end waits for real input (background command: %s)", async (background) => {
		let saved!: Awaited<ReturnType<AsyncKeepWorld["saveGraph"]>>;
		const graphRequest = background ? 1 : 0;
		await withAsyncKeepWorld({ tag: "a1-graph-wait", script: (call) => background && call.index === 0
			? { tools: [tool("shell", "tool:shell.exec", { command: shellCommand("alongside_flow"), mode: "background" })] }
			: call.index === graphRequest ? { tools: [tool("run", "tool:graph.run", { graph_id: saved.graphId, graph_version_id: saved.graphVersionId })] } : { text: "FLOW-END-NOTED" } }, async (world) => {
			saved = await world.saveGraph(inputGraph());
			const original = world.sendCaptain("RUN AND WAIT");
			let flowRunId: string | undefined;
			try {
				await until(async () => (await readSessionPage(world.context)).active_flow_run_ids.length === 1, "Captain starts its foreground Flow");
				flowRunId = (await readSessionPage(world.context)).active_flow_run_ids[0]!;
				await until(async () => (await world.flowRun(flowRunId!))?.flow_status === "waiting_input", "the independent Flow waits");
				expect(await interrupt(world, world.model.requests[0]!.turnId!)).toMatchObject({ body: { status: "completed" } }); await original;
				expect(await captainStates(world)).toEqual(["interrupted"]);
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_input");
				// Interrupt releases only the foreground graph.run wait, never the independently running Flow.
				expect((await world.tools()).find(row => row.tool_id === "tool:graph.run")?.outcome).toBe("interrupted");
				if (background) { await shellPid(world, "alongside_flow"); releaseShell(world, "alongside_flow"); }
				const question = (await world.conversation()).pending_input_requests[0]!;
				await answerInputRequestCommand(world.context, { inputRequestId: question.input_request_id, answer: { text: "GO" }, clientCommandId: "a1_flow_answer", requestedBy: { actorId: "actor_captain" } });
				await until(async () => (await world.flowRun(flowRunId!))?.flow_status === "succeeded", "the Flow succeeds after the interrupted wait");
				// QUESTION-6(a): a Flow created before this Interrupt may finish, but its notice cannot open Captain.
				await until(() => queue(world).items.length === (background ? 2 : 1), "the old results are visible in Captain's queue");
				expect(await captainStates(world)).toEqual(["interrupted"]);
				expect(world.model.requests).toHaveLength(graphRequest + 1);
				const openingAt = world.model.requests.length;
				await world.sendCaptain("CHECK FLOW RESULT");
				expect(currentText(world.model.requests[openingAt]!)).toBe("CHECK FLOW RESULT");
				const report = expectInterruptOpening(world.model.requests[openingAt]!, world.model.requests[0]!.turnId!, "CHECK FLOW RESULT");
				expect(report).toContain("wait on graph.run but did not stop the Flow");
				expect(report).toContain("Any of that work still running continues, and its results arrive separately as runtime notices.");
				expect(report).toContain("runtime notice");
				expect(report.includes("background command")).toBe(background);
				expect(report).not.toContain("background agent");
				await until(async () => (await world.items()).some((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId), "the Flow end reaches Captain");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const notices = (await world.items()).filter((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId);
				expect(notices).toHaveLength(1);
				expect(notices[0]!.runtime_notice).toMatchObject({ status: "succeeded" });
				expect(world.model.requests.some((call) => requestItem(call, notices[0]!.item_id)?.text.includes("has ended: succeeded."))).toBe(true);
				const secondAt = world.model.requests.length;
				await world.sendCaptain("SECOND USER OPENING");
				expect(interruptReports(world.model.requests[secondAt]!)).toEqual([]);
				expect(await world.text()).not.toContain("The user interrupted your earlier Turn");
			} finally { if (background) releaseShell(world, "alongside_flow"); if (flowRunId) await stopFlow(world, flowRunId); else await world.closeComponents(); await original; }
		});
	});

	it.each([["captain", false], ["captain", true], ["teammate", false], ["teammate", true]] as const)("Interrupt opening for %s reports only actual work (background command: %s)", async (owner, background) => {
		await withAsyncKeepWorld({ tag: `interrupt-opening-${owner}-${background}`, teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => background && call.turnRequest === 1 && call.index === 0
			? { tools: [tool("shell", "tool:shell.exec", { command: shellCommand("opening"), mode: "background" })] }
			: call.turnRequest === 1 && call.request.input.findLast((item) => item.role_hint === "user" && item.layer === "owning_actor_history")?.text.includes("FIRST USER OPENING")
				? { tools: [tool("check", "tool:shell.exec", { command: "printf opening-check" })] } : { text: "ANSWER" } }, async (world) => {
			const conversationId = owner === "captain" ? "conversation_captain" : world.teammates.get("reviewer")!.conversationId;
			const send = (message: string) => owner === "captain" ? world.sendCaptain(message) : world.sendTeammate("reviewer", message);
			const held = world.model.holdRequest((call) => call.turnRequest === (background ? 2 : 1));
			const original = send("WORK BEFORE INTERRUPT");
			try {
				const old = await held.entered;
				if (background) await shellPid(world, "opening");
				expect(await interrupt(world, old.turnId!, conversationId)).toMatchObject({ body: { status: "completed" } });
				held.release(); await original;
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const firstAt = world.model.requests.length;
				await send("FIRST USER OPENING");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const first = world.model.requests[firstAt]!;
				expect(first).toBeDefined();
				expect(first.actorId).toBe(old.actorId);
				const report = expectInterruptOpening(first, old.turnId!, "FIRST USER OPENING");
				const openingCalls = world.model.requests.filter((call) => call.turnId === first.turnId);
				expect(openingCalls).toHaveLength(2);
				for (const call of openingCalls) expect(expectInterruptOpening(call, old.turnId!, "FIRST USER OPENING")).toBe(report);
				expect(report).not.toMatch(/graph\.run|Flow/);
				if (background) {
					expect(report).toContain("background command");
					expect(report).toContain("runtime notices");
				} else expect(report).not.toMatch(/background|results|notices/);
				expect(report).not.toContain("background agent");
				const secondAt = world.model.requests.length;
				await send("SECOND USER OPENING");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect(interruptReports(world.model.requests[secondAt]!)).toEqual([]);
				expect(await world.text(conversationId)).not.toContain("The user interrupted your earlier Turn");
			} finally { held.release(); if (background) releaseShell(world, "opening"); await original; }
		});
	});

	it("async keep A1/R5: Interrupt on the background Teammate's own page ends its task but leaves its background command alive", async () => {
		let commandStarted = false;
		await withAsyncKeepWorld({ tag: "a1-child-page", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => {
			if (call.actorId !== "actor_captain") {
				if (!commandStarted) {
					commandStarted = true;
					return { tools: [tool("shell", "tool:shell.exec", { command: shellCommand("child_interrupt"), mode: "background" })] };
				}
				return { text: "CHILD-END-NOTED" };
			}
			return call.index === 0 ? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "BACKGROUND-TASK", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } })] } : { text: "NOTED" };
		} }, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId !== "actor_captain" && call.turnRequest === 2);
			const original = world.sendCaptain("SPAWN BACKGROUND");
			try {
				const child = await held.entered;
				const pid = await shellPid(world, "child_interrupt");
				await original;
				const spawnId = (await world.tools()).find((row) => row.tool_id === "tool:agent.spawn")!.tool_invocation_id;
				expect(await interrupt(world, child.turnId!, child.request.provenance!.conversation_id!)).toMatchObject({ body: { status: "completed" } });
				expect((await world.turns(child.request.provenance!.conversation_id!))[0]!.status).toBe("interrupted");
				expect((await readSessionBackgroundAgents(world.context)).find((row) => row.agent_spawn_id === spawnId)).toMatchObject({ state: "interrupted" });
				expect(keepPidAlive(pid)).toBe(true);
				const commandId = (await world.tools(child.request.provenance!.conversation_id!)).find((row) => row.tool_id === "tool:shell.exec")!.tool_invocation_id;
				const processes = await world.processes();
				expect(processes.status === "ok" ? processes.processes.find((row) => row.operation_id === commandId) : undefined).toMatchObject({ state: "running" });
				held.release(); await world.waitForAgentsIdle();
				await until(async () => (await spawnNotices(world, spawnId)).length > 0, "Captain gets this child's end");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const notices = await spawnNotices(world, spawnId);
				expect(notices).toHaveLength(1);
				expect(notices[0]!.runtime_notice).toMatchObject({ child_turn_id: child.turnId, child_status: "interrupted" });
				expect(world.model.requests.some((call) => Boolean(requestItem(call, notices[0]!.item_id)))).toBe(true);
				releaseShell(world, "child_interrupt");
				await until(() => !keepPidAlive(pid), "the child command exits only after its own release");
				// Do not freeze K7's automatic notice Turn after the Teammate was interrupted.
				await world.sendTeammate("reviewer", "CHECK COMMAND RESULT");
				await world.waitForAgentsIdle();
			} finally { held.release(); releaseShell(world, "child_interrupt"); await original; }
		});
	});

	it("async keep A2/R13: an unanswered background-result notice is carried again after Send now replaces its Turn", async () => {
		const resultText = ["UNREAD", "BACKGROUND", 6 * 7].join("-");
		await withAsyncKeepWorld({ tag: "a2-unread-notice", script: (call) => call.actorId !== "actor_captain" ? { text: resultText } : call.index === 0 ? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "BACKGROUND-TASK", mode: "background" })] } : { text: "CAPTAIN-ANSWER" } }, async (world) => {
			const childHold = world.model.holdRequest((call) => call.actorId !== "actor_captain");
			await world.sendCaptain("START BACKGROUND");
			const spawnId = (await world.tools()).find((row) => row.tool_id === "tool:agent.spawn")!.tool_invocation_id;
			const noticeHold = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 1);
			try {
				await childHold.entered; childHold.release();
				const notice = await noticeHold.entered;
				const firstDelivery = (await spawnNotices(world, spawnId))[0]!;
				expect(requestItem(notice, firstDelivery.item_id)?.text).toContain(resultText);
				expect(sendNow(world, notice.turnId!, "REPLACEMENT INPUT").http_status).toBe(200); await world.context.interruptExecutionService!.waitForIdle();
				noticeHold.release(); await world.waitForCaptainIdle();
				await until(async () => (await world.turns()).some((turn) => turn.turn_id !== notice.turnId && turn.input_item?.body.kind === "text" && turn.input_item.body.text === "REPLACEMENT INPUT" && turn.status === "completed"), "the replacement completes");
				await world.waitForAgentsIdle();
				// The same source may be delivered into the replacement or a later Turn; both preserve this cell.
				const replayedInputs = async () => {
					const deliveries = (await spawnNotices(world, spawnId)).filter((item) => item.item_id !== firstDelivery.item_id);
					return world.model.requests.filter((call) => call.index > notice.index && call.actorId === "actor_captain" && call.turnId !== notice.turnId)
						.flatMap((call) => call.request.input.filter((item) => deliveries.some((delivery) => delivery.item_id === item.provenance?.ref)));
				};
				await until(async () => (await replayedInputs()).length > 0, "the same spawn gets a fresh delivery after replacement");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect((await replayedInputs()).some((item) => item.text.includes(resultText))).toBe(true);
			} finally { noticeHold.release(); childHold.release(); }
		});
	});
	it("async keep A2/R1, A2/R12: Send now replaces Captain and preserves the queued message order", async () => {
		await withAsyncKeepWorld({ tag: "a2-captain-queue", script: (call) => ({ text: `ANSWER ${currentText(call)}` }) }, async (world) => {
			const held = world.model.holdRequest((call) => call.index === 0);
			const original = world.sendCaptain("ORIGINAL");
			try {
				const first = await held.entered;
				await admit(world, "QUEUED-B"); await admit(world, "QUEUED-C");
				expect(sendNow(world, first.turnId!, "REPLACEMENT").http_status).toBe(200);
				await world.context.interruptExecutionService!.waitForIdle();
				await until(async () => (await captainStates(world)).join() === "interrupted,completed,completed,completed", "replacement and remaining queue complete");
				const turns = await world.turns();
				expect(turns.map((turn) => turn.input_item?.body.kind === "text" ? turn.input_item.body.text : "")).toEqual(["ORIGINAL", "REPLACEMENT", "QUEUED-B", "QUEUED-C"]);
				expect(world.model.requests.filter((call) => call.turnRequest === 1).map((call) => call.turnId)).toEqual(turns.map((turn) => turn.turn_id));
			} finally { held.release(); await original; }
		});
	});

	it("async keep A2/R12: Run now selects one held message and leaves its siblings in their original order", async () => {
		await withAsyncKeepWorld({ tag: "a2-run-now", script: () => ({ text: "ANSWER" }) }, async (world) => {
			const held = world.model.holdRequest((call) => call.index === 0);
			const original = world.sendCaptain("ORIGINAL");
			try {
				const first = await held.entered;
				for (const text of ["B", "C", "D"]) await admit(world, text);
				await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "hold" }, { client_command_id: "hold_a2", payload: { queue_scope: "conversation:conversation_captain", expected_snapshot_event_seq: queue(world).snapshot_event_seq, requested_by: requestedBy } });
				const before = queue(world);
				expect(before.held).toBe(true);
				expect(before.items.map((row) => row.kind === "input" ? row.preview_parts.filter((part) => part.type === "text").map((part) => part.text).join("") : "wrong kind")).toEqual(["B", "C", "D"]);
				const selected = before.items[1]!;
				const result = postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, { client_command_id: "run_selected", payload: { queue_scope: before.queue_scope, target_command_id: selected.command_id, expected_snapshot_event_seq: before.snapshot_event_seq, expected_turn_id: first.turnId!, requested_by: requestedBy } });
				expect(result).toMatchObject({ http_status: 200, body: { status: expect.stringMatching(/^(accepted|completed)$/), command_id: expect.any(String) } });
				await world.context.interruptExecutionService!.waitForIdle();
				await until(async () => (await captainStates(world)).join() === "interrupted,completed", "selected message completes");
				expect(queue(world).items.map((item) => item.command_id)).toEqual([before.items[0]!.command_id, before.items[2]!.command_id]);
				expect((await world.turns())[1]!.input_item_id).toBe(selected.kind === "input" ? selected.input_item_id : "wrong kind");
				await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "release" }, { client_command_id: "release_a2", payload: { queue_scope: before.queue_scope, expected_snapshot_event_seq: queue(world).snapshot_event_seq, requested_by: requestedBy } });
				await until(async () => (await captainStates(world)).join() === "interrupted,completed,completed,completed", "siblings complete after Release");
				expect((await world.turns()).slice(1).map((turn) => turn.input_item?.body.kind === "text" ? turn.input_item.body.text : "")).toEqual(["C", "B", "D"]);
			} finally { held.release(); await original; }
		});
	});

	it.each(["interrupt", "send_now"] as const)("async keep A1/R6, A2/R6: %s stops the actual foreground command before further work", async (action) => {
		// The command ignores SIGTERM, so its cleanup waits out the supervisor's grace period before SIGKILL: a stable window in which
		// the old command is still alive while the cleanup is in flight.
		let pid = 0;
		let aliveAtReplacementRequest: boolean | undefined;
		await withAsyncKeepWorld({ tag: `a1-a2-shell-${action}`, script: (call) => {
			if (call.index === 0) return { tools: [tool("shell", "tool:shell.exec", { command: `trap '' TERM; ${shellCommand("foreground")}` })] };
			// The replacement Turn's first actual model request: is the old command still alive at this moment?
			if (action === "send_now" && call.index === 1) aliveAtReplacementRequest = keepPidAlive(pid);
			return { text: "NEW-ANSWER" };
		} }, async (world) => {
			const original = world.sendCaptain("FOREGROUND");
			try {
				pid = await shellPid(world, "foreground");
				const oldTurn = world.model.requests[0]!.turnId!;
				const shell = (await world.tools()).find((row) => row.tool_id === "tool:shell.exec")!;
				if (action === "interrupt") expect(await interrupt(world, oldTurn)).toMatchObject({ body: { status: "completed" } });
				else { expect(sendNow(world, oldTurn, "REPLACEMENT").http_status).toBe(200); await world.context.interruptExecutionService!.waitForIdle(); }
				await until(() => !keepPidAlive(pid), "the foreground PID exits");
				await original;
				const row = (await world.tools()).find((entry) => entry.tool_invocation_id === shell.tool_invocation_id)!;
				// Interrupt may end the call either way; Send now's call ends interrupted.
				if (action === "send_now") expect(row.outcome).toBe("interrupted");
				else expect(["interrupted", "cancelled"]).toContain(row.outcome);
				if (action === "send_now") {
					await until(async () => (await captainStates(world)).join() === "interrupted,completed", "the replacement Turn completes");
					// The cleanup finished before the replacement started: the old command was gone when its first request arrived.
					expect(aliveAtReplacementRequest).toBe(false);
				}
				else expect(await captainStates(world)).toEqual(["interrupted"]);
				// A real input gives any incorrectly owed end notice a chance even if Interrupt defers automatic delivery.
				await world.sendCaptain("CHECK THE FOREGROUND COMMAND AFTER INTERRUPT");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect(world.model.requests.some((call) => currentText(call) === "CHECK THE FOREGROUND COMMAND AFTER INTERRUPT")).toBe(true);
				expect((await world.items()).filter((item) => item.runtime_notice)).toEqual([]);
				expect(world.model.requests.flatMap((call) => call.request.input).filter((item) => item.text.startsWith("[Runtime notice") && item.text.includes(shell.tool_invocation_id))).toEqual([]);
			} finally { releaseShell(world, "foreground"); await original; }
		});
	});

	it("async keep A2/R4: the foreground child ends with the old Turn and its late result never reaches the replacement", async () => {
		await withAsyncKeepWorld({ tag: "a2-foreground-child", script: (call) => call.actorId !== "actor_captain" ? { text: "LATE-CHILD-RESULT" } : call.index === 0 ? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "CHILD-TASK" })] } : { text: "REPLACEMENT-ANSWER" } }, async (world) => {
			const childHold = world.model.holdRequest((call) => call.actorId !== "actor_captain");
			const original = world.sendCaptain("START CHILD");
			try {
				const child = await childHold.entered;
				const parent = world.model.requests[0]!;
				expect(sendNow(world, parent.turnId!, "REPLACEMENT").http_status).toBe(200);
				await world.context.interruptExecutionService!.waitForIdle();
				await until(async () => (await captainStates(world)).join() === "interrupted,completed", "replacement completes while the old child is held");
				const childTurn = (await world.turns(child.request.provenance!.conversation_id!))[0]!;
				expect(childTurn.status).toBe("interrupted");
				const spawnId = (await world.tools()).find((row) => row.tool_id === "tool:agent.spawn")!.tool_invocation_id;
				childHold.release(); await original; await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				await world.sendCaptain("CHECK THE CHILD AFTER ITS LATE RETURN");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				expect(world.model.requests.some((call) => currentText(call) === "CHECK THE CHILD AFTER ITS LATE RETURN")).toBe(true);
				expect(await spawnNotices(world, spawnId)).toEqual([]);
				expect(world.model.requests.flatMap((call) => call.request.input).filter((item) => item.text.startsWith("[Runtime notice") && item.text.includes(spawnId))).toEqual([]);
				const replacementCalls = world.model.requests.filter((call) => call.actorId === "actor_captain" && call.turnId !== parent.turnId);
				for (const call of replacementCalls) for (const item of call.request.input.filter((input) => input.tool_result?.toolCallId === "spawn")) {
					expect(item.tool_result?.modelText ?? JSON.stringify(item.tool_result?.structured)).not.toContain("LATE-CHILD-RESULT");
				}
			} finally { childHold.release(); await original; }
		});
	});

	it("async keep A1/R5: Interrupt of the launcher leaves its background child running and the result is told once", async () => {
		await withAsyncKeepWorld({ tag: "a1-background-launcher", script: (call) => call.actorId !== "actor_captain" ? { text: "BACKGROUND-CHILD-ANSWER" } : call.index === 0 ? { tools: [tool("spawn", "tool:agent.spawn", { prompt: "BACKGROUND-TASK", mode: "background" })] } : { text: "CAPTAIN-ANSWER" } }, async (world) => {
			const childHold = world.model.holdRequest((call) => call.actorId !== "actor_captain");
			const parentHold = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 2);
			const original = world.sendCaptain("START CHILD");
			try {
				const child = await childHold.entered;
				const parent = await parentHold.entered;
				const spawnId = (await world.tools()).find((row) => row.tool_id === "tool:agent.spawn")!.tool_invocation_id;
				expect(await interrupt(world, parent.turnId!)).toMatchObject({ body: { status: "completed" } });
				expect((await world.turns(child.request.provenance!.conversation_id!))[0]!.status).toBe("running");
				parentHold.release(); await original;
				childHold.release(); await world.waitForAgentsIdle();
				await until(() => queue(world).items.length === 1, "the old child's result waits visibly after Interrupt");
				expect(await captainStates(world)).toEqual(["interrupted"]);
				expect(world.model.requests.filter(call => call.actorId === "actor_captain")).toHaveLength(2);
				await world.sendCaptain("CHECK CHILD RESULT");
				const opening = world.model.requests.filter(call => call.actorId === "actor_captain")[2]!;
				expect(currentText(opening)).toBe("CHECK CHILD RESULT");
				const report = expectInterruptOpening(opening, parent.turnId!, "CHECK CHILD RESULT");
				expect(report).toContain("background agents");
				expect(report).not.toMatch(/graph\.run|Flow|background commands/);
				await until(async () => (await spawnNotices(world, spawnId)).length > 0, "the background child's result reaches Captain");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const notices = await spawnNotices(world, spawnId);
				expect(notices).toHaveLength(1);
				expect(notices[0]!.runtime_notice).toMatchObject({ child_turn_id: child.turnId, child_status: "completed" });
				expect(world.model.requests.filter((call) => call.turnId !== parent.turnId).some((call) => requestItem(call, notices[0]!.item_id)?.text.includes("BACKGROUND-CHILD-ANSWER"))).toBe(true);
			} finally { parentHold.release(); childHold.release(); await original; }
		});
	});

	it.each(["interrupt", "send_now"] as const)("async keep A1/R11, A2/R11: %s cancels the questionnaire rather than answering it", async (action) => {
		await withAsyncKeepWorld({ tag: `a1-a2-question-${action}`, script: (call) => call.index === 0 ? { tools: [tool("question", "tool:user.input_request", questionnaireArgs("QUESTION-TO-CANCEL"))] } : { text: "REPLACEMENT-ANSWER" } }, async (world) => {
			const original = world.sendCaptain("ASK ME");
			try {
				await until(async () => (await world.conversation()).pending_input_requests.length === 1, "the questionnaire waits");
				const id = world.model.requests[0]!.turnId!;
				if (action === "interrupt") expect(await interrupt(world, id)).toMatchObject({ body: { status: "completed" } });
				else { sendNow(world, id, "REPLACEMENT"); await world.context.interruptExecutionService!.waitForIdle(); }
				await original;
				expect((await world.conversation()).pending_input_requests).toEqual([]);
				const question = (await world.tools()).find((row) => row.tool_id === "tool:user.input_request")!;
				expect(["cancelled", "interrupted"]).toContain(question.outcome);
				expect(question.input_request?.answer).toBeUndefined();
				if (action === "send_now") await until(async () => (await captainStates(world)).join() === "interrupted,completed", "replacement answers the new message");
			} finally { await original; }
		});
	});

	it("async keep A2/R3: Send now replaces the node Turn on the same node visit without pausing the Flow", async () => {
		await withAsyncKeepWorld({ tag: "a2-node", teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => call.request.provenance?.node_run_id ? { tools: [tool("complete", "tool:ai_node.complete", { text: call.index === 0 ? "OBSOLETE" : "NEW-NODE-RESULT" })] } : { text: "NOTED" } }, async (world) => {
			const held = world.model.holdRequest((call) => Boolean(call.request.provenance?.node_run_id));
			const flowRunId = await startFlow(world, nodeGraph());
			const running = world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			try {
				const old = await held.entered;
				const { conversation_id: conversationId, node_run_id: nodeRunId } = old.request.provenance!;
				expect(sendNow(world, old.turnId!, "REPLACE NODE TASK", conversationId!, nodeRunId).http_status).toBe(200);
				await world.context.interruptExecutionService!.waitForIdle();
				held.release(); await running;
				await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "replacement completes the same node and Flow");
				const turns = await world.turns(conversationId!);
				expect(turns.map((turn) => turn.status)).toEqual(["interrupted", "completed"]);
				expect(turns.every((turn) => turn.node_run_id === nodeRunId)).toBe(true);
				const page = await world.flowRun(flowRunId);
				expect(page?.node_results.find((result) => result.graph_node_id === "worker")?.result_preview.text).toContain("NEW-NODE-RESULT");
			} finally { held.release(); await stopFlow(world, flowRunId); await running; }
		});
	});

	it("async keep A2/R9, A2/R10, A2/R13, A2/R14: earlier reminder, background command and Flow survive Send now and each notify normally", async () => {
		let saved!: Awaited<ReturnType<AsyncKeepWorld["saveGraph"]>>;
		await withAsyncKeepWorld({ tag: "a2-earlier-sources", script: (call) => {
			if (call.index === 0) return { tools: [tool("reminder", "tool:captain.reminder_set", { delay_seconds: 120, note: "EARLIER-REMINDER" }), tool("shell", "tool:shell.exec", { command: shellCommand("earlier"), mode: "background" })] };
			return { text: "ANSWER" };
		} }, async (world) => {
			saved = await world.saveGraph(inputGraph());
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "earlier_flow", requestedBy: { actorId: "actor_captain" } });
			const flowRunId = started.flowRunId!;
			await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			await world.sendCaptain("CREATE EARLIER SOURCES");
			const pid = await shellPid(world, "earlier");
			const shellId = (await world.tools()).find((row) => row.tool_id === "tool:shell.exec")!.tool_invocation_id;
			const reminderId = (await world.tools()).find((row) => row.reminder)!.reminder!.reminder_id;
			const held = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 1);
			const original = world.sendCaptain("INTERRUPTED LATER TASK");
			try {
				const old = await held.entered;
				expect(sendNow(world, old.turnId!, "REPLACEMENT").http_status).toBe(200); await world.context.interruptExecutionService!.waitForIdle();
				expect(keepPidAlive(pid)).toBe(true);
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_input");
				expect((await world.tools()).find((row) => row.reminder?.reminder_id === reminderId)?.reminder?.state).toBe("pending");
				held.release(); await original;
				releaseShell(world, "earlier");
				await until(() => !keepPidAlive(pid), "earlier background command ends normally");
				const question = (await world.conversation()).pending_input_requests[0]!;
				await answerInputRequestCommand(world.context, { inputRequestId: question.input_request_id, answer: { text: "FLOW-CONTINUES" }, clientCommandId: "earlier_flow_answer", requestedBy: { actorId: "actor_captain" } });
				expect((await world.flowRun(flowRunId))?.flow_status).toBe("succeeded");
				world.clock.advanceBy(121_000); checkCaptainReminders(world.context);
				await until(async () => {
					const items = await world.items();
					return items.some((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId)
						&& items.some((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shellId))
						&& items.some((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.reminders.some((entry) => entry.reminder_id === reminderId));
				}, "all earlier sources notify after Send now");
				await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
				const delivered = await world.items();
				const flowNotices = delivered.filter((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId);
				expect(flowNotices).toHaveLength(1);
				expect(world.model.requests.some((call) => requestItem(call, flowNotices[0]!.item_id)?.text.includes("has ended: succeeded."))).toBe(true);
				const commandNotices = delivered.filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shellId));
				const reminderNotices = delivered.filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.reminders.some((entry) => entry.reminder_id === reminderId));
				expect(commandNotices).toHaveLength(1); expect(reminderNotices).toHaveLength(1);
				expect(commandNotices[0]!.body.kind === "text" ? commandNotices[0]!.body.text : "").toContain("Last of stdout:\nearlier-RESULT-42");
				expect(world.model.requests.map((call) => requestItem(call, commandNotices[0]!.item_id)).find((item) => item?.text.includes("Last of stdout:\nearlier-RESULT-42"))).toBeDefined();
				for (const notice of [...commandNotices, ...reminderNotices]) expect(world.model.requests.some((call) => Boolean(requestItem(call, notice.item_id)))).toBe(true);
			} finally { held.release(); releaseShell(world, "earlier"); await stopFlow(world, flowRunId); await original; }
		});
	});
});
