import { readSessionReopenReportsSync } from "../../../../../storage";
import { postCaptainTurnControlRoute } from "../../../../../server/runtime/commandHandlers";
import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { describe, expect, it, vi } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import { cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../../../../../server/captain/captainFlowTerminalNotices";
import { reattachCaptainFlowRunWaiters, settleDetachedShellCalls } from "../../../../../server/captain/captainFlowRunReattach";
import { shutdownProductSessionExecutionWaiters } from "../../../../../server/bootstrap/start";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { readOpenDetachedShellCalls, readToolMoveStateSync, recordToolDetachmentInTx, spawnAgentChild, startTurn, type SessionDbHandle } from "../../../../../storage";
import { recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { addTeammate, addTurn, finishTool, openIdleWorld, CAPTAIN_HANDLE, startAsyncShell, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { testTime } from "../../../../support/common/testTime";

// The durable "moved to the background" fact survives a restart. A call the user moved is
// "moved" afterwards, never a failure. The click is written with the storage function the route uses (the crash happens after it).

type Round = { text: string } | { tool: string; args: Record<string, unknown> };
class Program implements ModelProviderAdapter {
	readonly id = "fake";
	calls = 0;
	constructor(private readonly respond: (index: number) => Round) {}
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const index = this.calls++;
		const round = this.respond(index);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		const call = { tool_call_id: `captain_call_${index}`, tool_id: round.tool, arguments_json: round.args as never };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
	}
}

const inputGraph = () => createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Continue?" }).end("end")
	.edge("s", "start", "ask").edge("e", "ask", "end").build();
const resultOf = (db: SessionDbHandle, toolId: string) => {
	const row = db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE tool.tool_id=? ORDER BY tool.rowid DESC LIMIT 1`).get(toolId) as { json_body: string } | undefined;
	return row ? (JSON.parse(row.json_body) as { is_error?: boolean; payload: { structured?: Record<string, unknown>; model_text?: string } }) : undefined;
};

function openContext(db: SessionDbHandle, program: Program, clockStart: string): AppServerContext {
	const clock = createDeterministicClock({ now: clockStart, step_ms: 1 });
	const model = { provider_id: "fake", model_id: "tool-call-move-restart" };
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`tool-call-move-restart-${Math.random()}`), now: () => clock.tick(), model, graphGeneratorModel: model,
		modelAdapters: [program], shellRuntime: "disabled",
	});
}

describe("a moved call after a restart", () => {
	it("graph.run: reopening ends a moved wait unknown; Resume preserves the paused Flow", async () => {
		const first = new Program((index) => index === 0 ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it" } } : { text: "Moved." });
		const db = await openTempSessionDb();
		prepareSessionRuntimeStartup(db, "2030-01-01T00:00:00.000Z");
		await ensureCaptainSessionFacts(db, undefined, () => "2030-01-01T00:00:00.000Z");
		await persistCompiledGraph(db, "wait_it", inputGraph());
		const context = openContext(db, first, "2030-01-01T00:00:00.000Z");
		let second: AppServerContext | undefined;
		let reopened: SessionDbHandle | undefined;
		try {
			const pending = postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
				client_command_id: "restart_user", payload: { message_text: "Run the graph.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			}).catch((error) => error);
			await vi.waitFor(() => { if (!db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()) throw new Error("no waiting Flow"); }, { timeout: testTime(15_000), interval: 10 });
			const call = (db.sqlite.prepare("SELECT tool_invocation_id AS id FROM tool_invocations WHERE tool_id='tool:graph.run'").get() as { id: string }).id;
			const flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
			// The host stops: the waiting call yields without a result. The user's click had been written just before.
			shutdownProductSessionExecutionWaiters(context);
			await context.captainInteractionService?.waitForIdle?.();
			await pending;
			expect(db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: call, at: "2030-01-01T00:10:00.000Z" }))).toEqual({ kind: "recorded" });
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			reopened = await reopenTempSessionDb(db);
			prepareSessionRuntimeStartup(reopened, "2030-02-01T00:00:00.000Z");
			recoverSessionStartup({ db: reopened, now: () => "2030-02-01T00:00:00.000Z" });
			const next = new Program(() => ({ text: "Carrying on." }));
			second = openContext(reopened, next, "2030-01-02T00:00:00.000Z");
			expect(reattachCaptainFlowRunWaiters(second)).toHaveLength(0);
			expect(resultOf(reopened, "tool:graph.run")).toBeUndefined();
			expect(reopened.sqlite.prepare("SELECT operation_status,outcome FROM operations WHERE operation_id=?").get(call)).toEqual({ operation_status: "crashed", outcome: "unknown" });
			const old = reopened.sqlite.prepare("SELECT turn_id FROM turns WHERE actor_id='actor_captain' AND status='interrupted'").get() as { turn_id: string };
			expect((await postCaptainTurnControlRoute(second, { sessionId: second.sessionId, turnId: old.turn_id }, {
				client_command_id: "resume_moved", payload: { conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			}, "resume")).body).toMatchObject({ status: "completed" });
			// Reopen parks the Flow (793561dc); moving Captain's wait must not resume it.
			expect(reopened.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "paused" }]);
			expect(await second.executionControlService!.resumeFlowRun({ flowRunId: flowRunId, clientCommandId: "continue_moved_flow", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			expect(reopened.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "waiting_input" }]);
			expect(reopened.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run'").get()).toEqual({ n: 1 });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			await second?.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(60_000));

	it("shell: a moved call whose result was never stored is settled once as moved, not crashed; a plain open call is still crashed", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const moved = startTool(world, addTurn(world, CAPTAIN_HANDLE, "moved"), "moved", "tool:shell.exec", { command: "sleep 100" });
		expect(world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: moved, at: world.tick() }))).toEqual({ kind: "recorded" });
		recoverSessionStartup({ db: world.db, now: () => "2030-02-01T00:00:00.000Z" });
		// Recovery left it open for the host to settle (it is not crashed as unknown).
		expect(["starting", "running"]).toContain((world.db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(moved) as { s: string }).s);
		const context = openContext(world.db, new Program(() => ({ text: "Carrying on." })), "2030-01-02T00:00:00.000Z");
		try {
			expect(settleDetachedShellCalls(context)).toBe(1);
			// This storage-only legacy fixture has no runtime epoch: no report is invented.
			expect(readSessionReopenReportsSync(world.db,{include_resolved:true}).reports).toEqual([]);
			const stored = resultOf(world.db, "tool:shell.exec")!;
			expect(stored.is_error).not.toBe(true);
			expect(stored.payload.structured).toMatchObject({ moved_to_background: true, process_tracked: false });
			expect(String(stored.payload.model_text)).toMatch(/moved this (call|command) to the background/i);
			expect(String(stored.payload.model_text)).toMatch(/restart/i);
			expect(world.db.sqlite.prepare("SELECT operation_status AS s, outcome FROM operations WHERE operation_id=?").get(moved)).toEqual({ s: "finished", outcome: "success" });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM shell_processes").get()).toEqual({ n: 0 });
			// Settled once: a second run finds nothing.
			expect(settleDetachedShellCalls(context)).toBe(0);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(30_000));

	it("shell: a call the host handed back (handback_seconds) whose result was never stored is settled in the caller's own words, not as the user's move (review W1)", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const handed = startTool(world, addTurn(world, CAPTAIN_HANDLE, "handed"), "handed", "tool:shell.exec", { command: "sleep 100", handback_seconds: 60 });
		expect(world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: handed, at: world.tick(), by: "handback" }))).toEqual({ kind: "recorded" });
		recoverSessionStartup({ db: world.db, now: () => "2030-02-01T00:00:00.000Z" });
		const context = openContext(world.db, new Program(() => ({ text: "Carrying on." })), "2030-01-02T00:00:00.000Z");
		try {
			expect(settleDetachedShellCalls(context)).toBe(1);
			const stored = resultOf(world.db, "tool:shell.exec")!;
			expect(stored.payload.structured).toMatchObject({ moved_to_background: true, handed_back: true, process_tracked: false });
			const text = String(stored.payload.model_text);
			expect(text).toContain("You set handback_seconds; the command was handed back to the background, but the host restarted before it was tracked");
			expect(text).not.toMatch(/the user moved/i);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(30_000));

	it("shell: a named Teammate's handed-back call in its direct chat Turn is kept open too: the host settles it after startup, and the Turn is not interrupted", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const tester = addTeammate(world, "tester");
		const turn = addTurn(world, tester, "char_handed");
		const handed = startTool(world, turn, "char_handed", "tool:shell.exec", { command: "sleep 100", handback_seconds: 60 });
		expect(world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: handed, at: world.tick(), by: "handback" }))).toEqual({ kind: "recorded" });
		const recovered = recoverSessionStartup({ db: world.db, now: () => "2030-02-01T00:00:00.000Z" });
		expect(recovered.crashedOperationIds).not.toContain(handed);
		expect(recovered.interruptedTurnIds).not.toContain(turn);
		expect(world.db.sqlite.prepare("SELECT operation_status AS s, (SELECT error_json FROM tool_invocations WHERE tool_invocation_id=?) AS e FROM operations WHERE operation_id=?").get(handed, handed)).toMatchObject({ s: expect.stringMatching(/starting|running/), e: null });
	}, testTime(30_000));

	it("shell: a handed-back call in a Turn a spawn made for a Teammate is kept open by recovery too (K42), like Captain's and a direct chat's", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const caller = addTeammate(world, "caller");
		const worker = addTeammate(world, "worker");
		const callerTurn = addTurn(world, caller, "char_parent");
		const spawnToolId = startTool(world, callerTurn, "char_spawn", "tool:agent.spawn", { task: "t", mode: "background" });
		const spawned = spawnAgentChild(world.db, { agent_spawn_id: spawnToolId, child_actor_id: worker.actorId, input: { task: "t" }, child_turn_id: "turn_char_task", child_input_item_id: "item_char_task", mode: "background", created_at: world.tick() });
		if (spawned.kind !== "spawned") throw new Error(`spawn rejected: ${spawned.code}`);
		finishTool(world, spawnToolId, { agent_spawn_id: spawnToolId });
		startTurn(world.db, spawned.child_turn_id, world.tick());
		const handed = startTool(world, spawned.child_turn_id, "char_task_handed", "tool:shell.exec", { command: "sleep 100", handback_seconds: 60 });
		expect(world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: handed, at: world.tick(), by: "handback" }))).toEqual({ kind: "recorded" });
		const recovered = recoverSessionStartup({ db: world.db, now: () => "2030-02-01T00:00:00.000Z" });
		// Not crashed: the host settles it once after startup as handed back, and the task Turn goes on from that result.
		expect(recovered.crashedOperationIds).not.toContain(handed);
		expect(recovered.interruptedTurnIds).not.toContain(spawned.child_turn_id);
		expect(world.db.sqlite.prepare("SELECT operation_status AS s, (SELECT error_json FROM tool_invocations WHERE tool_invocation_id=?) AS e FROM operations WHERE operation_id=?").get(handed, handed)).toMatchObject({ s: expect.stringMatching(/starting|running/), e: null });
		expect(readOpenDetachedShellCalls(world.db).map((call) => call.tool_invocation_id)).toContain(handed);
	}, testTime(30_000));

	it("shell: an open call that was never moved is crashed as before", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const plain = startTool(world, addTurn(world, CAPTAIN_HANDLE, "plain"), "plain", "tool:shell.exec", { command: "sleep 100" });
		recoverSessionStartup({ db: world.db, now: () => "2030-02-01T00:00:00.000Z" });
		expect(world.db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(plain)).toEqual({ s: "crashed" });
	}, testTime(30_000));
	// N9-C1: the Flow's end was committed, the call's result was not (the host is down: a barrier we control), and the click was written.
	it("graph.run: a Flow that already ended when the moved call is settled is described as ended, and its end is still told exactly once", async () => {
		const first = new Program((index) => index === 0 ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it" } } : { text: "Moved." });
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, () => "2030-01-01T00:00:00.000Z");
		await persistCompiledGraph(db, "wait_it", inputGraph());
		const context = openContext(db, first, "2030-01-01T00:00:00.000Z");
		let second: AppServerContext | undefined;
		try {
			const pending = postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
				client_command_id: "ended_user", payload: { message_text: "Run the graph.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			}).catch((error) => error);
			await vi.waitFor(() => { if (!db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()) throw new Error("no waiting Flow"); }, { timeout: testTime(15_000), interval: 10 });
			const call = (db.sqlite.prepare("SELECT tool_invocation_id AS id FROM tool_invocations WHERE tool_id='tool:graph.run'").get() as { id: string }).id;
			const flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
			shutdownProductSessionExecutionWaiters(context);
			await context.captainInteractionService?.waitForIdle?.();
			await pending;
			// The barrier: nothing waits on the call now. The Flow's end commits first, then the click.
			await cancelFlowRunCommand(context, { flowRunId: flowRunId, clientCommandId: "end_before_settle", requestedBy: { actorId: "user" } });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").get()).toEqual({ status: "cancelled" });
			expect(db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(call)).toEqual({ result_item_id: null });
			expect(db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: call, at: "2030-01-01T00:10:00.000Z" }))).toEqual({ kind: "recorded" });
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			const reopened = await reopenTempSessionDb(db);
			recoverSessionStartup({ db: reopened, now: () => "2030-02-01T00:00:00.000Z" });
			second = openContext(reopened, new Program(() => ({ text: "Noted." })), "2030-01-02T00:00:00.000Z");
			await Promise.all(reattachCaptainFlowRunWaiters(second));
			const stored = resultOf(reopened, "tool:graph.run")!;
			expect(stored.is_error).not.toBe(true);
			expect(stored.payload.structured).toMatchObject({ moved_to_background: true, flow_run_id: flowRunId, status: "cancelled", flow_ended: true });
			const text = String(stored.payload.model_text);
			expect(text).toMatch(/already ended: cancelled/i);
			expect(text).not.toMatch(/keeps running|still running/i);
			expect(String(stored.payload.structured?.summary ?? "") + text).not.toMatch(/keeps running/);
			// The end is reported through its own channel, once, and not by this result.
			deliverCaptainFlowRunTerminalNoticesAndKick(second);
			deliverCaptainFlowRunTerminalNoticesAndKick(second);
			await second.captainInteractionService?.waitForIdle?.();
			expect(reopened.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries WHERE flow_run_id=?").get(flowRunId)).toEqual({ n: 1 });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			await second?.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(60_000));

	// U1: another call of the same Turn is crashed by this recovery, which interrupts the Turn: the moved call is settled in the same start.
	it("shell: a moved call with no result whose Turn this recovery interrupts is settled in the same start, not left running", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const turnId = addTurn(world, CAPTAIN_HANDLE, "two");
		// Another operation of the same Turn that recovery crashes and that takes the Turn down: foreground external work (a foreground command's
		// process). A background command no longer does: it belongs to no Turn (supplement 1). A foreground command's running
		// process row exists only in this test (production writes process rows for background commands only): the state is built here to
		// guard that foreground work still takes its Turn down. The real moved-call-in-a-lost-command's-Turn case is in shell-wait-retirement.test.ts.
		startAsyncShell(world, turnId, "two_bg", { mode: "foreground" });
		const moved = startTool(world, turnId, "two_moved", "tool:shell.exec", { command: "sleep 100" });
		expect(world.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: moved, at: world.tick() }))).toEqual({ kind: "recorded" });
		const recovered = recoverSessionStartup({ db: world.db, now: () => "2030-02-01T00:00:00.000Z" });
		expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "interrupted" });
		const op = world.db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(moved) as { s: string };
		expect(["finished", "crashed"]).toContain(op.s);
		expect(recovered.crashedOperationIds).toContain(moved);
		// Its result says what is true of a moved call, not the generic "process exited" text.
		const error = JSON.parse((world.db.sqlite.prepare("SELECT error_json FROM tool_invocations WHERE tool_invocation_id=?").get(moved) as { error_json: string }).error_json) as { code: string; message: string };
		expect(error.code).not.toBe("process_loss_unknown");
		expect(error.message).toMatch(/user moved this (call|command) to the background/i);
		expect(error.message).toMatch(/no longer tracked/i);
		expect(error.message).toMatch(/may (still be running|have ended)|still be running or (have )?ended/i);
		expect(error.message).toMatch(/check its effects/i);
		// And the page does not call it moved any more.
		expect(readToolMoveStateSync(world.db, moved)).toEqual({ can_move: false });
	}, testTime(30_000));
});
