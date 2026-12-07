import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postCaptainTurnControlRoute } from "../../../../../server/runtime/commandHandlers";
import { answerInputRequestCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { resumeRecoveredCaptainAndAgentWork, runCaptainStartupDeliveries } from "../../../../../server/bootstrap/start";
import { listOwedFlowRunTerminalNotices, prepareSessionRuntimeStartup } from "../../../../../storage";
import { type ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { nodeCommand } from "../../../../support/harnesses/appServerHarness";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// WP19 / REFACTOR-ASYNC-20261113, G5 without Stop/Kill. Real in-flight snapshots and startup recovery;
// only provider replies are scripted. Every original and recovered DB ends with assertAsyncStoreSound.
// G5/R6 is covered by async-keep-restart.test.ts, E4/R6; it is not duplicated here.
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 15_000, intervalMs: 10 });
const requestItem = (call: KeepRequest, itemId: string) => call.request.input.find((item) => item.provenance?.ref === itemId);
const backgroundCommand = `exec ${nodeCommand(`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
appendFileSync("launches.log", "launch\\n");
writeFileSync("background.pid", String(process.pid));
while (!existsSync("background.release")) await Bun.sleep(20);
process.stdout.write("RESULT-42");
`)}`;
async function settled(world: AsyncKeepWorld) { await world.waitForCaptainIdle(); await world.waitForAgentsIdle(); }
async function startLikeTheHost(world: AsyncKeepWorld) {
	await resumeRecoveredCaptainAndAgentWork(world.context, world.recovery);
	await runCaptainStartupDeliveries(world.context);
}
function resume(world: AsyncKeepWorld, turnId: string, teammateId?: string) {
	const teammate = teammateId ? world.teammates.get(teammateId)! : undefined;
	const conversationId = teammate?.conversationId ?? "conversation_captain";
	const body = { client_command_id: world.ids.next("resume"), payload: { conversation_id: conversationId, requested_by: { actor_id: teammate?.actorId ?? "actor_captain", conversation_id: conversationId } } };
	if (teammate) return handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/agent-turns/${turnId}/resume`, body: JSON.stringify(body) }).then((response) => {
		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({ status: "completed", command_type: "agent_turn.resume" });
	});
	return postCaptainTurnControlRoute(world.context, { sessionId: world.context.sessionId, turnId }, body, "resume").then((response) => {
		expect(response).toMatchObject({ http_status: 200, body: { status: "completed", command_type: "captain_turn.resume" } });
	});
}
function queueInputs(world: AsyncKeepWorld, conversationId = "conversation_captain") {
	const response = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${conversationId}` });
	if (response.body.status !== "ok") throw new Error(JSON.stringify(response.body));
	return response.body.items.flatMap((item) => item.kind === "input" ? [item.input_item_id] : []);
}
async function expectOneNoticeTurn(world: AsyncKeepWorld, itemId: string, conversationId = "conversation_captain") {
	// Count carrier Turns, including a retry if one ever reuses this exact input; Item uniqueness alone is insufficient.
	const carriers = (await world.turns(conversationId)).filter((turn) => turn.input_item_id === itemId);
	expect(carriers).toHaveLength(1);
	expect(carriers[0]!.status).toBe("completed");
	expect(world.model.requests.some((call) => call.turnId === carriers[0]!.turn_id && requestItem(call, itemId))).toBe(true);
	return carriers[0]!;
}

describe("async keep Resume without Stop or Kill", () => {
	it.each([
		["captain", "lost"], ["reviewer", "lost"], ["captain", "finished"], ["reviewer", "finished"],
	] as const)("async keep G5/R7, G5/R9, G5/R13: %s's %s background command and due reminder wait behind Resume without replay", async (owner, ending) => {
		await withAsyncKeepWorld({ tag: `g5-notices-${owner}-${ending}`, teammates: [teammateDefinition("reviewer", "Reviewer")], script: (call) => call.index === 0 ? { tools: [
			tool("background", "tool:shell.exec", { command: backgroundCommand, mode: "background" }),
			tool("reminder", "tool:captain.reminder_set", { delay_seconds: 120, note: "RESUME-REMINDER-NOTE" }),
		] } : { text: "ORIGINAL ANSWER" } }, async (world) => {
			const conversationId = owner === "captain" ? "conversation_captain" : world.teammates.get(owner)!.conversationId;
			const held = world.model.holdRequest((call) => call.turnRequest === 2);
			const original = owner === "captain" ? world.sendCaptain("START BACKGROUND WORK") : world.sendTeammate(owner, "START BACKGROUND WORK");
			try {
				const inFlight = await held.entered;
				await until(() => existsSync(join(world.db.session.project_root, "background.pid")), "the real background process starts");
				const tools = await world.tools(conversationId);
				const shellId = tools.find((row) => row.tool_id === "tool:shell.exec")!.tool_invocation_id;
				const reminderId = tools.find((row) => row.reminder)!.reminder!.reminder_id;
				if (ending === "finished") {
					writeFileSync(join(world.db.session.project_root, "background.release"), "release");
					await until(async () => {
						const page = await world.processes();
						return page.status === "ok" && page.processes.some((row) => row.operation_id === shellId && row.state === "exited");
					}, "the original command publishes its real normal exit before the snapshot");
				}
				world.clock.advanceBy(121_000);
				const noticeStarts: Array<{ turnId: string | undefined; retryStatus: string | undefined }> = [];
				let copy!: AsyncKeepWorld;
				copy = await world.snapshotAndRecover(async (call) => {
					const retry = (await copy.turns(conversationId)).find((turn) => turn.retry_of_turn_id === inFlight.turnId);
					if (call.turnId !== retry?.turn_id) noticeStarts.push({ turnId: call.turnId, retryStatus: retry?.status });
					return { text: "RECOVERED ANSWER" };
				});
				await startLikeTheHost(copy); await settled(copy);
				expect((await copy.conversation(conversationId)).retryable_interrupted_turn_id).toBe(inFlight.turnId);
				const pending = queueInputs(copy, conversationId);
				expect(pending.length).toBeGreaterThan(0);
				// Startup has scanned the due sources and driven the queue; only then check the pending Resume barrier.
				expect(copy.model.requests).toEqual([]);
				const retryHeld = copy.model.holdRequest(() => true);
				const retrying = resume(copy, inFlight.turnId!, owner === "captain" ? undefined : owner);
				void retrying.catch(() => undefined);
				try {
					const retryCall = await retryHeld.entered;
					expect(pending.filter((itemId) => requestItem(retryCall, itemId))).toEqual([]);
					expect(copy.model.requests.map((call) => call.turnId)).toEqual([retryCall.turnId]);
					retryHeld.release(); await retrying;
					await until(async () => queueInputs(copy, conversationId).length === 0, "the queued notices run after the retry");
					await settled(copy);
					const turns = await copy.turns(conversationId);
					const retryTurn = turns.find((turn) => turn.retry_of_turn_id === inFlight.turnId)!;
					expect(retryTurn).toMatchObject({ status: "completed", input_item_id: turns[0]!.input_item_id });
					expect(noticeStarts.length).toBeGreaterThan(0);
					expect(noticeStarts.every((start) => start.retryStatus === "completed")).toBe(true);
					for (const call of copy.model.requests.filter((call) => call.turnId === retryTurn.turn_id)) expect(pending.filter((itemId) => requestItem(call, itemId))).toEqual([]);
					const items = await copy.items(conversationId);
					const commandNotices = items.filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shellId));
					const reminderNotices = items.filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.reminders.some((entry) => entry.reminder_id === reminderId));
					expect(commandNotices).toHaveLength(1); expect(reminderNotices).toHaveLength(1);
					for (const notice of [...new Map([...commandNotices, ...reminderNotices].map((item) => [item.item_id, item])).values()]) {
						const carrier = await expectOneNoticeTurn(copy, notice.item_id, conversationId);
						expect(turns.findIndex((turn) => turn.turn_id === carrier.turn_id)).toBeGreaterThan(turns.indexOf(retryTurn));
					}
					expect(copy.model.requests.some((call) => requestItem(call, commandNotices[0]!.item_id)?.text.includes(ending === "lost" ? "was lost" : "Last of stdout:\nRESULT-42"))).toBe(true);
					expect(copy.model.requests.some((call) => requestItem(call, reminderNotices[0]!.item_id)?.text.includes("RESUME-REMINDER-NOTE"))).toBe(true);
					expect(readFileSync(join(copy.db.session.project_root, "launches.log"), "utf8").trim().split("\n")).toEqual(["launch"]);
					expect([...new Set((await copy.tools(conversationId)).filter((row) => row.tool_id === "tool:shell.exec").map((row) => row.tool_invocation_id))]).toEqual([shellId]);
					expect([...new Set((await copy.tools(conversationId)).filter((row) => row.reminder).map((row) => row.reminder!.reminder_id))]).toEqual([reminderId]);
				} finally { retryHeld.release(); await retrying; }
			} finally {
				// The saved image is the recovery subject. Close the old generation before releasing
				// its reply, so cleanup does not launch an unrelated normal due-reminder Turn.
				await world.closeComponents(); await original;
			}
		});
	});

	it("async keep G5/R13: the retry receives its own new background command result within that retry Turn", async () => {
		await withAsyncKeepWorld({ tag: "g5-retry-own", script: () => ({ text: "ORIGINAL ANSWER" }) }, async (world) => {
			const held = world.model.holdRequest(() => true);
			const original = world.sendCaptain("CUT IN A MODEL CALL");
			try {
				const inFlight = await held.entered;
				const copy = await world.snapshotAndRecover((call) => call.index === 0 ? { tools: [
					tool("new_background", "tool:shell.exec", { command: "echo $$ > retry.pid; while [ ! -f retry.release ]; do sleep 0.02; done; printf 'RETRY-RESULT-%s' $((6*7))", mode: "background" }),
				] } : call.turnRequest === 2 ? { tools: [requestCheckpoint()] } : { text: "RETRY FINISHED" });
				await startLikeTheHost(copy); await settled(copy);
				expect((await copy.conversation()).retryable_interrupted_turn_id).toBe(inFlight.turnId);
				const retryHeld = copy.model.holdRequest((call) => call.turnRequest === 2);
				const retrying = resume(copy, inFlight.turnId!); void retrying.catch(() => undefined);
				try {
					await retryHeld.entered;
					await until(() => existsSync(join(copy.db.session.project_root, "retry.pid")), "the retry starts its own real command");
					const shellId = (await copy.tools()).find((row) => row.tool_id === "tool:shell.exec")!.tool_invocation_id;
					writeFileSync(join(copy.db.session.project_root, "retry.release"), "release");
					await until(() => Boolean(copy.db.sqlite.prepare("SELECT 1 FROM shell_processes process JOIN operations operation ON operation.operation_id=process.process_ref WHERE operation.operation_status='finished'").get()), "retry command really exited");
					retryHeld.release();
					await retrying; await settled(copy);
					const retryTurn = (await copy.turns()).find((turn) => turn.retry_of_turn_id === inFlight.turnId)!;
					expect(retryTurn.status).toBe("completed");
					const notices = (await copy.items()).filter((item) => item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((entry) => entry.launching_operation_id === shellId));
					expect(notices).toHaveLength(1);
					const notice = notices[0]!;
					expect(copy.model.requests.some((call) => call.turnId === retryTurn.turn_id && requestItem(call, notice.item_id)?.text.includes("Last of stdout:\nRETRY-RESULT-42"))).toBe(true);
					expect((await copy.turns()).filter((turn) => turn.input_item_id === notice.item_id)).toEqual([]);
				} finally { retryHeld.release(); writeFileSync(join(copy.db.session.project_root, "retry.release"), "release"); await retrying; }
			} finally { held.release(); await original; }
		});
	});

	it.each(["before_resume", "during_retry"] as const)("async keep G5/R14: a Flow ending %s reaches Captain once through the proper carrier", async (timing) => {
		await withAsyncKeepWorld({ tag: `g5-flow-${timing}`, script: () => ({ text: "ORIGINAL ANSWER" }) }, async (world) => {
			prepareSessionRuntimeStartup(world.db);
			writeFileSync(join(world.db.session.project_root, "checkpoint.txt"), "READ A REAL FILE");
			const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "FINISH THE FLOW" }).end("end").edge("in", "start", "ask").edge("out", "ask", "end").build());
			const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "resume_flow", requestedBy: { actorId: "actor_captain" } });
			const flowRunId = started.flowRunId!;
			await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
			const held = world.model.holdRequest(() => true);
			const original = world.sendCaptain("REQUEST CUT BY RESTART");
			try {
				const inFlight = await held.entered;
				const noticeStarts: Array<{ turnId: string | undefined; retryStatus: string | undefined }> = [];
				let copy!: AsyncKeepWorld;
				copy = await world.snapshotAndRecover(async (call) => {
					const retry = (await copy.turns()).find((turn) => turn.retry_of_turn_id === inFlight.turnId);
					if (call.turnId !== retry?.turn_id) noticeStarts.push({ turnId: call.turnId, retryStatus: retry?.status });
					return timing === "during_retry" && call.index === 0 ? { tools: [tool("checkpoint", "tool:file.read", { path: "checkpoint.txt" })] } : { text: "RECOVERED ANSWER" };
				});
				await startLikeTheHost(copy); await settled(copy);
				expect((await copy.conversation()).retryable_interrupted_turn_id).toBe(inFlight.turnId);
				const finishFlow = async () => {
					expect((await copy.flowRun(flowRunId))?.flow_status).toBe("paused");
					expect(await resumeFlowRunCommand(copy.context, { flowRunId: flowRunId, clientCommandId: copy.ids.next("continue"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
					const question = (await copy.conversation()).pending_input_requests[0]!;
					expect(await answerInputRequestCommand(copy.context, { inputRequestId: question.input_request_id, answer: { text: "GO" }, clientCommandId: copy.ids.next("answer"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
					await until(async () => (await copy.flowRun(flowRunId))?.flow_status === "succeeded", "the recovered Flow completes normally");
				};
				if (timing === "before_resume") { await finishFlow(); await settled(copy); expect(copy.model.requests).toEqual([]); expect(queueInputs(copy)).toEqual([]); expect(listOwedFlowRunTerminalNotices(copy.db).map((notice) => notice.flow_run_id)).toEqual([flowRunId]); }
				const retryHeld = copy.model.holdRequest(() => true);
				const retrying = resume(copy, inFlight.turnId!); void retrying.catch(() => undefined);
				try {
					const retryCall = await retryHeld.entered;
					if (timing === "during_retry") await finishFlow();
					retryHeld.release(); await retrying; await settled(copy);
					const notices = (await copy.items()).filter((item) => item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === flowRunId);
					expect(notices).toHaveLength(1);
					const notice = notices[0]!;
					expect(notice.runtime_notice).toMatchObject({ status: "succeeded" });
					const carryingRequests = copy.model.requests.filter((call) => requestItem(call, notice.item_id));
					expect(carryingRequests.length).toBeGreaterThan(0);
					expect(carryingRequests.every((call) => requestItem(call, notice.item_id)!.text.includes("has ended: succeeded."))).toBe(true);
					expect(carryingRequests.every((call) => call.turnId === retryCall.turnId)).toBe(true);
					expect((await copy.turns()).filter((turn) => turn.input_item_id === notice.item_id)).toEqual([]);
					if (timing === "before_resume") {
						// A real source epoch activates the reopen gate: Resume is the opening,
						// so the owed Flow end follows its report inside that retry, not a separate Turn.
						expect(noticeStarts).toEqual([]);
						const reports = retryCall.request.input.flatMap((item, index) => item.text.includes("The user chose Resume.") ? [index] : []);
						expect(reports).toHaveLength(1);
						expect(retryCall.request.input.findIndex((item) => item.provenance?.ref === notice.item_id)).toBeGreaterThan(reports[0]!);
					}
				} finally { retryHeld.release(); await retrying; }
			} finally { held.release(); await original; }
		});
	});

	it("async keep G5/R11: a pending questionnaire offers no Resume after restart", async () => {
		await withAsyncKeepWorld({ tag: "g5-wait-questionnaire", script: (call) => call.turnRequest === 1 ? { tools: [tool("wait", "tool:user.input_request", questionnaireArgs("SURVIVES RESTART"))] } : { text: "WAIT FINISHED" } }, async (world) => {
			const original = world.sendCaptain("WAIT FOR ME");
			try {
				await until(async () => (await world.conversation()).pending_input_requests.length === 1, "the actual questionnaire starts");
				const questionId = (await world.conversation()).pending_input_requests[0]!.input_request_id;
				const copy = await world.snapshotAndRecover(() => ({ text: "ANSWER RECEIVED" }));
				await startLikeTheHost(copy); await settled(copy);
				expect((await copy.conversation()).retryable_interrupted_turn_id).toBeUndefined();
				expect(copy.model.requests).toEqual([]);
				expect((await copy.conversation()).pending_input_requests.map((row) => row.input_request_id)).toEqual([questionId]);
				expect((await copy.turns())[0]?.status).toBe("waiting_input");
				expect(await answerInputRequestCommand(copy.context, { inputRequestId: questionId, answer: { text: "YES" }, clientCommandId: "answer_after_restart", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
				await settled(copy);
				expect((await copy.turns())[0]?.status).toBe("completed");
			} finally { await world.closeComponents(); await original; }
		});
	});
});
