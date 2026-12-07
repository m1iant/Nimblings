import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postSessionStopRoute, readSessionPage } from "../../../../../server";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import {
	type AsyncKeepWorld, type KeepRequest, keepPidAlive, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";

// "Keep" cells of async-behavior-table.md section 3.3, G3 (the Session-wide Stop) and the G4 (Kill) cells the table writes as
// "same as G3" (R1, R2, R4, R5, R10, R11, R14): every case runs once per action. The current behavior, by external results only
// (Turns and their states, Items and requests the fake model received, the queue page, the Session page, live pids). A Kill case
// waits for the Kill's cleanup to complete before the next real input. Every world ends with the async invariant check.

const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 15_000, intervalMs: 10 });
const statuses = async (world: AsyncKeepWorld, conversation = "conversation_captain") => (await world.turns(conversation)).map((turn) => turn.status);
const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});
const spawn = (id: string, mode: "foreground" | "background"): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt: "work", mode },
});
const isCaptain = (call: KeepRequest) => call.actorId === "actor_captain";
const SUMMARY = "This is what happened after you were stopped";
type Action = "stop" | "kill";
/** The action's cell name: G3 for Stop, G4 for Kill. */
const cells = (action: Action, rows: string) => rows.split(", ").map((row) => `${action === "stop" ? "G3" : "G4"}/${row}`).join(", ");
/** A Kill's cleanup has completed (the Session page's newest action); a Stop has no cleanup to wait for. */
async function cleanedUp(world: AsyncKeepWorld, action: Action): Promise<void> {
	if (action === "stop") return;
	await until(async () => {
		const page = await readSessionPage(world.context);
		if (page.status !== "ok") throw new Error(JSON.stringify(page));
		return (page as { stop_actions?: Array<{ phase: string }> }).stop_actions?.[0]?.phase === "completed";
	}, "the Kill cleanup completed");
}
const pidOf = async (world: AsyncKeepWorld, name: string) => {
	const file = join(world.db.session.project_root, `${name}.pid`);
	await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== "", `${name} pid`);
	return Number(readFileSync(file, "utf8").trim());
};
function queueItems(world: AsyncKeepWorld) {
	const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: "conversation:conversation_captain" }).body;
	if (page.status !== "ok") throw new Error(JSON.stringify(page));
	return page.items;
}
function queueAction(world: AsyncKeepWorld, action: "hold" | "release") {
	const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: "conversation:conversation_captain" }).body;
	if (page.status !== "ok") throw new Error(JSON.stringify(page));
	return postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action),
		payload: { queue_scope: "conversation:conversation_captain", expected_snapshot_event_seq: page.snapshot_event_seq, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}
/** The input Item of a request that holds `needle`, and where it stands among the request's inputs. */
function inputWith(call: KeepRequest | undefined, needle: string) {
	const index = call?.request.input.findIndex((item) => item.text.includes(needle)) ?? -1;
	return { index, text: index >= 0 ? call!.request.input[index]!.text : "" };
}
const flowRunStatus = (page: Awaited<ReturnType<AsyncKeepWorld["flowRun"]>>) => (page as { flow_status?: string } | undefined)?.flow_status;
const pidCommand = (name: string) => `sh -c 'echo $$ > ${name}.pid; sleep 30'`;

describe.each(["stop", "kill"] as const)("async keep G3/G4: the Session-wide %s", (action) => {
	const stop = (world: AsyncKeepWorld, id: string) =>
		postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action }, killBody(`${action}_${id}`));

	it(`async keep ${cells(action, "R1, R6")}: a running Captain Turn is cancelled with its foreground command, gets no Resume, and the next real input carries the summary`, async () => {
		await withAsyncKeepWorld({
			tag: `g3-r1-${action}`,
			script: (call) => call.index === 0 ? { tools: [shell("fg", pidCommand("g3fg"))] } : { text: "after the stop" },
		}, async (world) => {
			const sent = world.sendCaptain("run");
			const pid = await pidOf(world, "g3fg");
			expect(keepPidAlive(pid)).toBe(true);
			expect((await stop(world, "g3_r1_stop")).body).toMatchObject({ status: "applied" });
			await sent.catch(() => undefined);
			await until(async () => (await statuses(world)).join() === "cancelled", "the Turn cancelled");
			await until(() => !keepPidAlive(pid), "the foreground command gone");
			await cleanedUp(world, action);
			expect((await world.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			await world.sendCaptain("NEXT");
			await until(async () => (await statuses(world)).join() === "cancelled,completed", "the next real input");
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT"));
			expect(inputWith(next, SUMMARY).index).toBeGreaterThanOrEqual(0);
			// The foreground command ended with its Turn and is owed nothing: no notice request, then or later.
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(world.model.requests.some((call) => call.request.input.some((item) => item.text.startsWith("[Runtime notice")))).toBe(false);
		});
	});

	it(`async keep ${cells(action, "R11")}: a Captain Turn waiting on a questionnaire ends cancelled, its waiting call and its question with it`, async () => {
		await withAsyncKeepWorld({
			tag: `g3-r11-${action}`,
			script: (call) => call.turnRequest === 1 ? { tools: [{ tool_call_id: "ask", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("WAITING") as ModelToolCall["arguments_json"] }] } : { text: "ok" },
		}, async (world) => {
			const sent = world.sendCaptain("ask me");
			await until(async () => (await world.conversation()).pending_input_requests.length === 1, "the questionnaire is waiting");
			const waiting = (await world.tools()).find((row) => row.tool_id === "tool:user.input_request")!;
			expect(waiting.operation_status).toBe("running");
			expect((await stop(world, "g3_r11_stop")).body).toMatchObject({ status: "applied" });
			await sent.catch(() => undefined);
			await cleanedUp(world, action);
			await until(async () => (await statuses(world)).join() === "cancelled", "the Turn cancelled");
			expect((await world.conversation()).pending_input_requests).toEqual([]);
			expect((await world.tools()).find((row) => row.tool_invocation_id === waiting.tool_invocation_id)).toMatchObject({ operation_status: "finished", outcome: "cancelled" });
			expect((await world.conversation()).retryable_interrupted_turn_id).toBeUndefined();
		});
	});

	it(`async keep ${cells(action, "R2")}: a running Teammate direct chat Turn is cancelled and the Teammate's next real input carries the summary`, async () => {
		await withAsyncKeepWorld({
			tag: `g3-r2-${action}`,
			teammates: [teammateDefinition("reviewer", "You review.")],
			script: () => ({ text: "reviewed" }),
		}, async (world) => {
			const conversation = world.teammates.get("reviewer")!.conversationId;
			const hold = world.model.holdRequest((call) => call.turnRequest === 1 && keepRequestText(call).includes("FIRST"));
			await world.sendTeammate("reviewer", "FIRST");
			await hold.entered;
			expect((await stop(world, "g3_r2_stop")).body).toMatchObject({ status: "applied" });
			hold.release();
			await until(async () => (await statuses(world, conversation)).join() === "cancelled", "the Teammate Turn cancelled");
			await cleanedUp(world, action);
			expect((await world.conversation(conversation)).retryable_interrupted_turn_id).toBeUndefined();
			await world.sendTeammate("reviewer", "NEXT");
			await until(async () => (await statuses(world, conversation)).join() === "cancelled,completed", "the Teammate's next input");
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT"));
			expect(inputWith(next, SUMMARY).index).toBeGreaterThanOrEqual(0);
		});
	});

	it(`async keep ${cells(action, "R4")}: a foreground child round is cancelled with its parent and nothing is told about it on its own`, async () => {
		await withAsyncKeepWorld({
			tag: `g3-r4-${action}`,
			script: (call) => isCaptain(call) ? (call.index === 0 ? { tools: [spawn("child", "foreground")] } : { text: "ok" }) : { text: "child answer" },
		}, async (world) => {
			const child = world.model.holdRequest((call) => !isCaptain(call));
			const sent = world.sendCaptain("delegate");
			await child.entered;
			const stopped = await stop(world, "g3_r4_stop");
			expect(stopped.body).toMatchObject({ status: "applied" });
			child.release();
			await sent.catch(() => undefined);
			// The child's own Conversation, as the action's scope names it.
			const scope = (stopped.body as { action: { scope: { stopped_turns: Array<{ role: string; conversation_id: string }> } } }).action.scope;
			const childConversation = scope.stopped_turns.find((turn) => turn.role === "nimbling")!.conversation_id;
			await until(async () => (await statuses(world)).join() === "cancelled" && (await statuses(world, childConversation)).join() === "cancelled", "parent and child cancelled");
			await cleanedUp(world, action);
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(world.model.requests.some((call) => isCaptain(call) && call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice"))).toBe(false);
		});
	});

	it(`async keep ${cells(action, "R5")}: a background child round still running is cancelled, never told on its own, and listed in its caller's next summary`, async () => {
		await withAsyncKeepWorld({
			tag: `g3-r5-${action}`,
			script: (call) => isCaptain(call) ? (call.index === 0 ? { tools: [spawn("child", "background")] } : { text: "ok" }) : { text: "CHILD-DONE" },
		}, async (world) => {
			// The child's model call is in flight at the Stop; the caller's Turn has already ended.
			const working = world.model.holdRequest((call) => !isCaptain(call));
			await world.sendCaptain("delegate");
			await working.entered;
			await until(async () => (await statuses(world)).join() === "completed", "the caller's Turn ended");
			expect((await stop(world, "g3_r5_stop")).body).toMatchObject({ status: "applied" });
			working.release();
			const agents = async () => {
				const page = await world.processes();
				if (page.status !== "ok") throw new Error(JSON.stringify(page));
				return page.agents;
			};
			await until(async () => (await agents()).some((agent) => agent.state === "cancelled"), "the child cancelled");
			const [child] = await agents();
			expect(child).toMatchObject({ state: "cancelled" });
			await cleanedUp(world, action);
			// Before the next real input the caller is held back by the Stop: this guards the hold, not this cell.
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(world.model.requests.some((call) => isCaptain(call) && call.request.input.some((item) => item.text.startsWith("[Runtime notice")))).toBe(false);
			expect(await statuses(world)).toEqual(["completed"]);
			await world.sendCaptain("NEXT");
			// Wait for the real input's Turn only; how many Turns there are in the end is asserted below.
			await until(async () => (await statuses(world))[1] === "completed", "the next real input");
			const next = world.model.requests.find((call) => isCaptain(call) && call.turnRequest === 1 && keepRequestText(call).includes("NEXT"));
			const summary = inputWith(next, SUMMARY).text;
			expect(summary).toContain("Background agents you started that this ended");
			// Its line: the label, the spawn id, the caller's tool call id, the first line of its task.
			expect(summary).toContain(`- Nimbling (agent.spawn ${child!.agent_spawn_id}, your tool call child): work`);
			// The summary lifted the hold. Only now could a notice for the round start: once the real input's Turn ended and the
			// runtimes are idle, there is still none for it, and Captain has only its two Turns.
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(await statuses(world)).toEqual(["completed", "completed"]);
			const notices = world.model.requests.flatMap((call) => call.request.input)
				.filter((item) => item.text.startsWith("[Runtime notice") && item.text.includes(child!.agent_spawn_id));
			expect(notices).toEqual([]);
		});
	});

	it(`async keep ${cells(action, "R8, R10, R14")}: a running Flow is cancelled with its running node command; the next real input carries the summary and, after it, the Flow's own end notice`, async () => {
		const version = `gv_keep_g3_r10_${action}`;
		await withAsyncKeepWorld({ tag: `g3-r10-${action}`, script: () => ({ text: "ok" }) }, async (world) => {
			// A first node that is done before the Stop, then the long command the Stop cancels.
			await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
				.typeScriptNode("first", { code: 'return "FIRST-" + (40 + 2);' })
				.shellNode("work", { label: "Work", cwd: world.db.session.project_root, timeout_ms: 30_000, command: pidCommand("g3flow") })
				.end("end").edge("in", "start", "first").edge("next", "first", "work").edge("out", "work", "end").build());
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId: testGraphIdForVersion(version), graphVersionId: version, clientCommandId: `g3_r10_run_${action}`, requestedBy: { actorId: "user" } });
			const flowRunId = started.flowRunId!;
			// Driving the Flow ends when the Stop cancels it; whatever it ends with is caught here, not left unhandled.
			const driving = drainAppServerRuntime(world.context, flowRunId).catch((error: unknown) => error);
			const pid = await pidOf(world, "g3flow");
			expect((await stop(world, "g3_r10_stop")).body).toMatchObject({ status: "applied" });
			await until(async () => flowRunStatus(await world.flowRun(flowRunId)) === "cancelled", "the Flow cancelled");
			// R8: the running node command (no managed process record) ends with the Flow; its real process is gone.
			await until(() => !keepPidAlive(pid), "the ShellNode command gone");
			await cleanedUp(world, action);
			await world.sendCaptain("NEXT");
			await until(async () => (await statuses(world)).at(-1) === "completed", "the next real input");
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT"));
			// Two pieces of information in two Items: the summary lists the Flow as cancelled; then the Flow's own end notice.
			const summary = inputWith(next, SUMMARY);
			expect(summary.text).toContain(`Flows cancelled: ${flowRunId}.`);
			const notice = next?.request.input.findIndex((item) => item.text.startsWith("[Runtime notice") && item.text.includes(flowRunId)) ?? -1;
			expect(notice).toBeGreaterThan(summary.index);
			// The end notice carries the Flow's own end: its status line and its terminal result. It does not list the node done before
			// the Stop ("first"); the table's stated reason for the second telling was wrong, the behavior is kept as it is
			// (answers-keep.md, question 1), so node details are deliberately not asserted.
			const noticeText = next!.request.input[notice]!.text;
			expect(noticeText).toContain(`FlowRun ${flowRunId} of Graph "Fixture ${version}" (${testGraphIdForVersion(version)}) has ended: cancelled.`);
			expect(noticeText).toContain(`"status":"cancelled"`);
			await driving;
		});
	});

	it(`async keep ${cells(action, "R14")} (a): a Flow end notice queued before the Stop is cancelled by the ${action}, its text folded into the summary and not sent again`, async () => {
		const version = `gv_keep_g3_r14_${action}`;
		await withAsyncKeepWorld({ tag: `g3-r14-${action}`, script: () => ({ text: "ok" }) }, async (world) => {
			await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
				.typeScriptNode("work", { code: 'return "FOLDED-FLOW";' }).end("end").edge("in", "start", "work").edge("out", "work", "end").build());
			// Captain's queue is held, so the Flow's end is queued there as a notice command and no notice Turn starts.
			expect((await queueAction(world, "hold")).body).toMatchObject({ status: "completed" });
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId: testGraphIdForVersion(version), graphVersionId: version, clientCommandId: `g3_r14_run_${action}`, requestedBy: { actorId: "user" } });
			await drainAppServerRuntime(world.context, started.flowRunId!);
			await until(async () => flowRunStatus(await world.flowRun(started.flowRunId!)) === "succeeded", "the Flow ended");
			await until(() => queueItems(world).length === 1, "the end notice queued");
			expect((await stop(world, "g3_r14_stop")).body).toMatchObject({ status: "applied" });
			await cleanedUp(world, action);
			expect(queueItems(world)).toEqual([]);
			expect((await queueAction(world, "release")).body).toMatchObject({ status: "completed" });
			await world.sendCaptain("NEXT");
			await until(async () => (await statuses(world)).at(-1) === "completed", "the next real input");
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT"));
			expect(inputWith(next, SUMMARY).index).toBeGreaterThanOrEqual(0);
			// In the requests the model received, this Flow appears only in the summary Item: no separate end notice Item for it.
			const flowRunId = started.flowRunId!;
			const separate = world.model.requests.flatMap((call) => call.request.input)
				.filter((item) => item.text.startsWith("[Runtime notice") && item.text.includes(flowRunId));
			expect(separate).toEqual([]);
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			// No notice Turn for it, then or later: the only Turn is the real input's.
			expect(await statuses(world)).toEqual(["completed"]);
			// The folded notice's text is in the summary Item itself.
			expect(inputWith(next, SUMMARY).text).toContain("FOLDED-FLOW");
		});
	});
});
