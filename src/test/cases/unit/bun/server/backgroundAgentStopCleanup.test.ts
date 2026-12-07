import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type AppServerContext } from "../../../../../server";
import { teammateIdleRuntimeOf, readTeammateIdleReports } from "../../../../../server/settings/teammateIdle";
import { stopBackgroundAgentCommand } from "../../../../../server/runtime/backgroundAgentStop";
import { confirmShellProcessEndedCommand, postShellProcessStopRoute } from "../../../../../server/operations/operationShell";
import { createCaptainStopCapabilities } from "../../../../../server/captain/captainStop";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import {
	resetShellProcessRuntimeStateForTests,
	setShellProcessHostStartedAtForTests,
} from "../../../../../server/operations/shellProcessRuntimeState";
import { shellStopFacts } from "../../../../../execution";
import { ensureCaptainActorConversation, readUndeliveredRuntimeNoticesForQueueSync, spawnAgentChild, startTurn, type SessionDbHandle } from "../../../../../storage";
import { agentStopResult } from "../../../../../tools/builtins/agentStopTool";
import type { ManagedShellProcessSnapshot, ShellSupervisorStopResult } from "../../../../../tools";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import {
	addTeammate,
	addTurn,
	endShell,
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

// When Captain or the user stops a background Teammate, the Turn is stopped at once, but a
// background command the Teammate started may still be held by the host. That is not a finished stop. It stays a visible,
// retryable failure of its own: the Teammate stays busy, Processes lists the process as stop_failed (askable again), a Run
// that binds the Teammate is refused, a second Stop retries the cleanup and only a confirmed ending frees the Teammate.
// The process facts are real durable rows; only the host's process controller is controllable.

const resolver = { teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref: ref as never }; } } };

beforeEach(() => {
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
});
afterEach(() => resetShellProcessRuntimeStateForTests());

type Mode = "ok" | "fail" | "throw";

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

function controllerOf(held: Set<string>, state: { mode: Mode; calls: string[] }): NonNullable<AppServerContext["shellProcessController"]> {
	return {
		snapshot: (processRef) => (held.has(processRef) ? snapshot(processRef) : undefined),
		heldProcessRefs: () => [...held],
		async stop({ processRef }) {
			state.calls.push(processRef);
			if (state.mode === "throw") throw new Error("controller exploded");
			if (state.mode === "fail") return stopResult(processRef, "kill_failed");
			held.delete(processRef);
			return stopResult(processRef, "stopped");
		},
	};
}

function graphBinding(teammates: string[]) {
	return createGraphFixtureBuilder({ contract: { teammate_refs: teammates.map((teammateId) => ({ teammateId: teammateId })) } })
		.start("start")
		.typeScriptNode("work", { code: 'return "worked";' })
		.end("end")
		.edge("s_w", "start", "work")
		.edge("w_e", "work", "end")
		.build();
}

type Env = Awaited<ReturnType<typeof makeEnv>>;

/** Captain asked a Teammate to do a task in the background (notify); the Teammate started a background command and is working. */
async function makeEnv() {
	let db: SessionDbHandle = await openTempSessionDb();
	await persistCompiledGraph(db, "gv_one", graphBinding(["tester"]), resolver);
	let second = 0;
	// The page's explicit Stop stamps its ending with the real clock, so the Session's clock starts in the past; the restart below is far later.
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
	const shell = startAsyncShell(world, "turn_task", "bg");
	const held = new Set<string>([shell.processRef]);
	const state = { mode: "ok" as Mode, calls: [] as string[] };
	const clock = createDeterministicClock({ now: "2030-01-01T02:00:00.000Z", step_ms: 1 });
	const build = (handle: SessionDbHandle, heldRefs: Set<string>): AppServerContext => {
		const controller = controllerOf(heldRefs, state);
		const services = createCurrentTestFlowServices({
			db: handle, ids: createDeterministicIdSource("cleanup"), now: () => clock.tick(), modelCompletion: () => "unused",
			teammateIdleRuntime: () => teammateIdleRuntimeOf(controller),
		});
		return {
			sessionId: handle.session.session_id, db: handle, now: () => world.tick(), shellProcessController: controller,
			flowRunService: services.flowRunService, flowRuntimeService: services.flowRuntimeService, executionControlService: services.executionControlService,
		} as unknown as AppServerContext;
	};
	const env = {
		world, tester, shell, held, state, captainTurn: captainTurn, agentSpawnId: spawnToolId, build,
		context: build(db, held),
		/** The host restarted: the same Session file reopened, this host holds nothing and started after every earlier fact. */
		async restart() {
			db = await reopenTempSessionDb(db);
			(world as { db: SessionDbHandle }).db = db;
			resetShellProcessRuntimeStateForTests();
			setShellProcessHostStartedAtForTests(Date.parse("2031-01-01T00:00:00.000Z"));
			return build(db, new Set());
		},
		get db() { return db; },
	};
	return env;
}

const turnStatus = (env: Env) => (env.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='turn_task'").get() as { status: string }).status;
const startRun = (context: AppServerContext, id: string) => context.flowRunService!.startGraphVersionRun({
	graphId: testGraphIdForVersion("gv_one"), graphVersionId: "gv_one", clientCommandId: id, requestedBy: { actorId: "actor_captain" },
});
const idleOf = (context: AppServerContext) => readTeammateIdleReports(context, ["tester"])[0]!;
const stopAgent = (env: Env, context: AppServerContext, id: string) => stopBackgroundAgentCommand(context, { agentSpawnId: env.agentSpawnId, clientCommandId: id });
/**
 * The ended background command of the Teammate'"'"'s own task owes its exit notice (a background command always does). It is owed to the
 * Teammate, in the conversation of the Turn that started it, and Captain'"'"'s own queue holds nothing for it.
 */
function expectNoticeOwedToTeammate(env: Env, context: AppServerContext = env.context): void {
	const noticeId = shellExitNoticeId(env.shell.toolInvocationId);
	expect(idleOf(context).reasons).toContainEqual(expect.objectContaining({ kind: "notice_owed", object_id: noticeId, state: "shell_exit" }));
	const owed = readUndeliveredRuntimeNoticesForQueueSync(env.db, "teammate");
	expect(owed.map((notice) => [notice.notice_id, notice.caller_conversation_id])).toEqual([[noticeId, env.tester.conversationId]]);
	expect(readUndeliveredRuntimeNoticesForQueueSync(env.db, "captain")).toEqual([]);
}
const stopRequestedBy = { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } };

describe("stopping a background Teammate whose background command cannot be confirmed ended", () => {
	it("reports the failure, keeps the Teammate busy and the Run refused, and lets a second Stop retry until it succeeds", async () => {
		const env = await makeEnv();
		const { context, shell } = env;
		env.state.mode = "fail";

		const first = await stopAgent(env, context, "cmd_stop_1");
		// The Turn is stopped, but the answer is not "completed": the cleanup is what failed, and it names the process.
		expect(turnStatus(env)).toBe("cancelled");
		expect(first).toMatchObject({ status: "failed", command_type: "agent_spawn.stop", error: { code: "agent_stop_cleanup_incomplete" } });
		expect(JSON.stringify(first)).toContain(shell.processRef);
		expect(env.state.calls).toEqual([shell.processRef, shell.processRef]);

		// The Teammate is not idle, and the reason is the process the host still holds.
		expect(idleOf(context).reasons).toMatchObject([{ kind: "process_unsettled", object_id: shell.processRef, state: "stop_failed" }]);
		// Processes lists it as a failed Stop that can be asked again, with the failure; the Agent row says what is left.
		const listed = await readSessionProcesses(context, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		expect(listed.processes).toMatchObject([{ process_ref: shell.processRef, state: "stop_failed", can_stop: true, can_confirm_ended: true, stop_attempt: { status: "kill_failed" } }]);
		expect(listed.agents).toMatchObject([{ agent_spawn_id: env.agentSpawnId, state: "cancelled", can_stop: true, unsettled_process_refs: [shell.processRef] }]);
		// A Run that binds the Teammate is refused and names the process.
		const refused = await startRun(context, "run_while_held");
		expect(refused.status).toBe("rejected");
		expect(refused.rejection?.message).toContain(shell.processRef);

		// A second Stop does not short-circuit on the ended Agent: it asks the host again, and fails the same way while the process stays.
		const again = await stopAgent(env, context, "cmd_stop_2");
		expect(again).toMatchObject({ status: "failed", error: { code: "agent_stop_cleanup_incomplete" } });
		expect(env.state.calls).toHaveLength(4);
		expect(idleOf(context).idle).toBe(false);

		// The host lets go: the retry succeeds, and only then is the Teammate idle and the Run accepted.
		env.state.mode = "ok";
		const retried = await stopAgent(env, context, "cmd_stop_3");
		expect(retried).toMatchObject({ status: "completed", command_type: "agent_spawn.stop" });
		expect(idleOf(context)).toMatchObject({ idle: true, reasons: [] });
		const after = await readSessionProcesses(context, 10);
		if (after.status !== "ok") throw new Error("Processes did not read");
		expect(after.processes).toMatchObject([{ state: "stopped", can_stop: false }]);
		expect(after.processes[0]?.stop_attempt).toBeUndefined();
		expect(after.agents[0]?.can_stop).toBe(false);
		expect(after.agents[0]?.unsettled_process_refs).toBeUndefined();
		expect((await startRun(context, "run_after_retry")).status).toBe("accepted");
		// With nothing left to clean, a further Stop is the plain "already ended".
		expect(await stopAgent(env, context, "cmd_stop_4")).toMatchObject({ status: "already_applied" });
	});

	it("treats a controller that throws like one that cannot stop the process", async () => {
		const env = await makeEnv();
		env.state.mode = "throw";
		const first = await stopAgent(env, env.context, "cmd_throw");
		expect(first).toMatchObject({ status: "failed", error: { code: "agent_stop_cleanup_incomplete" } });
		expect(idleOf(env.context).reasons).toMatchObject([{ kind: "process_unsettled", state: "stop_failed" }]);
		expect(shellStopFacts.failure(env.shell.processRef)).toMatchObject({ status: "error" });
	});

	it("lets the Processes page's own Stop on the process retry it, and frees the Teammate once it succeeds", async () => {
		const env = await makeEnv();
		env.state.mode = "fail";
		await stopAgent(env, env.context, "cmd_stop_1");
		expect(idleOf(env.context).idle).toBe(false);
		env.state.mode = "ok";
		const response = await postShellProcessStopRoute(env.context, { sessionId: env.context.sessionId, operationId: env.shell.toolInvocationId }, { client_command_id: "page_stop", payload: stopRequestedBy });
		expect(response.body).toMatchObject({ status: "completed" });
		expect(idleOf(env.context).idle).toBe(true);
	});

	it("keeps the same facts for the page's explicit Stop of the process (a Stop the host could not finish)", async () => {
		const env = await makeEnv();
		// The Teammate's own task is over; only its background command is left.
		finishTurn(env.world, "turn_task", env.tester.conversationId);
		env.state.mode = "fail";
		const response = await postShellProcessStopRoute(env.context, { sessionId: env.context.sessionId, operationId: env.shell.toolInvocationId }, { client_command_id: "page_stop_fail", payload: stopRequestedBy });
		expect(response.body).toMatchObject({ status: "failed", error: { code: "shell_process_kill_failed" } });
		// Besides the process that could not be stopped, the ended command owes its notice to the Teammate.
		expect(idleOf(env.context).reasons).toMatchObject([
			{ kind: "notice_owed", object_id: shellExitNoticeId(env.shell.toolInvocationId) },
			{ kind: "process_unsettled", object_id: env.shell.processRef, state: "stop_failed" },
		]);
		expectNoticeOwedToTeammate(env);
		const listed = await readSessionProcesses(env.context, 10);
		if (listed.status !== "ok") throw new Error("Processes did not read");
		expect(listed.processes).toMatchObject([{ state: "stop_failed", can_stop: true, stop_attempt: { status: "kill_failed" } }]);
		expect((await startRun(env.context, "run_explicit")).status).toBe("rejected");
		env.state.mode = "ok";
		const retried = await postShellProcessStopRoute(env.context, { sessionId: env.context.sessionId, operationId: env.shell.toolInvocationId }, { client_command_id: "page_stop_retry", payload: stopRequestedBy });
		expect(retried.body).toMatchObject({ status: "completed" });
		// The process is settled; only the owed notice keeps the Teammate busy until it is delivered.
		expect(idleOf(env.context).reasons).toMatchObject([{ kind: "notice_owed", object_id: shellExitNoticeId(env.shell.toolInvocationId) }]);
		deliverShellNotice(env.world, env.tester, "retry", env.shell.toolInvocationId);
		expect(idleOf(env.context).idle).toBe(true);
	});

	it("keeps restart uncertainty informational while preserving the original explicit Stop notice", async () => {
		for (const route of ["agent_stop", "explicit_stop"] as const) {
			const env = await makeEnv();
			env.state.mode = "fail";
			if (route === "agent_stop") await stopAgent(env, env.context, "cmd_before_restart");
			else {
				finishTurn(env.world, "turn_task", env.tester.conversationId);
				await postShellProcessStopRoute(env.context, { sessionId: env.context.sessionId, operationId: env.shell.toolInvocationId }, { client_command_id: "page_before_restart", payload: stopRequestedBy });
			}
			expect(idleOf(env.context).idle).toBe(false);

			const restarted = await env.restart();
			// The new host holds nothing: uncertainty no longer reserves the Teammate.
			// Stopping the Agent ended its command as a side effect: nothing is reported. The Teammate's own explicit Stop of the command
			// ends it as an ordinary background command, so its exit notice is owed to the Teammate (not to Captain).
			const owed = route === "explicit_stop" ? [{ kind: "notice_owed", object_id: shellExitNoticeId(env.shell.toolInvocationId) }] : [];
			expect(idleOf(restarted).reasons).toMatchObject(owed);
			if (route === "explicit_stop") expectNoticeOwedToTeammate(env, restarted);
			else {
				expect(readUndeliveredRuntimeNoticesForQueueSync(env.db, "teammate")).toEqual([]);
				expect(readUndeliveredRuntimeNoticesForQueueSync(env.db, "captain")).toEqual([]);
			}
			const listed = await readSessionProcesses(restarted, 10);
			if (listed.status !== "ok") throw new Error("Processes did not read");
			expect(listed.processes).toMatchObject([{ process_ref: env.shell.processRef, state: "unknown", can_stop: false, can_confirm_ended: true }]);
			if (route === "explicit_stop") {
				const refused = await startRun(restarted, `run_after_restart_${route}`);
				expect(refused.status).toBe("rejected");
				expect(refused.rejection?.message).toContain(env.shell.processRef);
			} else expect(idleOf(restarted).idle).toBe(true);

			const confirmed = await confirmShellProcessEndedCommand(restarted, {
				operationId: env.shell.toolInvocationId, clientCommandId: `confirm_${route}`, requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" },
			} as never);
			expect(confirmed).toMatchObject({ status: "completed" });
			// Confirming the ending settles the process; the owed notice is delivered like any other.
			expect(idleOf(restarted).reasons).toMatchObject(owed);
			if (route === "explicit_stop") deliverShellNotice(env.world, env.tester, `confirm_${route}`, env.shell.toolInvocationId);
			expect(idleOf(restarted).idle).toBe(true);
			expect((await startRun(restarted, `run_confirmed_${route}`)).status).toBe("accepted");
		}
	});
});

describe("Captain's agent.stop over a Teammate's round with a background command", () => {
	function capabilities(env: Env) {
		return createCaptainStopCapabilities({
			db: () => env.db,
			abortFencedTurns: () => undefined,
			shellProcessController: () => env.context.shellProcessController,
			now: () => env.world.tick(),
		});
	}

	it("does not report a stop it could not confirm as a clean one, records the failure, and a second call retries it", async () => {
		const env = await makeEnv();
		const caps = capabilities(env);
		const asCaptain = { provenance: { turn_id: env.captainTurn } } as never;
		env.state.mode = "fail";

		const first = await caps.stop({ agent_spawn_id: env.agentSpawnId }, asCaptain);
		expect(first).toMatchObject({ status: "stopped", child_status: "cancelled", unsettled_process_refs: [env.shell.processRef] });
		expect(agentStopResult(first).modelText).toContain(env.shell.processRef);
		expect(shellStopFacts.failure(env.shell.processRef)).toMatchObject({ status: "kill_failed" });
		expect(idleOf(env.context).idle).toBe(false);

		// The Agent already ended, but its command is still held: asking again retries the cleanup instead of answering "already ended".
		const second = await caps.stop({ agent_spawn_id: env.agentSpawnId }, asCaptain);
		expect(second).toMatchObject({ status: "already_terminal", unsettled_process_refs: [env.shell.processRef] });
		expect(env.state.calls).toHaveLength(4);

		env.state.mode = "ok";
		const third = await caps.stop({ agent_spawn_id: env.agentSpawnId }, asCaptain);
		expect(third).toMatchObject({ status: "already_terminal", retried_process_refs: [env.shell.processRef] });
		expect((third as { unsettled_process_refs?: string[] }).unsettled_process_refs).toBeUndefined();
		expect(shellStopFacts.failure(env.shell.processRef)).toBeUndefined();
		expect(idleOf(env.context).idle).toBe(true);
		// Nothing left: the plain answer, and the controller is not asked again.
		const calls = env.state.calls.length;
		expect(await caps.stop({ agent_spawn_id: env.agentSpawnId }, asCaptain)).toMatchObject({ status: "already_terminal" });
		expect(env.state.calls).toHaveLength(calls);
	});
});

describe("a background command that was not stopped", () => {
	it("frees the Teammate after an ordinary receipt or a restart loss, but keeps a held failed Stop busy", async () => {
		const env = await makeEnv();
		// A command that exits by itself: nothing is held and nothing is unsettled, but a background command always owes its notice.
		env.held.delete(env.shell.processRef);
		finishTurn(env.world, "turn_task", env.tester.conversationId);
		endShell(env.world, env.shell.processRef);
		expect(idleOf(env.context)).toMatchObject({ idle: false, reasons: [{ kind: "notice_owed", object_id: shellExitNoticeId(env.shell.toolInvocationId) }] });
		expectNoticeOwedToTeammate(env);
		deliverShellNotice(env.world, env.tester, "natural", env.shell.toolInvocationId);
		expect(idleOf(env.context)).toMatchObject({ idle: true, reasons: [] });
		expect((await startRun(env.context, "run_natural_end")).status).toBe("accepted");

		// A held failed Stop stays busy; after restart, unknown alone is information.
		const failed = await makeEnv();
		failed.state.mode = "fail";
		await stopAgent(failed, failed.context, "cmd_failed");
		expect(idleOf(failed.context).idle).toBe(false);
		const restarted = await failed.restart();
		expect(idleOf(restarted)).toMatchObject({idle:true,reasons:[]});
	});
});
