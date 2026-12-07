import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCaptainStopCapabilities } from "../../../../../server/captain/captainStop";
import { agentStopResult } from "../../../../../tools/builtins/agentStopTool";
import { type AppServerContext } from "../../../../../server";
import { teammateIdleRuntimeOf, readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import { stopBackgroundAgentCommand } from "../../../../../server/runtime/backgroundAgentStop";
import { createInterruptExecutionService } from "../../../../../server/conversations/interruptExecution";
import { readOperationDetail } from "../../../../../server";
import { postShellProcessStopRoute } from "../../../../../server/operations/operationShell";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import {
	resetShellProcessRuntimeStateForTests,
	setShellProcessHostStartedAtForTests,
} from "../../../../../server/operations/shellProcessRuntimeState";
import { cleanupManagedShellProcesses, resetPendingEndConfirmationsForTests } from "../../../../../execution/control/shellCleanup";
import { createInMemoryFlowRunModelCancellationRegistry } from "../../../../../execution/flowRuns/flowRunCancellation";
import type { ExecutionServicesDeps } from "../../../../../execution";
import { ensureCaptainActorConversation, readUndeliveredRuntimeNoticesForQueueSync, spawnAgentChild, startTurn, type SessionDbHandle } from "../../../../../storage";
import type { ManagedShellProcessSnapshot, ShellSupervisorStopResult } from "../../../../../tools";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	addTeammate,
	addTurn,
	finishTool,
	finishTurn,
	CAPTAIN_HANDLE,
	shellExitNoticeId,
	startAsyncShell,
	startTool,
	type IdleWorld,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { deliverShellNotice } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
	testGraphIdForVersion,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// A Stop that SUCCEEDED (the host really let go of the process) must be
// recorded, so a later host restart does not turn that process into "unknown" and keep its Teammate busy. Only a Stop the host could
// not confirm stays unknown. The process facts are real durable rows; only the host's process controller is controllable.
// Clock: the session clock is 2026-01-01 (the page's own Stop stamps its ending with the real clock, so the Session clock must be
// in the past); the restarted host starts in 2031, later than every record.

const resolver = { teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref: ref as never }; } } };

beforeEach(() => {
	resetPendingEndConfirmationsForTests();
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
});
afterEach(() => resetShellProcessRuntimeStateForTests());

function stopResult(processRef: string, status: ShellSupervisorStopResult["status"]): ShellSupervisorStopResult {
	return {
		process_ref: processRef, found: true, status, stop_signal: "SIGTERM", escalated: false, exit_code: null, signal: "SIGTERM",
		stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 3,
	};
}
function snapshot(processRef: string): ManagedShellProcessSnapshot {
	return {
		process_ref: processRef, command: "run", status: "running", exit_code: null, signal: null,
		stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 4,
	};
}
function controllerOf(held: Set<string>, state: { fail: boolean }): NonNullable<AppServerContext["shellProcessController"]> {
	return {
		snapshot: (processRef) => (held.has(processRef) ? snapshot(processRef) : undefined),
		heldProcessRefs: () => [...held],
		async stop({ processRef }) {
			if (state.fail) return stopResult(processRef, "kill_failed");
			held.delete(processRef);
			return stopResult(processRef, "stopped");
		},
	};
}
function graphBinding(teammates: string[]) {
	return createGraphFixtureBuilder({ contract: { teammate_refs: teammates.map((teammateId) => ({ teammateId: teammateId })) } })
		.start("start").typeScriptNode("work", { code: 'return "worked";' }).end("end")
		.edge("s_w", "start", "work").edge("w_e", "work", "end").build();
}

async function makeEnv(options: { foreground?: boolean } = {}) {
	let db: SessionDbHandle = await openTempSessionDb();
	await persistCompiledGraph(db, "gv_one", graphBinding(["tester"]), resolver);
	let second = 0;
	const world: IdleWorld = { db, tick: () => new Date(Date.parse("2026-01-01T01:00:00.000Z") + ++second * 1000).toISOString() };
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: world.tick() });
	const tester = addTeammate(world, "tester");
	const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain");
	const spawnToolId = startTool(world, captainTurn, "spawn_task", "tool:agent.spawn", { prompt: "TASK", mode: "background", target: { kind: "teammate", teammate_id: "tester" } });
	const spawned = spawnAgentChild(db, {
		agent_spawn_id: spawnToolId, child_actor_id: tester.actorId, input: { text: "TASK" }, child_turn_id: "turn_task",
		child_input_item_id: "item_task", mode: "background", created_at: world.tick(),
	});
	if (spawned.kind !== "spawned") throw new Error(`spawn rejected: ${spawned.code}`);
	finishTool(world, spawnToolId, { agent_spawn_id: spawnToolId });
	startTurn(db, "turn_task", world.tick());
	const shell = startAsyncShell(world, "turn_task", "bg", options.foreground ? { mode: "foreground" } : {});
	const held = new Set<string>([shell.processRef]);
	const state = { fail: false };
	const build = (handle: SessionDbHandle, heldRefs: Set<string>): AppServerContext => {
		const controller = controllerOf(heldRefs, state);
		const services = createCurrentTestFlowServices({
			db: handle, ids: { next: (prefix: string) => `${prefix}_x` } as never, now: () => "2030-01-01T02:00:00.000Z", modelCompletion: () => "unused",
			teammateIdleRuntime: () => teammateIdleRuntimeOf(controller),
		});
		return {
			sessionId: handle.session.session_id, db: handle, now: () => world.tick(), shellProcessController: controller,
			flowRunService: services.flowRunService, flowRuntimeService: services.flowRuntimeService, executionControlService: services.executionControlService,
		} as unknown as AppServerContext;
	};
	return {
		world, tester, shell, held, state, build, spawnToolId, captainTurn: captainTurn,
		context: build(db, held),
		async restart() {
			db = await reopenTempSessionDb(db);
			(world as { db: SessionDbHandle }).db = db;
			resetShellProcessRuntimeStateForTests();
			setShellProcessHostStartedAtForTests(Date.parse("2031-01-01T00:00:00.000Z"));
			return build(db, new Set());
		},
		get db() { return db; },
	};
}

const idleOf = (context: AppServerContext) => readTeammateIdleReports(context, ["tester"])[0]!;
const unsettled = (context: AppServerContext) => idleOf(context).reasons.filter((reason) => reason.kind === "process_unsettled");
const startRun = (context: AppServerContext, id: string) => context.flowRunService!.startGraphVersionRun({
	graphId: testGraphIdForVersion("gv_one"), graphVersionId: "gv_one", clientCommandId: id, requestedBy: { actorId: "actor_captain" },
});
const stopRequestedBy = { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } };
const confirmationsOf = (db: SessionDbHandle) =>
	db.sqlite.prepare("SELECT operation_id, payload_json FROM events WHERE event_type='shell_process.end_confirmed' ORDER BY event_seq").all() as Array<{ operation_id: string; payload_json: string }>;

describe("a Stop that succeeded is remembered across a host restart", () => {
	it("page Stop: after the restart the Teammate is idle and a Run that binds it is accepted", async () => {
		const env = await makeEnv();
		finishTurn(env.world, "turn_task", env.tester.conversationId);
		const response = await postShellProcessStopRoute(env.context, { sessionId: env.context.sessionId, operationId: env.shell.toolInvocationId }, { client_command_id: "page_stop", payload: stopRequestedBy });
		expect(response.body).toMatchObject({ status: "completed" });
		expect(confirmationsOf(env.db)).toEqual([{ operation_id: env.shell.processRef, payload_json: JSON.stringify({ stopped_by: "system", reason: "stop_succeeded" }) }]);
		const restarted = await env.restart();
		expect(unsettled(restarted)).toEqual([]);
		// The page's Stop ends the Teammate's own background command like any other: its exit notice is owed to that Teammate (in the
		// conversation of the Turn that started it), not to Captain, and until it is delivered the Teammate is busy with nothing else.
		const noticeId = shellExitNoticeId(env.shell.toolInvocationId);
		expect(idleOf(restarted)).toMatchObject({ idle: false, reasons: [{ kind: "notice_owed", object_id: noticeId, state: "shell_exit" }] });
		expect(readUndeliveredRuntimeNoticesForQueueSync(env.db, "teammate").map((notice) => [notice.notice_id, notice.caller_conversation_id])).toEqual([[noticeId, env.tester.conversationId]]);
		expect(readUndeliveredRuntimeNoticesForQueueSync(env.db, "captain")).toEqual([]);
		deliverShellNotice(env.world, env.tester, "page_stop", env.shell.toolInvocationId);
		expect(idleOf(restarted)).toMatchObject({ idle: true, reasons: [] });
		const listed = await readSessionProcesses(restarted, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		expect(listed.processes).toMatchObject([{ process_ref: env.shell.processRef, state: "stopped", can_stop: false }]);
		expect(listed.processes[0]?.can_confirm_ended).toBeUndefined();
		expect(listed.processes[0]?.stopped_by).toMatchObject({ kind: "user", reason: "page_stop" });
		expect((await startRun(restarted, "run_after_page_stop")).status).toBe("accepted");
	});

	it("stopping the background Agent that owns the process (an ancestor stop): idle after the restart", async () => {
		const env = await makeEnv();
		const result = await stopBackgroundAgentCommand(env.context, { agentSpawnId: env.spawnToolId, clientCommandId: "cmd_stop" });
		expect(result).toMatchObject({ status: "completed" });
		const restarted = await env.restart();
		expect(unsettled(restarted)).toEqual([]);
		expect((await startRun(restarted, "run_after_agent_stop")).status).toBe("accepted");
	});

	it("lifecycle cleanup (a Flow end, a Turn interrupt, the Session closing): idle after the restart", async () => {
		const env = await makeEnv();
		const deps = { db: env.db, shellProcessController: env.context.shellProcessController, now: () => env.world.tick() } as unknown as ExecutionServicesDeps;
		const cleaned = await cleanupManagedShellProcesses(deps, { turnId: "turn_task", reason: "flow_terminal" });
		expect(cleaned.observations).toHaveLength(1);
		const restarted = await env.restart();
		expect(unsettled(restarted)).toEqual([]);
	});

	it("a foreground command cleaned by an Interrupt of Captain's Turn: Processes does not call it unknown after the restart", async () => {
		const env = await makeEnv();
		const foreground = startAsyncShell(env.world, env.captainTurn, "rfg", { mode: "foreground" });
		env.held.add(foreground.processRef);
		const service = createInterruptExecutionService(
			{
				db: env.db, sessionId: env.db.session.session_id, projectRoot: env.db.session.project_root,
				shellProcessController: env.context.shellProcessController, captainInteractionService: { supportsInputInterruption: true },
			} as unknown as AppServerContext,
			{ aiNodeRuntimeAvailable: true, modelCancellationRegistry: createInMemoryFlowRunModelCancellationRegistry() },
		);
		const submitted = service.submit({
			client_command_id: "interrupt", conversation_id: "conversation_captain", expected_turn_id: env.captainTurn,
			input_content: { parts: [{ type: "text", text: "replacement" }] },
		} as never);
		expect(submitted, JSON.stringify(submitted)).toMatchObject({ kind: "accepted" });
		await service.waitForIdle();
		expect(env.held.has(foreground.processRef)).toBe(false);
		// The Interrupt also reaches the process of the Teammate round Captain's Turn started; every process it let go of is written down.
		expect(confirmationsOf(env.db).map((row) => row.operation_id)).toContain(foreground.processRef);
		const restarted = await env.restart();
		const listed = await readSessionProcesses(restarted, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		expect(listed.processes.find((row) => row.process_ref === foreground.processRef)).toMatchObject({ state: "stopped" });
		expect(listed.processes.find((row) => row.process_ref === foreground.processRef)?.can_confirm_ended).toBeUndefined();
	});

	it("an unconfirmed Stop becomes unknown after restart without reserving the Teammate", async () => {
		const env = await makeEnv();
		env.state.fail = true;
		await stopBackgroundAgentCommand(env.context, { agentSpawnId: env.spawnToolId, clientCommandId: "cmd_stop_fail" });
		expect(confirmationsOf(env.db)).toEqual([]);
		expect(unsettled(env.context)).toMatchObject([{ state: "stop_failed" }]);
		const restarted = await env.restart();
		// The Agent Stop's side-effect notice is suppressed; unknown alone now leaves it idle.
		expect(unsettled(restarted)).toEqual([]);
		expect((await startRun(restarted, "run_unknown")).status).toBe("accepted");
	});
});

// The host stopped the process but the end confirmation could not be written. Flow cleanup and agent.stop keep both facts
// (stopped; record pending), do not signal again, and a later call writes only the record.
describe("a stop whose end confirmation could not be written (RV6)", () => {
	/** The first write after the host lets go of the process throws once; `heal` is not needed after that. */
	function failNextConfirmationWrite(env: Awaited<ReturnType<typeof makeEnv>>) {
		const db = env.db as unknown as { transaction: (work: never) => unknown };
		const real = db.transaction.bind(db);
		const controller = env.context.shellProcessController as unknown as { stop: (input: never) => Promise<unknown> };
		const realStop = controller.stop.bind(controller);
		let armed = false;
		let failed = false;
		let stops = 0;
		controller.stop = async (input) => { stops += 1; const result = await realStop(input); armed = true; return result; };
		db.transaction = (work) => {
			if (armed && !failed) { failed = true; throw new Error("disk full"); }
			return real(work as never);
		};
		return { stops: () => stops };
	}

	it("Flow lifecycle cleanup: the observation says stopped with the record pending, no second signal, and the next cleanup writes only the record", async () => {
		const env = await makeEnv();
		const probe = failNextConfirmationWrite(env);
		const deps = { db: env.db, shellProcessController: env.context.shellProcessController, now: () => env.world.tick() } as unknown as ExecutionServicesDeps;
		const first = await cleanupManagedShellProcesses(deps, { turnId: "turn_task", reason: "flow_terminal" });
		expect(first.failures ?? []).toEqual([]);
		expect(first.observations).toMatchObject([{ processRef: env.shell.processRef, status: "stopped", endConfirmationNotWritten: { note: "Process stopped; its end record is pending verification." } }]);
		expect(probe.stops()).toBe(1);
		expect(confirmationsOf(env.db)).toEqual([]);
		const second = await cleanupManagedShellProcesses(deps, { turnId: "turn_task", reason: "flow_terminal" });
		expect(second.observations).toMatchObject([{ processRef: env.shell.processRef, status: "stopped" }]);
		expect(second.observations[0]?.endConfirmationNotWritten).toBeUndefined();
		expect(probe.stops()).toBe(1);
		expect(confirmationsOf(env.db).map((row) => row.operation_id)).toEqual([env.shell.processRef]);
	});

	it("agent.stop: not a plain success, names the stopped-but-unrecorded process, and stopping again writes only the record", async () => {
		const env = await makeEnv();
		const probe = failNextConfirmationWrite(env);
		const first = await stopBackgroundAgentCommand(env.context, { agentSpawnId: env.spawnToolId, clientCommandId: "rv6_stop_1" });
		expect(first).toMatchObject({ status: "failed", error: { code: "agent_stop_cleanup_incomplete" } });
		const message = JSON.stringify(first);
		expect(message).toContain("end record is pending verification");
		expect(message).not.toContain("host still holds");
		expect(probe.stops()).toBe(1);
		expect(confirmationsOf(env.db)).toEqual([]);
		const again = await stopBackgroundAgentCommand(env.context, { agentSpawnId: env.spawnToolId, clientCommandId: "rv6_stop_2" });
		expect(again).toMatchObject({ status: "completed" });
		expect(probe.stops()).toBe(1);
		expect(confirmationsOf(env.db).map((row) => row.operation_id)).toEqual([env.shell.processRef]);
	});

	// P8a (cleanup plan): the page's own Stop of one process takes the same path, so a record that could not be written is kept
	// as pending (and written later) instead of throwing out of the command after the host has already let go of the process.
	const pageStop = (env: Awaited<ReturnType<typeof makeEnv>>, id: string) =>
		postShellProcessStopRoute(env.context, { sessionId: env.context.sessionId, operationId: env.shell.toolInvocationId }, { client_command_id: id, payload: stopRequestedBy });

	it("page Stop, record write fails: the command answers (stopped, record pending) instead of throwing, and nothing signals again", async () => {
		const env = await makeEnv();
		finishTurn(env.world, "turn_task", env.tester.conversationId);
		const probe = failNextConfirmationWrite(env);
		const first = await pageStop(env, "p8a_1");
		expect(first.body).toMatchObject({ status: "failed", error: { code: "shell_process_end_record_pending" } });
		expect(JSON.stringify(first.body)).toContain("end record is pending verification");
		expect(probe.stops()).toBe(1);
		expect(env.held.has(env.shell.processRef)).toBe(false);
		expect(confirmationsOf(env.db)).toEqual([]);
		// A retry writes only the record: no second signal, and the answer is a plain completion.
		const again = await pageStop(env, "p8a_2");
		expect(again.body).toMatchObject({ status: "completed" });
		expect(probe.stops()).toBe(1);
		expect(confirmationsOf(env.db).map((row) => row.operation_id)).toEqual([env.shell.processRef]);
		const restarted = await env.restart();
		const listed = await readSessionProcesses(restarted, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		expect(listed.processes).toMatchObject([{ process_ref: env.shell.processRef, state: "stopped" }]);
	});

	// The failure text tells the user to Stop again, so the page must offer exactly that, and say the record is pending.
	it("page Stop, record write fails: both details offer Stop and say the record is pending, and Stop again writes only the record", async () => {
		const env = await makeEnv();
		finishTurn(env.world, "turn_task", env.tester.conversationId);
		const probe = failNextConfirmationWrite(env);
		const first = await pageStop(env, "bc_1");
		expect(JSON.stringify(first.body)).toContain("Stop it again");
		const read = async () => {
			const out: Array<{ actions: string[]; can_stop?: boolean; pending?: boolean; state?: string }> = [];
			for (const id of [env.shell.toolInvocationId, env.shell.processRef]) {
				const detail = await readOperationDetail(env.context, id);
				if (detail.status !== "ok" || detail.view.kind !== "shell") throw new Error("expected shell detail");
				const runtime = detail.view.process?.runtime;
				out.push({ actions: detail.actions.map((action) => action.action_id), can_stop: runtime?.can_stop, pending: runtime?.end_record_pending, state: runtime?.state });
			}
			return out;
		};
		for (const detail of await read()) expect(detail).toEqual({ actions: ["shell_process.stop"], can_stop: true, pending: true, state: "stopped" });
		const listed = await readSessionProcesses(env.context, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		expect(listed.processes[0]).toMatchObject({ can_stop: true, end_record_pending: true });
		const again = await pageStop(env, "bc_2");
		expect(again.body).toMatchObject({ status: "completed" });
		expect(probe.stops()).toBe(1);
		for (const detail of await read()) expect(detail).toMatchObject({ actions: [], can_stop: false, pending: undefined, state: "stopped" });
	});

	it("page Stop, the signal fails and the host still holds the process: stop_failed, no record, retry signals again and then records", async () => {
		const env = await makeEnv();
		finishTurn(env.world, "turn_task", env.tester.conversationId);
		env.state.fail = true;
		const first = await pageStop(env, "p8a_fail_1");
		expect(first.body).toMatchObject({ status: "failed", error: { code: "shell_process_kill_failed" } });
		expect(confirmationsOf(env.db)).toEqual([]);
		expect(unsettled(env.context)).toMatchObject([{ state: "stop_failed" }]);
		env.state.fail = false;
		const again = await pageStop(env, "p8a_fail_2");
		expect(again.body).toMatchObject({ status: "completed" });
		expect(confirmationsOf(env.db).map((row) => row.operation_id)).toEqual([env.shell.processRef]);
	});

	// Two commands of one Agent (A stopped, its record pending; B still held) and the model's own words.
	function mixedEnv(env: Awaited<ReturnType<typeof makeEnv>>) {
		const second = startAsyncShell(env.world, "turn_task", "bg2");
		env.held.add(second.processRef);
		const a = env.shell.processRef;
		const b = second.processRef;
		const db = env.db as unknown as { transaction: (work: never) => unknown };
		const real = db.transaction.bind(db);
		const controller = env.context.shellProcessController as unknown as { stop: (input: { processRef: string }) => Promise<unknown> };
		const realStop = controller.stop.bind(controller);
		let armed = false;
		let failed = false;
		const signals: string[] = [];
		controller.stop = async (input) => {
			signals.push(input.processRef);
			if (input.processRef === b) return stopResult(b, "kill_failed");
			const result = await realStop(input);
			armed = true;
			return result;
		};
		db.transaction = (work) => {
			if (armed && !failed) { failed = true; throw new Error("disk full"); }
			return real(work as never);
		};
		return { a, b, signals };
	}
	const capabilitiesOf = (env: Awaited<ReturnType<typeof makeEnv>>) => createCaptainStopCapabilities({
		db: () => env.db, abortFencedTurns: () => undefined, shellProcessController: () => env.context.shellProcessController, now: () => env.world.tick(),
	});

	it("mixed state, page: A is told as stopped with its record pending, B as still held, never A as held by the host", async () => {
		const env = await makeEnv();
		const { a, b } = mixedEnv(env);
		const first = await stopBackgroundAgentCommand(env.context, { agentSpawnId: env.spawnToolId, clientCommandId: "rv7_page_mixed" });
		expect(first).toMatchObject({ status: "failed", error: { code: "agent_stop_cleanup_incomplete" } });
		const message = (first as { error: { message: string } }).error.message;
		expect(message).toMatch(new RegExp(`Still held by the host[^:]*: ${b}\\.`, "u"));
		expect(message).toMatch(new RegExp(`end record is pending verification: ${a}\\.`, "u"));
		expect(message).not.toMatch(new RegExp(`Still held by the host[^:]*:[^.]*${a}(?!\\w)`, "u"));
	});

	it("mixed state, model text: per-command words; a later call only writes A's record, and says so instead of 'have now been stopped'", async () => {
		const env = await makeEnv();
		const { a, b, signals } = mixedEnv(env);
		const caps = capabilitiesOf(env);
		const asCaptain = { provenance: { turn_id: env.captainTurn } } as never;
		const first = await caps.stop({ agent_spawn_id: env.spawnToolId }, asCaptain);
		expect(first).toMatchObject({ status: "stopped", record_pending_process_refs: [a] });
		const text = agentStopResult(first).modelText;
		expect(text).toMatch(new RegExp(`Still held by the host[^:]*: ${b}\\.`, "u"));
		expect(text).toContain(`end record is pending verification: ${a}.`);
		expect(text).not.toContain("They are still held by the host");
		expect(text).not.toMatch(new RegExp(`Still held by the host[^:]*:[^.]*${a}(?!\\w)`, "u"));
		// Again: A only gets its record (no signal), B is asked to stop again.
		const before = signals.filter((ref) => ref === a).length;
		const second = await caps.stop({ agent_spawn_id: env.spawnToolId }, asCaptain);
		expect(signals.filter((ref) => ref === a).length).toBe(before);
		expect(second).toMatchObject({ status: "already_terminal", record_written_process_refs: [a], unsettled_process_refs: [b] });
		const retriedText = agentStopResult(second).modelText;
		expect(retriedText).toContain(`this call only wrote the missing end record (nothing was stopped again)`);
		expect(retriedText).not.toContain("have now been stopped");
		expect(retriedText).not.toContain("were still held after the earlier stop");
	});

	it("record-only retry with nothing else open: the model text says the record was written, not that the command was held and stopped", async () => {
		const env = await makeEnv();
		const probe = failNextConfirmationWrite(env);
		const caps = capabilitiesOf(env);
		const asCaptain = { provenance: { turn_id: env.captainTurn } } as never;
		await caps.stop({ agent_spawn_id: env.spawnToolId }, asCaptain);
		const again = await caps.stop({ agent_spawn_id: env.spawnToolId }, asCaptain);
		expect(probe.stops()).toBe(1);
		expect(again).toMatchObject({ status: "already_terminal", record_written_process_refs: [env.shell.processRef] });
		expect(again).not.toHaveProperty("retried_process_refs");
		const text = agentStopResult(again).modelText;
		expect(text).toContain("only wrote the missing end record");
		expect(text).not.toMatch(/still held|have now been stopped/u);
	});
});

