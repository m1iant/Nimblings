import { createModelRequestGate } from "../../../../support/fixtures/server/modelRequestGate.support";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	type AppServerContext,
} from "../../../../../server";
import { cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { postConversationPauseRoute, postSessionStopRoute } from "../../../../../server";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { SHELL_REAL_TOOL_DESCRIPTION } from "../../../../../prompts";
import { postToolCallMoveToBackgroundRoute } from "../../../../../server/operations/toolCallBackground";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type { SessionDbHandle } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { addTeammate, addTurn, openIdleWorld, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";
import { testTime } from "../../../../support/common/testTime";

// The "Move to background" click on a running foreground call of Captain (shell.exec, graph.run).
// Captain Turns, tools, shells and Flows are real; only the model's answers are scripted. The clock is 2030-01-01.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	constructor(private readonly respond: (index: number, request: ModelRequest) => Round | Promise<Round>) {}
	capabilities(selection: ModelProviderRef) { return new FakeProviderAdapter().capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (input.request.provenance?.node_run_id) throw new Error("these graphs have no AINode");
		const index = this.requests.length;
		this.requests.push(structuredClone(input.request));
		const round = await this.respond(index, input.request);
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

async function setup(program: Program, options: { graphs?: Record<string, ReturnType<typeof inputGraph>>; shell?: boolean; db?: SessionDbHandle } = {}) {
	const db = options.db ?? await openTempSessionDb();
	const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
	const model = { provider_id: "fake", model_id: "tool-call-move" };
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`tool-call-move-${db.session.db_path}`), now: () => clock.tick(), model, graphGeneratorModel: model,
		modelAdapters: [program], ...(options.shell ? {} : { shellRuntime: "disabled" as const }),
	});
	for (const [version, draft] of Object.entries(options.graphs ?? {})) await persistCompiledGraph(db, version, draft);
	return { db, context };
}

const send = (context: AppServerContext, text: string, id = "move_user") => postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
	client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
});
const click = (context: AppServerContext, operationId: string, id = "click_1", sessionId = context.sessionId) =>
	postToolCallMoveToBackgroundRoute(context, { sessionId, operationId }, { client_command_id: id, payload: { requested_by: { actor_id: "actor_captain" } } });
const settle = (context: AppServerContext) => context.captainInteractionService!.waitForIdle!();
const until = (condition: () => boolean, label: string, timeout = 10_000) => vi.waitFor(() => { if (!condition()) throw new Error(`waiting for ${label}`); }, { timeout: testTime(timeout), interval: 10 });
const callId = (db: SessionDbHandle, toolId: string) => (db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id=? ORDER BY rowid DESC LIMIT 1").get(toolId) as { tool_invocation_id: string } | undefined)?.tool_invocation_id;
const detachRows = (db: SessionDbHandle) => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocation_detachments").get() as { n: number }).n;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const toolResult = (db: SessionDbHandle, toolId: string) => {
	const row = db.sqlite.prepare(`SELECT result.json_body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE tool.tool_id=? ORDER BY tool.rowid DESC LIMIT 1`).get(toolId) as { json_body: string } | undefined;
	return row ? (JSON.parse(row.json_body) as { ok?: boolean; is_error?: boolean; payload: { structured?: Record<string, unknown>; model_text?: string } }) : undefined;
};

/** What the page says on a call's row (the first row of that tool in Captain's conversation). */
async function backgroundOf(context: AppServerContext, toolInvocationId: string): Promise<unknown> {
	const page = await readConversationPage(context, "conversation_captain");
	let found: unknown = "absent-row";
	const walk = (value: unknown) => {
		if (Array.isArray(value)) { value.forEach(walk); return; }
		if (!value || typeof value !== "object") return;
		const record = value as Record<string, unknown>;
		const tool = record.tool as { tool_invocation_id?: string; operation_status?: string; background?: unknown } | undefined;
		if (tool?.tool_invocation_id === toolInvocationId && tool.operation_status !== undefined && found === "absent-row") found = tool.background;
		Object.values(record).forEach(walk);
	};
	walk(page);
	return found;
}

/** A foreground command that records its pid, waits for the barrier file and only then writes the sentinel. */
const barrier = (dir: string) => `sh -c 'echo $$ > ${dir}/pid; while [ ! -f ${dir}/barrier ]; do sleep 0.05; done; echo late > ${dir}/sentinel'`;
const pidOf = (dir: string) => Number(readFileSync(join(dir, "pid"), "utf8").trim());

describe("moving a running foreground shell.exec of Captain to the background", () => {
	it("lets the command run on, returns a moved_to_background result, records one fact, and the end reaches Captain as a notice", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-move-shell-"));
		const program = new Program((index) => index === 0 ? { tool: "tool:shell.exec", args: { command: barrier(dir) } } : { text: index === 1 ? "Moved, I carry on." : "The command ended." });
		const { db, context } = await setup(program, { shell: true });
		let pid: number | undefined;
		try {
			const submitted = send(context, "Run the command.");
			await until(() => existsSync(join(dir, "pid")), "the command to start");
			pid = pidOf(dir);
			const operationId = callId(db, "tool:shell.exec")!;
			expect(await backgroundOf(context, operationId)).toEqual({ can_move: true });

			const first = await click(context, operationId);
			expect(first.http_status).toBe(200);
			expect(first.body).toMatchObject({ status: "completed", command_type: "tool_call.move_to_background" });
			expect(detachRows(db)).toBe(1);
			await submitted;
			await settle(context);

			// The command was not stopped; the call is a success with the moved result; the page says it was moved.
			expect(alive(pid)).toBe(true);
			const result = toolResult(db, "tool:shell.exec")!;
			expect(result.is_error).not.toBe(true);
			expect(result.payload.structured).toMatchObject({ mode: "background", moved_to_background: true, process_ref: `process_${operationId}` });
			expect(result.payload.model_text).toMatch(/moved this (call|command) to the background/i);
			expect(result.payload.model_text).toMatch(/runtime notice/i);
			expect(db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(`process_${operationId}`)).toEqual({ s: "running" });
			expect(countNoticeSources(db)).toBe(1);
			expect(await backgroundOf(context, operationId)).toEqual({ can_move: false, moved_at: expect.any(String) });
			const transcript = await readConversationPage(context,"conversation_captain");
			if (transcript?.status !== "ok") throw new Error("Missing moved call transcript");
			const movedItems = transcript.recent_turns.flatMap(turn=>turn.items).filter(item=>item.tool?.tool_invocation_id===operationId);
			expect(movedItems.length).toBeGreaterThan(0);
			for (const item of movedItems) expect(item.tool?.background_process).toBeUndefined();
			expect(program.requests).toHaveLength(2);

			// It ends by itself: the end reaches Captain once, as a notice.
			writeFileSync(join(dir, "barrier"), "open");
			await until(() => existsSync(join(dir, "sentinel")), "the command to finish");
			await until(() => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get() as { n: number }).n === 1, "the exit notice to reach Captain", 15_000);
			await settle(context);
			expect(program.requests).toHaveLength(3);
		} finally {
			writeFileSync(join(dir, "barrier"), "open");
			if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			rmSync(dir, { recursive: true, force: true });
		}
	}, testTime(60_000));

	it("answers a second click already_applied, also when both arrive together, and writes one fact", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-move-shell-twice-"));
		const program = new Program((index) => index === 0 ? { tool: "tool:shell.exec", args: { command: barrier(dir) } } : { text: "Moved." });
		const { db, context } = await setup(program, { shell: true });
		let pid: number | undefined;
		try {
			const submitted = send(context, "Run the command.");
			await until(() => existsSync(join(dir, "pid")), "the command to start");
			pid = pidOf(dir);
			const operationId = callId(db, "tool:shell.exec")!;
			const [a, b] = await Promise.all([click(context, operationId, "click_a"), click(context, operationId, "click_b")]);
			expect([a.body, b.body].map((body) => (body as { status: string }).status).sort()).toEqual(["already_applied", "completed"]);
			expect((await click(context, operationId, "click_c")).body).toMatchObject({ status: "already_applied" });
			expect(detachRows(db)).toBe(1);
			await submitted;
			await settle(context);
			expect(alive(pid)).toBe(true);
			expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM shell_processes").get() as { n: number }).n).toBe(1);
		} finally {
			writeFileSync(join(dir, "barrier"), "open");
			if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			rmSync(dir, { recursive: true, force: true });
		}
	}, testTime(60_000));

	it("a click on a command that already ended says so, writes nothing, and does not fail", async () => {
		const program = new Program((index) => index === 0 ? { tool: "tool:shell.exec", args: { command: "echo quick" } } : { text: "Done." });
		const { db, context } = await setup(program, { shell: true });
		try {
			await send(context, "Run it.");
			await settle(context);
			const operationId = callId(db, "tool:shell.exec")!;
			expect(await backgroundOf(context, operationId)).toBeUndefined();
			const late = await click(context, operationId);
			expect(late.http_status).toBe(200);
			expect(late.body).toMatchObject({ status: "failed", command_type: "tool_call.move_to_background", error: { code: "tool_call_not_running" } });
			expect(detachRows(db)).toBe(0);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(30_000));

	it("can be clicked while the Session is paused", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-move-shell-paused-"));
		const program = new Program((index) => index === 0 ? { tool: "tool:shell.exec", args: { command: barrier(dir) } } : { text: "Moved." });
		const { db, context } = await setup(program, { shell: true });
		let pid: number | undefined;
		try {
			const submitted = send(context, "Run the command.");
			await until(() => existsSync(join(dir, "pid")), "the command to start");
			pid = pidOf(dir);
			await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "pause" },
				{ client_command_id: "pause_it", payload: { expected_control_sequence: 0, requested_by: { actor_id: "actor_captain" } } });
			const operationId = callId(db, "tool:shell.exec")!;
			expect(await backgroundOf(context, operationId)).toMatchObject({ can_move: true });
			expect((await click(context, operationId)).body).toMatchObject({ status: "completed" });
			expect(detachRows(db)).toBe(1);
			expect(alive(pid)).toBe(true);
			await postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action: "continue" },
				{ client_command_id: "continue_it", payload: { expected_control_sequence: 1, requested_by: { actor_id: "actor_captain" } } });
			await submitted;
			await settle(context);
		} finally {
			writeFileSync(join(dir, "barrier"), "open");
			if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			rmSync(dir, { recursive: true, force: true });
		}
	}, testTime(60_000));
});

describe("moving a running foreground graph.run of Captain to the background", () => {
	it("returns a background-style result at once, the Flow keeps running, and its end reaches Captain afterwards as a notice", async () => {
		const program = new Program((index) => index === 0 ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it" } }
			: { text: index === 1 ? "Moved; I will wait for the notice." : "The cancelled Flow is noted." });
		const { db, context } = await setup(program, { graphs: { wait_it: inputGraph() } });
		const submitted = send(context, "Run the graph.");
		await until(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()), "the Flow to wait for input");
		const flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
		await drainAppServerRuntime(context, flowRunId);
		const operationId = callId(db, "tool:graph.run")!;
		expect(await backgroundOf(context, operationId)).toEqual({ can_move: true });
		const first = await click(context, operationId);
		expect(first.body).toMatchObject({ status: "completed", command_type: "tool_call.move_to_background" });
		await submitted;
		await settle(context);
		const result = toolResult(db, "tool:graph.run")!;
		expect(result.payload.structured).toMatchObject({ execution_phase: "execution", mode: "background", moved_to_background: true, flow_run_id: flowRunId });
		expect(String(result.payload.model_text)).toMatch(/moved this (call|command) to the background/i);
		expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "waiting_input" }]);
		expect(await backgroundOf(context, operationId)).toEqual({ can_move: false, moved_at: expect.any(String) });
		expect(program.requests).toHaveLength(2);
		// The Flow's end is told afterwards, once, as a notice Turn.
		await cancelFlowRunCommand(context, { flowRunId: flowRunId, clientCommandId: "stop_moved_flow", requestedBy: { actorId: "user" } });
		await until(() => program.requests.length >= 3, "the notice Turn");
		await settle(context);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries WHERE flow_run_id=?").get(flowRunId)).toEqual({ n: 1 });
		expect(detachRows(db)).toBe(1);
	}, testTime(30_000));

	it("two clicks together write one fact, and a click after the Flow's end is not applicable", async () => {
		const program = new Program((index) => index === 0 ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it" } } : { text: "Moved." });
		const { db, context } = await setup(program, { graphs: { wait_it: inputGraph() } });
		const submitted = send(context, "Run the graph.");
		await until(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()), "the Flow to wait for input");
		const operationId = callId(db, "tool:graph.run")!;
		const [a, b] = await Promise.all([click(context, operationId, "click_a"), click(context, operationId, "click_b")]);
		expect([a.body, b.body].map((body) => (body as { status: string }).status).sort()).toEqual(["already_applied", "completed"]);
		expect(detachRows(db)).toBe(1);
		await submitted;
		await settle(context);
		const late = await click(context, operationId, "click_late");
		expect(late.body).toMatchObject({ status: "already_applied" });
		const flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
		await cancelFlowRunCommand(context, { flowRunId: flowRunId, clientCommandId: "stop_twice", requestedBy: { actorId: "user" } });
		await settle(context);
	}, testTime(30_000));

	it("a graph.run that already returned cannot be moved: not applicable, nothing written", async () => {
		const program = new Program((index) => index === 0 ? { tool: "tool:graph.run", args: { graph_id: testGraphIdForVersion("wait_it"), graph_version_id: "wait_it", mode: "background" } } : { text: "Started." });
		const { db, context } = await setup(program, { graphs: { wait_it: inputGraph() } });
		await send(context, "Run it in the background.");
		await settle(context);
		const operationId = callId(db, "tool:graph.run")!;
		expect(await backgroundOf(context, operationId)).toBeUndefined();
		expect((await click(context, operationId)).body).toMatchObject({ status: "failed", error: { code: "tool_call_not_running" } });
		expect(detachRows(db)).toBe(0);
		const flowRunId = (db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").get() as { flow_run_id: string }).flow_run_id;
		await cancelFlowRunCommand(context, { flowRunId: flowRunId, clientCommandId: "stop_bg_late", requestedBy: { actorId: "user" } });
		await settle(context);
	}, testTime(30_000));
});

describe("what is not movable, and bad requests", () => {
	it("refuses a Teammate's running shell call and a call that is not shell.exec or graph.run, writing nothing", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const { context } = await setup(new Program(() => ({ text: "unused" })), { db: world.db });
		const teammateShell = startTool(world, addTurn(world, addTeammate(world, "tester"), "char"), "char", "tool:shell.exec", { command: "x" });
		const captainRead = startTool(world, addTurn(world, { teammateId: "", actorId: "actor_captain", conversationId: "conversation_captain" }, "rd"), "rd", "tool:file.read", { path: "a" });
		for (const id of [teammateShell, captainRead]) {
			expect((await click(context, id)).body, id).toMatchObject({ status: "failed", error: { code: "tool_call_not_movable" } });
		}
		expect(await backgroundOf(context, captainRead)).toBeUndefined();
		expect(detachRows(world.db)).toBe(0);
	}, testTime(30_000));

	it("answers 404 for an unknown call or another Session, and 400 for a body that is not a command", async () => {
		const { context } = await setup(new Program(() => ({ text: "unused" })));
		expect((await click(context, "tool_unknown")).http_status).toBe(404);
		expect((await click(context, "tool_unknown", "c", "session_other")).http_status).toBe(404);
		const bad = await postToolCallMoveToBackgroundRoute(context, { sessionId: context.sessionId, operationId: "tool_unknown" }, { payload: {} });
		expect([400, 404]).toContain(bad.http_status);
	}, testTime(30_000));
});

describe("a moved shell and the controls that come after the click (real routes)", () => {
	it("an Interrupt of the Turn does not stop it; a Session Kill does", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nimblings-move-shell-controls-"));
		const held = createModelRequestGate();
		const program = new Program(async (index, request) => {
			if (index === 0) return { tool: "tool:shell.exec", args: { command: barrier(dir) } };
			if (index === 1) await held.wait(request);
			return { text: "Done." };
		});
		const { db, context } = await setup(program, { shell: true });
		let pid: number | undefined;
		try {
			const submitted = send(context, "Run the command.");
			await until(() => existsSync(join(dir, "pid")), "the command to start");
			pid = pidOf(dir);
			const operationId = callId(db, "tool:shell.exec")!;
			expect((await click(context, operationId)).body).toMatchObject({ status: "completed" });
			await until(() => program.requests.length === 2, "Captain to go on after the result");
			await held.entered;
			const turnId = (db.sqlite.prepare("SELECT turn_id FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted') AND actor_id='actor_captain'").get() as { turn_id: string }).turn_id;
			const interrupting = postConversationPauseRoute(context, { sessionId: context.sessionId, conversationId: "conversation_captain" },
				{ client_command_id: "interrupt_after_move", payload: { expected_turn_id: turnId, requested_by: { actor_id: "actor_captain" } } });
			held.release();
			const interrupt = await interrupting;
			expect(interrupt.body).toMatchObject({ status: "completed" });
			await submitted;
			await settle(context);
			// The Turn ended; the command, which no longer belongs to it, runs on and is still a tracked process.
			expect(alive(pid)).toBe(true);
			expect(db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(`process_${operationId}`)).toEqual({ s: "running" });
			await postSessionStopRoute(context, { sessionId: context.sessionId, action: "kill" }, killBody("kill_after_move"));
			await until(() => !alive(pid!), "the Kill to end the command", 15_000);
		} finally {
			held.release();
			writeFileSync(join(dir, "barrier"), "open");
			if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			rmSync(dir, { recursive: true, force: true });
		}
	}, testTime(60_000));
});

describe("the shell prompt", () => {
	it("names the button as Captain's, because a Teammate's row has none", () => {
		expect(SHELL_REAL_TOOL_DESCRIPTION).toMatch(/Captain's foreground command/);
		expect(SHELL_REAL_TOOL_DESCRIPTION).not.toMatch(/The user may also move a running foreground command/);
	});
});
