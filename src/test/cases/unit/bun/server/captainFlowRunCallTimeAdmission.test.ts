import { describe, expect, it, vi } from "vitest";
import busyRefusalSnapshots from "../../../../data/fixtures/server/captain-graph-run-refusals.json";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import type { JsonValue } from "../../../../../core";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { waitForCaptainFlowRun } from "../../../../../server/captain/captainFlowRunWait";
import {
	applyQueuedCommand,
	createFlowRun,
	createActorConversation,
	readCommandQueueStateSync,
	readSessionKillInProgressSync,
	markFlowRunRunning,
	submitCommand,
	submitQueueManagementCommand,
	submitSessionStop,
	type SessionDbHandle,
} from "../../../../../storage";
import { interruptSettledFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { addTeammate, addTurn, finishTurn, type IdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

// A Captain graph.run is checked for idle Teammates when it is CALLED, before the Command is
// accepted as queued, so an active Flow, a paused Session or a held queue cannot turn the refusal into a silent
// "queued, you will be told" promise. The Flow runtime, Captain Turns and tools are real; only the model's answers are scripted.

const resolver = { teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref: ref as never }; } } };

const bindingGraph = (teammates: string[]) => createGraphFixtureBuilder({ contract: { teammate_refs: teammates.map((teammateId) => ({ teammateId: teammateId })) } })
	.start("start").typeScriptNode("work", { code: 'return "worked";' }).end("end")
	.edge("s_w", "start", "work").edge("w_e", "work", "end").build();

type Round = { text: string } | { tool: string; args: JsonValue };
class CaptainProgram implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	constructor(readonly next: (index: number) => Round) {}
	capabilities(model: ModelProviderRef) { return new FakeProviderAdapter().capabilities(model); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const index = this.requests.length;
		this.requests.push(structuredClone(input.request));
		const round = this.next(index);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		} else {
			const call = { tool_call_id: `call_${index}`, tool_id: round.tool, arguments_json: round.args };
			yield { kind: "tool_call_completed", tool_call: call };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
		}
	}
}

async function setup(mode: "foreground" | "background", tag: string, exact = true) {
	const db = await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2030-01-01T04:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, "Captain call-time admission", () => clock.tick());
	await persistCompiledGraph(db, "gv_target", bindingGraph(["tester"]), resolver);
	await persistCompiledGraph(db, "gv_other", bindingGraph([]), resolver);
	const world: IdleWorld = { db, tick: () => clock.tick() };
	createActorConversation(db,{actor_kind:"teammate",teammate_id:"tester",actor_id:"actor_tester",conversation_id:"conversation_tester",created_at:clock.tick()});
	const tester = addTeammate(world, "tester");
	const program = new CaptainProgram((index) => index === 0
		? { tool: "tool:graph.run", args: (exact ? { graph_id: testGraphIdForVersion("gv_target"), graph_version_id: "gv_target", mode } : { graph_id: testGraphIdForVersion("gv_target"), mode }) as JsonValue }
		: { text: "Understood." });
	const model = { provider_id: "fake", model_id: `captain-call-time-${tag}` };
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root, ids: createDeterministicIdSource(`call_time_${tag}`),
		now: () => clock.tick(), model, graphGeneratorModel: model, modelAdapters: [program], shellRuntime: "disabled",
	});
	return { db, clock, world, tester, program, context, tag };
}

const askCaptain = (context: AppServerContext) => postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
	client_command_id: "call_time_message",
	payload: { message_text: "Run the graph.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
});
const flowCount = (db: SessionDbHandle) => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get() as { n: number }).n;
const queuedRuns = (db: SessionDbHandle) => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run' AND status='queued'").get() as { n: number }).n;

/** Captain's next ModelRequest is the one that carries the graph.run result; it must name the exact blocker and promise nothing. */
async function expectImmediateBusyAnswer(env: Awaited<ReturnType<typeof setup>>, turn: string) {
	await askCaptain(env.context);
	await vi.waitFor(() => expect(env.program.requests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
	const toolResult = JSON.stringify(env.program.requests[1]);
	expect(toolResult).toContain("flow_teammates_busy");
	expect(toolResult).toContain("tester");
	expect(toolResult).toContain(turn);
	expect(toolResult).toContain("turn_running");
	// The stored result of the call itself (the request also carries the tool descriptions, which mention notices).
	const stored = (env.db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE tool.tool_id='tool:graph.run'`).all() as Array<{ json_body: string }>).map((row) => row.json_body).join("\n");
	expect(stored).toContain("flow_teammates_busy");
	expect(stored).not.toContain("queued");
	expect(stored).not.toContain("notice");
	// Preserve all four complete refusal results from 51b9ef5b as parsed test data.
	expect(Object.hasOwn(busyRefusalSnapshots, env.tag)).toBe(true);
	expect(JSON.parse(stored)).toStrictEqual(busyRefusalSnapshots[env.tag as keyof typeof busyRefusalSnapshots]);
	expect(queuedRuns(env.db)).toBe(0);
}

describe("Captain graph.run is refused at the call, not accepted as queued", () => {
	it.each(["foreground", "background"] as const)("another Flow is active and a bound Teammate is busy outside it (%s)", async (mode) => {
		const env = await setup(mode, `active_${mode}`);
		const active = await env.context.flowRunService.startGraphVersionRun({ graphVersionId: "gv_other", clientCommandId: "active_flow", requestedBy: { actorId: "user" } });
		expect(active.status).toBe("accepted");
		const turn = addTurn(env.world, env.tester, "outside");
		await expectImmediateBusyAnswer(env, turn);
		expect(flowCount(env.db)).toBe(1);
		await env.context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));

	it("the Session is paused (Captain's Turn can still be running): the call is refused with the blockers and queues nothing", async () => {
		// A paused Session does not accept a new Captain message, so the Captain tool is reached at the service the tool calls.
		const env = await setup("background", "paused");
		const turn = addTurn(env.world, env.tester, "outside");
		const paused = submitCommand(env.db, { command_type: "session.pause", client_command_id: "pause_session", expected_control_sequence: 0 });
		expect(paused.kind).toBe("accepted");
		const result = await env.context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_target"), graphVersionId: "gv_target",
			clientCommandId: "captain_run_paused", requestedBy: { actorId: "actor_captain", turnId: "turn_of_captain" } });
		expect(result.status).toBe("rejected");
		expect(result.rejection?.code).toBe("flow_teammates_busy");
		expect(result.rejection?.message).toContain(turn);
		expect(queuedRuns(env.db)).toBe(0);
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='captain_run_paused'").get()).toEqual({ n: 0 });
		expect(flowCount(env.db)).toBe(0);
	}, testTime(30_000));

	it.each(["foreground", "background"] as const)("the Run queue is held (its head would not apply) and a bound Teammate is busy (%s)", async (mode) => {
		const env = await setup(mode, `held_${mode}`);
		const held = submitQueueManagementCommand(env.db, {
			command_type: "queue.hold", client_command_id: "hold_queue", queue_scope: "session:flow",
			expected_snapshot_event_seq: readCommandQueueStateSync(env.db, "session:flow").snapshot_event_seq,
		} as never);
		expect(held.kind).toBe("accepted");
		const turn = addTurn(env.world, env.tester, "outside");
		await expectImmediateBusyAnswer(env, turn);
		expect(flowCount(env.db)).toBe(0);
		await env.context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));

	// Another active Flow refuses a Captain call at the call, it is never queued behind it (a queued Captain run could only be
	// refused later, with no Flow to report it on). The user's Run button keeps its queue.
	it.each(["foreground", "background"] as const)("another Flow is active and the bound Teammate is idle: the Captain call is refused with active_flow_run_exists, nothing queued (%s)", async (mode) => {
		const env = await setup(mode, `active_idle_${mode}`);
		const active = await env.context.flowRunService.startGraphVersionRun({ graphVersionId: "gv_other", clientCommandId: "active_flow", requestedBy: { actorId: "user" } });
		expect(active.status).toBe("accepted");
		await askCaptain(env.context);
		await vi.waitFor(() => expect(env.program.requests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		const request = JSON.stringify(env.program.requests[1]);
		expect(request).toContain("active_flow_run_exists");
		expect(request).toContain(active.flowRunId);
		const stored = (env.db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
			WHERE tool.tool_id='tool:graph.run'`).all() as Array<{ json_body: string }>).map((row) => row.json_body).join("\n");
		expect(stored).toContain("active_flow_run_exists");
		expect(stored).toContain(active.flowRunId);
		expect(stored).not.toContain("queued");
		expect(stored).not.toContain("notice");
		expect(queuedRuns(env.db)).toBe(0);
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run' AND client_command_id LIKE 'captain_run_%'").get()).toEqual({ n: 0 });
		expect(flowCount(env.db)).toBe(1);
		await env.context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));

	it("the service answers a Captain call behind an active Flow synchronously with the active Flow's id and writes no Command", async () => {
		const env = await setup("background", "service_active");
		const active = await env.context.flowRunService.startGraphVersionRun({ graphVersionId: "gv_other", clientCommandId: "active_flow", requestedBy: { actorId: "user" } });
		const result = await env.context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_target"), graphVersionId: "gv_target",
			clientCommandId: "captain_run_service_active", requestedBy: { actorId: "actor_captain", turnId: "turn_of_captain" } });
		expect(result.status).toBe("rejected");
		expect(result.rejection).toMatchObject({ code: "active_flow_run_exists", activeFlowRunId: active.flowRunId });
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='captain_run_service_active'").get()).toEqual({ n: 0 });
	}, testTime(30_000));

	it("the user's Run still queues behind an active Flow, and the in-transaction check catches a Teammate that became busy afterwards", async () => {
		const env = await setup("background", "late_busy");
		const active = await env.context.flowRunService.startGraphVersionRun({ graphVersionId: "gv_other", clientCommandId: "active_flow", requestedBy: { actorId: "user" } });
		const queued = await env.context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_target"), graphVersionId: "gv_target",
			clientCommandId: "user_run_late", requestedBy: { actorId: "user" } });
		expect(queued.status).toBe("retry_same");
		expect(queuedRuns(env.db)).toBe(1);
		const turn = addTurn(env.world, env.tester, "became_busy");
		const waitingTurn=addTurn(env.world,{teammateId:"",actorId:"actor_captain",conversationId:"conversation_captain"},"wait-refusal");
		await drainAppServerRuntime(env.context, active.flowRunId);
		const command = env.db.sqlite.prepare("SELECT status, failure_code, failure_json FROM commands WHERE command_type='graph.run' AND client_command_id='user_run_late'").get() as { status: string; failure_code: string; failure_json: string };
		expect(command).toMatchObject({ status: "failed", failure_code: "flow_teammates_busy" });
		expect(command.failure_json).toContain(turn);
		const message="The Run was not started: 1 Teammate this Graph binds is not idle (tester). No FlowRun was created.\n- Teammate tester | turn_running | turn_became_busy | Turn turn_became_busy (conversation conversation_tester) is running. To clear it: wait for that Turn to finish, or Stop it.\nWait until they are idle or clear the listed objects, then Run again. To retry later without polling, set a reminder.";
		const structured={execution_phase:"admission",status:"failed",graph_id:testGraphIdForVersion("gv_target"),command_id:queued.commandId,flow_run_id:null};
		expect(await waitForCaptainFlowRun({context:env.context,commandId:queued.commandId,graphId:testGraphIdForVersion("gv_target"),turnId:waitingTurn})).toEqual({ok:false,summary:message,structured,modelText:JSON.stringify(structured),error:{code:"graph_run_failed",message,retryable:false}});
		finishTurn(env.world,waitingTurn,"conversation_captain");
		finishTurn(env.world, turn, env.tester.conversationId);
	}, testTime(30_000));

	it("the same Captain call is accepted when the Teammate is idle and nothing else is active", async () => {
		const env = await setup("background", "idle_ok");
		await askCaptain(env.context);
		await vi.waitFor(() => expect(env.program.requests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		expect(JSON.stringify(env.program.requests[1])).toContain("FlowRun started in the background");
		expect(flowCount(env.db)).toBe(1);
		await env.context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));
});

// A Captain call is answered at the call whenever the Run could not be applied right now (a held Run queue, a paused Session, a
// Kill under way, a Run already waiting ahead), not only when a Teammate is busy: it would be queued behind that state and a later
// refusal could never be reported on a Flow. The user's Run keeps its queue.
describe("Captain graph.run is refused at the call when the Run queue cannot apply it now (RV3)", () => {
	const holdRunQueue = (env: Awaited<ReturnType<typeof setup>>) => {
		const held = submitQueueManagementCommand(env.db, {
			command_type: "queue.hold", client_command_id: "hold_queue_rv3", queue_scope: "session:flow",
			expected_snapshot_event_seq: readCommandQueueStateSync(env.db, "session:flow").snapshot_event_seq,
		} as never);
		expect(held.kind).toBe("accepted");
	};
	it.each([
		["foreground", true], ["foreground", false], ["background", true], ["background", false],
	] as const)("the Run queue is held, no Flow is active and the Teammate is idle: refused with flow_queue_held, nothing queued (%s, exact snapshot: %s)", async (mode, exact) => {
		const env = await setup(mode, `rv3_held_${mode}_${exact}`, exact);
		holdRunQueue(env);
		await askCaptain(env.context);
		await vi.waitFor(() => expect(env.program.requests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		const request = JSON.stringify(env.program.requests[1]);
		expect(request).toContain("flow_queue_held");
		expect(request).toContain("Release");
		const stored = (env.db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
			WHERE tool.tool_id='tool:graph.run'`).all() as Array<{ json_body: string }>).map((row) => row.json_body).join("\n");
		expect(stored).toContain("flow_queue_held");
		expect(stored).not.toContain("queued");
		expect(stored).not.toContain("notice");
		expect(queuedRuns(env.db)).toBe(0);
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'captain_run_%'").get()).toEqual({ n: 0 });
		expect(flowCount(env.db)).toBe(0);
		await env.context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));

	const captainCall = (env: Awaited<ReturnType<typeof setup>>, id: string, exact: boolean) => exact
		? env.context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_target"), graphVersionId: "gv_target", clientCommandId: id, requestedBy: { actorId: "actor_captain", turnId: "turn_of_captain" } })
		: env.context.flowRunService.startSelectedFlowRun!({ graphId: testGraphIdForVersion("gv_target"), clientCommandId: id, requestedBy: { actorId: "actor_captain", turnId: "turn_of_captain" } });

	it.each([true, false])("a paused Session with an idle Teammate: the service refuses with session_paused and writes no Command (exact: %s)", async (exact) => {
		const env = await setup("background", `rv3_paused_${exact}`, exact);
		expect(submitCommand(env.db, { command_type: "session.pause", client_command_id: "pause_rv3", expected_control_sequence: 0 }).kind).toBe("accepted");
		const result = await captainCall(env, "captain_run_rv3_paused", exact);
		expect(result.status).toBe("rejected");
		expect(result.rejection?.code).toBe("session_paused");
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='captain_run_rv3_paused'").get()).toEqual({ n: 0 });
		expect(flowCount(env.db)).toBe(0);
	}, testTime(30_000));

	it.each([true, false])("a Run already waiting in the queue ahead: refused with flow_queue_pending (exact: %s)", async (exact) => {
		const env = await setup("background", `rv3_pending_${exact}`, exact);
		holdRunQueue(env);
		// The person's own Run waits behind the hold; Release it again so only the waiting Run is in the way.
		expect(submitCommand(env.db, { client_command_id: "user_run_waiting", command_type: "graph.run", graph_id: testGraphIdForVersion("gv_target"), graph_snapshot_id: "gv_target" }).kind).toBe("accepted");
		submitQueueManagementCommand(env.db, {
			command_type: "queue.release", client_command_id: "release_queue_rv3", queue_scope: "session:flow",
			expected_snapshot_event_seq: readCommandQueueStateSync(env.db, "session:flow").snapshot_event_seq,
		} as never);
		const result = await captainCall(env, "captain_run_rv3_pending", exact);
		expect(result.status).toBe("rejected");
		expect(result.rejection?.code).toBe("flow_queue_pending");
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='captain_run_rv3_pending'").get()).toEqual({ n: 0 });
	}, testTime(30_000));

	it("the person's own Run still waits in a held queue (it is not refused)", async () => {
		const env = await setup("background", "rv3_user_held");
		holdRunQueue(env);
		const queued = await env.context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_target"), graphVersionId: "gv_target", clientCommandId: "user_run_held", requestedBy: { actorId: "user" } });
		expect(queued.status).toBe("retry_same");
		expect(queuedRuns(env.db)).toBe(1);
	}, testTime(30_000));
});

// The new refusal codes, each reached the way a Captain call can really reach it, and each handed to Captain as it is
// in both modes. A paused Session parks a Captain tool call before admission and a Kill ends the Captain Turn, so for those two the admission is
// shown at the service (as the paused test above does) and the Captain tool's hand-over is shown with the service's answer scripted.
describe("the refusal codes of a Captain graph.run: admission and hand-over, foreground and background (RV4)", () => {
	const holdRunQueue = (env: Awaited<ReturnType<typeof setup>>, id: string) => {
		expect(submitQueueManagementCommand(env.db, {
			command_type: "queue.hold", client_command_id: id, queue_scope: "session:flow",
			expected_snapshot_event_seq: readCommandQueueStateSync(env.db, "session:flow").snapshot_event_seq,
		} as never).kind).toBe("accepted");
	};
	const captainCall = (env: Awaited<ReturnType<typeof setup>>, id: string, exact: boolean) => exact
		? env.context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_target"), graphVersionId: "gv_target", clientCommandId: id, requestedBy: { actorId: "actor_captain", turnId: "turn_of_captain" } })
		: env.context.flowRunService.startSelectedFlowRun!({ graphId: testGraphIdForVersion("gv_target"), clientCommandId: id, requestedBy: { actorId: "actor_captain", turnId: "turn_of_captain" } });
	const storedFlowRunResults = (env: Awaited<ReturnType<typeof setup>>) => (env.db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE tool.tool_id='tool:graph.run'`).all() as Array<{ json_body: string }>).map((row) => row.json_body).join("\n");

	it.each([
		["foreground", true], ["foreground", false], ["background", true], ["background", false],
	] as const)("a Run already waiting ahead, Captain's own call through the real Turn: flow_queue_pending, nothing queued (%s, exact snapshot: %s)", async (mode, exact) => {
		const env = await setup(mode, `rv4_pending_${mode}_${exact}`, exact);
		holdRunQueue(env, "hold_rv4_pending");
		expect(submitCommand(env.db, { client_command_id: "user_run_waiting_rv4", command_type: "graph.run", graph_id: testGraphIdForVersion("gv_target"), graph_snapshot_id: "gv_target" }).kind).toBe("accepted");
		submitQueueManagementCommand(env.db, {
			command_type: "queue.release", client_command_id: "release_rv4_pending", queue_scope: "session:flow",
			expected_snapshot_event_seq: readCommandQueueStateSync(env.db, "session:flow").snapshot_event_seq,
		} as never);
		await askCaptain(env.context);
		await vi.waitFor(() => expect(env.program.requests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		expect(JSON.stringify(env.program.requests[1])).toContain("flow_queue_pending");
		const stored = storedFlowRunResults(env);
		expect(stored).toContain("flow_queue_pending");
		expect(stored).not.toContain("notice");
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'captain_run_%'").get()).toEqual({ n: 0 });
		expect(flowCount(env.db)).toBe(0);
		await env.context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));

	// A Kill whose cleanup has not finished: new starts are held off, so a Captain call that reaches the admission then is refused at the call.
	it.each([true, false])("a Kill still cleaning up (no completion step), an idle Teammate: the service refuses with session_kill_in_progress and writes no Command (exact: %s)", async (exact) => {
		const env = await setup("background", `rv4_kill_${exact}`, exact);
		addTurn(env.world, env.tester, "to_be_killed");
		const killed = submitSessionStop(env.db, { kind: "kill", client_command_id: "kill_rv4", requested_by: { kind: "user" }, now: env.clock.tick() });
		expect(killed.kind).toBe("applied");
		expect(readSessionKillInProgressSync(env.db)).not.toBeNull();
		const result = await captainCall(env, "captain_run_rv4_kill", exact);
		expect(result.status).toBe("rejected");
		expect(result.rejection?.code).toBe("session_kill_in_progress");
		expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='captain_run_rv4_kill'").get()).toEqual({ n: 0 });
		expect(flowCount(env.db)).toBe(0);
	}, testTime(30_000));

	it.each([
		["session_paused", "foreground", true], ["session_paused", "foreground", false], ["session_paused", "background", true], ["session_paused", "background", false],
		["session_kill_in_progress", "foreground", true], ["session_kill_in_progress", "foreground", false], ["session_kill_in_progress", "background", true], ["session_kill_in_progress", "background", false],
	] as const)("the Captain tool hands %s to Captain as it is, queues nothing and promises no notice (%s, exact snapshot: %s)", async (code, mode, exact) => {
		const env = await setup(mode, `rv4_handover_${code}_${mode}_${exact}`, exact);
		const refuse = async () => ({ status: "rejected" as const, rejection: { code, message: `Refused at the call: ${code}.` } });
		(env.context.flowRunService as unknown as { startGraphVersionRun: typeof refuse }).startGraphVersionRun = refuse;
		(env.context.flowRunService as unknown as { startSelectedFlowRun: typeof refuse }).startSelectedFlowRun = refuse;
		await askCaptain(env.context);
		await vi.waitFor(() => expect(env.program.requests).toHaveLength(2), { timeout: testTime(10_000), interval: 10 });
		expect(JSON.stringify(env.program.requests[1])).toContain(code);
		const stored = storedFlowRunResults(env);
		expect(stored).toContain(code);
		expect(stored).not.toContain("graph_run_rejected");
		expect(stored).not.toContain("queued");
		expect(stored).not.toContain("notice");
		expect(queuedRuns(env.db)).toBe(0);
		await env.context.captainInteractionService!.waitForIdle!();
	}, testTime(30_000));
});

describe("applying a Run or restart needs the host's process snapshot (A6)", () => {
	it("a queued graph.run that binds a Teammate is not applied without a snapshot provider", async () => {
		const env = await setup("background", "no_snapshot_run");
		const queued = submitCommand(env.db, { client_command_id: "queued_run", command_type: "graph.run", graph_id: testGraphIdForVersion("gv_target"), graph_snapshot_id: "gv_target" });
		expect(queued.kind).toBe("accepted");
		const commandId = (queued as { command: { command_id: string } }).command.command_id;
		expect(() => applyQueuedCommand(env.db, commandId)).toThrow(/process snapshot/);
		expect(flowCount(env.db)).toBe(0);
		expect(env.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(commandId)).toEqual({ status: "queued" });
		// With a snapshot the same Command applies.
		const applied = applyQueuedCommand(env.db, commandId, {}, undefined, { teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }) });
		expect(applied.status).toBe("applied");
	}, testTime(30_000));

	it("a graph that binds no Teammate needs no snapshot", async () => {
		const env = await setup("background", "no_snapshot_anon");
		const queued = submitCommand(env.db, { client_command_id: "queued_anon", command_type: "graph.run", graph_id: testGraphIdForVersion("gv_other"), graph_snapshot_id: "gv_other" });
		const commandId = (queued as { command: { command_id: string } }).command.command_id;
		expect(applyQueuedCommand(env.db, commandId).status).toBe("applied");
	}, testTime(30_000));

	it("a restart of a Flow whose graph binds a Teammate is not applied without a snapshot provider, and is with one", async () => {
		const env = await setup("background", "no_snapshot_restart");
		createFlowRun(env.db, { flow_run_id: "flow_source", graph_snapshot_id: "gv_target", created_at: env.clock.tick() });
		markFlowRunRunning(env.db, "flow_source", env.clock.tick());
		interruptSettledFlowRun(env.db, { flow_run_id: "flow_source", terminal_at: env.clock.tick() });
		const request = { command_type: "flow.restart", flow_run_id: "flow_source", now: env.clock.tick() } as const;
		expect(() => submitCommand(env.db, { ...request, client_command_id: "restart_blind" })).toThrow(/process snapshot/);
		expect(flowCount(env.db)).toBe(1);
		const restarted = submitCommand(env.db, { ...request, client_command_id: "restart_seen" }, { teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }) });
		expect(restarted.kind).toBe("accepted");
		expect(flowCount(env.db)).toBe(2);
	}, testTime(30_000));
});
