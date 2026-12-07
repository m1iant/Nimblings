import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	cleanupSessionShellProcesses, createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts,
	postCaptainUserMessageRoute, postSessionStopRoute, postToolCallMoveToBackgroundRoute,
} from "../../../../../server";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { checkCaptainReminders, disposeCaptainReminderWatch } from "../../../../../server/runtime/reminderWatch";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	attachStopSummaryInTx, deliverFlowRunTerminalAsCaptainInput, deliverFlowRunTerminalsIntoCaptainTurn,
	ensureTeammateConversation, readFlowRunTerminalDeliveryStatusSync, recoverSessionStartup, startTurn, submitAgentDirectMessage, submitCommand, submitSessionStop,
	terminalizeTurn, type SessionDbHandle,
} from "../../../../../storage";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { isConversationDeferredSync } from "../../../../../storage/sessions/sessionStopDeferral";
import { assertAsyncStoreSound } from "../../../../support/fixtures/storage/asyncInvariantAssert.support";
import { AsyncKeepWorld, type KeepReply, keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import {
	addTurn, askUser, finishTool, openIdleWorld, pauseTurn, CAPTAIN_HANDLE, spawnChild, startTool, startUnansweredModelCall,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { endedFlow } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { killBody, openKillHarness, stepResults } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { waitUntil } from "../../../../support/common/wait";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

const CLOCK = "2030-01-01T00:00:00.000Z";
const SUMMARY = "Session Stop requested by user";
const FLOW_NOTICE = "[Runtime notice, not a user message] FlowRun";
const NIMBLING_NOTICE = "[Runtime notice, not a user message] Nimbling";
afterEach(() => vi.useRealTimers());
type Reply = { text: string } | { tools: ModelToolCall[] } | { fail: true };
type RequestInfo = { turnId: string; input: string; role: string; call: number; compaction: boolean; request: ModelRequest };

/** Only the provider is fake. Requests and durable facts are produced by the normal Captain/Agent/Flow runtimes. */
class TraceAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: RequestInfo[] = [];
	private readonly delegate = new FakeProviderAdapter();
	private readonly calls = new Map<string, number>();
	constructor(private readonly db: SessionDbHandle, private readonly reply: (info: RequestInfo) => Promise<Reply>) {}
	capabilities(model: ModelProviderRef): ModelCapabilities { return this.delegate.capabilities(model); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const request = structuredClone(input.request);
		const turnId = request.provenance?.turn_id ?? "";
		const row = this.db.sqlite.prepare(`SELECT actor.actor_kind AS role, COALESCE(item.text_body,json_extract(item.json_body,'$.text')) AS input
			FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?`)
			.get(turnId) as { role: string; input: string };
		const compaction = request.input.at(-1)?.title === "Context checkpoint request";
		const call = (this.calls.get(turnId) ?? 0) + (compaction ? 0 : 1);
		this.calls.set(turnId, call);
		const info = { turnId, ...row, call, compaction, request };
		this.requests.push(info);
		const result = await this.reply(info);
		if ("fail" in result) {
			yield { kind: "failed", error: { code: "provider_bad_request", message: "test-owned unanswered carrier failure", retryable: false } };
		} else if ("text" in result) {
			yield { kind: "text_delta", text: result.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		} else {
			for (const toolCall of result.tools) yield { kind: "tool_call_completed", tool_call: toolCall };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: result.tools } };
		}
	}
}

function gate() {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => { open = resolve; });
	return { promise, open };
}
const requestText = (info: RequestInfo) => info.request.input.map((item) => item.text ?? "").join("\n");
const spawn = (id: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt: "BACKGROUND-RESULT", mode: "background" } });
const count = (db: SessionDbHandle, table: "session_stop_summary_deliveries" | "captain_flow_terminal_deliveries" | "agent_spawn_deliveries" | "captain_runtime_notice_deliveries") =>
	(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const captainTurns = (db: SessionDbHandle) => db.sqlite.prepare("SELECT turn_id,status FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal").all() as Array<{ turn_id: string; status: string }>;

async function makeContext(db: SessionDbHandle, adapter: ModelProviderAdapter, tag: string, options: { fixed?: boolean; compact?: boolean; now?: () => string; realShell?: boolean } = {}) {
	const clock = createDeterministicClock({ now: CLOCK, step_ms: 1 });
	const now = options.now ?? (options.fixed ? () => CLOCK : () => clock.tick());
	await ensureCaptainSessionFacts(db, undefined, now);
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
		ids: createDeterministicIdSource(`async-invariant-${tag}`), now,
		model: { provider_id: "fake", model_id: tag }, graphGeneratorModel: { provider_id: "fake", model_id: tag },
		modelAdapters: [adapter], shellRuntime: options.realShell ? "managed_async" : "disabled",
		...(options.compact ? { captainContextCompactionThresholdTokens: 1 } : {}),
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
	});
}
type Context = Awaited<ReturnType<typeof makeContext>>;
const message = (context: Context, id: string, text: string) => postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
	client_command_id: id, payload: { message_text: text, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
});
const stop = (context: Context, id: string) => postSessionStopRoute(context, { sessionId: context.sessionId, action: "stop" }, killBody(id));
const control = (context: Context, action: "pause" | "continue", sequence: number) => postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action }, {
	client_command_id: `trace_${action}_${sequence}`, payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } },
});

async function startFlow(context: Context, db: SessionDbHandle, tag: string, waiting = false): Promise<string> {
	const builder = createGraphFixtureBuilder().start("start");
	const graph = (waiting ? builder.inputNode("work", { prompt: "Continue?" }) : builder.typeScriptNode("work", { code: 'return "FLOW-RESULT";' }))
		.end("end").edge("in", "start", "work").edge("out", "work", "end").build();
	const version = `gv_invariant_${tag}`;
	await persistCompiledGraph(db, version, graph);
	const started = await context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion(version), graphVersionId: version, clientCommandId: `run_${tag}`, requestedBy: { actorId: "user" } });
	expect(started.status).toBe("accepted");
	if (!started.flowRunId) throw new Error("Flow did not start");
	await drainAppServerRuntime(context, started.flowRunId);
	return started.flowRunId;
}

/** Stop an actual waiting Flow and a Captain model call. The Flow detail is owed but held until a real input carries the summary. */
async function stopWaitingFlow(db: SessionDbHandle, context: Context, adapter: TraceAdapter, held: ReturnType<typeof gate>, tag: string): Promise<string> {
	const flowRunId = await startFlow(context, db, tag, true);
	const running = message(context, `${tag}_initial`, "INITIAL-STOP");
	try {
		await waitUntil(() => adapter.requests.some((r) => r.input === "INITIAL-STOP"), "initial Captain request");
		expect((await stop(context, `${tag}_stop`)).body).toMatchObject({ status: "applied" });
	} finally { held.open(); await running; }
	expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId)).toEqual({ status: "cancelled" });
	expect(count(db, "captain_flow_terminal_deliveries")).toBe(0);
	assertAsyncStoreSound(db, { checkpoint: `${tag}: Stop settled, Flow notice held` });
	return flowRunId;
}

/** A real command stays alive until this test releases its own file, rather than racing a fixed sleep. */
function shellBarrier(db: SessionDbHandle, tag: string) {
	const pidPath = join(db.session.project_root, `${tag}.pid`);
	const releasePath = join(db.session.project_root, `${tag}.release`);
	const scriptPath = join(db.session.project_root, `${tag}.sh`);
	writeFileSync(scriptPath, 'echo $$ > "$1"\nwhile [ ! -f "$2" ]; do sleep 0.02; done\nprintf "%s\\n" "$3"\n');
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	return {
		command: ["sh", scriptPath, pidPath, releasePath, `${tag}-RESULT`].map(quote).join(" "),
		started: () => existsSync(pidPath) && /^\d+\s*$/.test(readFileSync(pidPath, "utf8")),
		pid: () => Number(readFileSync(pidPath, "utf8").trim()),
		release: () => writeFileSync(releasePath, "open"),
	};
}

function assertPidAlive(pid: number): void {
	expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
	expect(() => process.kill(pid, 0)).not.toThrow();
}

async function closeShellTrace(context: Context): Promise<void> {
	await cleanupSessionShellProcesses(context);
	await context.shellProcessExitObserver?.waitForIdle();
	await context.captainInteractionService?.waitForIdle?.();
	await context.agentRuntime?.stop({ timeoutMs: 5000 });
	await context.shellProcessExitObserver?.close();
	disposeCaptainReminderWatch(context);
}

describe("async invariant check: real runtime legal traces", () => {
	it("async invariant check: real managed Captain background shell outlives its Turn and delivers one completed notice", async () => {
		const db = await openTempSessionDb();
		const barrier = shellBarrier(db, "invariant-captain-shell");
		const adapter = new TraceAdapter(db, async (info) => info.input === "CAPTAIN-SHELL" && info.call === 1
			? { tools: [{ tool_call_id: "captain_shell", tool_id: "tool:shell.exec", arguments_json: { command: barrier.command, mode: "background" } }] }
			: { text: "noted" });
		const context = await makeContext(db, adapter, "real-captain-shell", { realShell: true });
		try {
			expect((await message(context, "captain_shell", "CAPTAIN-SHELL")).body).toMatchObject({ status: "completed" });
			await waitUntil(barrier.started, "owned Captain shell pid");
			assertPidAlive(barrier.pid());
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["completed"]);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			expect(db.sqlite.prepare("SELECT operation_status FROM operations JOIN shell_processes ON process_ref=operation_id").all()).toEqual([{ operation_status: "running" }]);
			assertAsyncStoreSound(db, { checkpoint: "real Captain Turn ended, background process still running" });
			barrier.release();
			await waitUntil(() => captainTurns(db).length === 2 && captainTurns(db).at(-1)?.status === "completed", "Captain shell notice completed").catch((error) => {
				throw new Error(`${String(error)}; snapshot=${JSON.stringify({ turns: captainTurns(db), commands: db.sqlite.prepare("SELECT command_type,status,failure_code FROM commands").all(), processes: db.sqlite.prepare("SELECT operation_status,outcome FROM operations JOIN shell_processes ON process_ref=operation_id").all(), requests: adapter.requests.map((request) => ({ role: request.role, turnId: request.turnId, input: request.input.slice(0, 200) })) })}`, { cause: error });
			});
			await context.shellProcessExitObserver?.waitForIdle();
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
			expect(adapter.requests.filter((request) => request.input.includes("invariant-captain-shell-RESULT"))).toHaveLength(1);
			assertAsyncStoreSound(db, { checkpoint: "real Captain shell exit read once" });
		} finally { barrier.release(); await closeShellTrace(context); }
		assertAsyncStoreSound(db);
	});

	it("async invariant check: real managed Teammate direct-chat background shell outlives its Turn and tells its owner once", async () => {
		const db = await openTempSessionDb();
		const barrier = shellBarrier(db, "invariant-teammate-shell");
		const adapter = new TraceAdapter(db, async (info) => info.role === "teammate" && info.input === "TEAMMATE-SHELL" && info.call === 1
			? { tools: [{ tool_call_id: "teammate_shell", tool_id: "tool:shell.exec", arguments_json: { command: barrier.command, mode: "background" } }] }
			: { text: "noted" });
		const context = await makeContext(db, adapter, "real-teammate-shell", { realShell: true });
		const owner = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: context.now?.() });
		const turns = () => db.sqlite.prepare("SELECT turn_id,status,node_run_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal").all(owner.conversation_id) as Array<{ turn_id: string; status: string; node_run_id: string | null }>;
		try {
			submitAgentDirectMessage({ db, conversationId: owner.conversation_id, clientCommandId: "teammate_shell", text: "TEAMMATE-SHELL", at: context.now?.() });
			await context.agentRuntime!.drainReadyTurns();
			await waitUntil(barrier.started, "owned Teammate shell pid");
			assertPidAlive(barrier.pid());
			expect(turns()).toEqual([{ turn_id: expect.any(String), status: "completed", node_run_id: null }]);
			expect(captainTurns(db)).toEqual([]);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			assertAsyncStoreSound(db, { checkpoint: "named Teammate direct chat ended with a live background command" });
			barrier.release();
			await waitUntil(() => turns().length === 2 && turns().at(-1)?.status === "completed", "Teammate shell notice completed");
			await context.shellProcessExitObserver?.waitForIdle();
			expect(turns().every((turn) => turn.node_run_id === null)).toBe(true);
			expect(db.sqlite.prepare(`SELECT item.conversation_id FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id`).all())
				.toEqual([{ conversation_id: owner.conversation_id }]);
			expect(adapter.requests.filter((request) => request.input.includes("invariant-teammate-shell-RESULT"))).toHaveLength(1);
			assertAsyncStoreSound(db, { checkpoint: "named Teammate read its real background result exactly once" });
		} finally { barrier.release(); await closeShellTrace(context); }
		assertAsyncStoreSound(db);
	});

	it("async invariant check: a real foreground shell moved to background may survive its ended originating Turn", async () => {
		const db = await openTempSessionDb();
		const barrier = shellBarrier(db, "invariant-moved-shell");
		const adapter = new TraceAdapter(db, async (info) => info.input === "MOVE-SHELL" && info.call === 1
			? { tools: [{ tool_call_id: "moved_shell", tool_id: "tool:shell.exec", arguments_json: { command: barrier.command, mode: "foreground" } }] }
			: { text: "noted" });
		const context = await makeContext(db, adapter, "real-moved-shell", { realShell: true });
		const running = message(context, "moved_shell", "MOVE-SHELL");
		try {
			await waitUntil(barrier.started, "owned foreground shell pid");
			const tool = db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").get() as { tool_invocation_id: string };
			expect((await postToolCallMoveToBackgroundRoute(context, { sessionId: context.sessionId, operationId: tool.tool_invocation_id }, killBody("move_shell"))).body)
				.toMatchObject({ status: "completed", command_type: "tool_call.move_to_background" });
			expect((await running).body).toMatchObject({ status: "completed" });
			assertPidAlive(barrier.pid());
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["completed"]);
			expect(db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocation_detachments").all()).toEqual([{ tool_invocation_id: tool.tool_invocation_id }]);
			expect(db.sqlite.prepare("SELECT operation_status FROM operations JOIN shell_processes ON process_ref=operation_id").all()).toEqual([{ operation_status: "running" }]);
			assertAsyncStoreSound(db, { checkpoint: "real moved foreground shell runs after its originating Turn ended" });
		} finally { barrier.release(); await running; await closeShellTrace(context); }
		assertAsyncStoreSound(db);
	});

	it.each([{ number: 1, fixed: false }, { number: 11, fixed: true }])("async invariant check: legal trace $number Stop then a new running real-input Turn (fixed clock=$fixed)", async ({ number, fixed }) => {
		if (fixed) { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(CLOCK); }
		const db = await openTempSessionDb();
		const firstGate = gate();
		const nextGate = gate();
		const adapter = new TraceAdapter(db, async (info) => { await (info.input === "FIRST" ? firstGate.promise : nextGate.promise); return { text: "done" }; });
		const context = await makeContext(db, adapter, `new-turn-${number}`, { fixed });
		const first = message(context, "first", "FIRST");
		let next: ReturnType<typeof message> | undefined;
		try {
			await waitUntil(() => adapter.requests.length === 1, "first request");
			await stop(context, "stop_before_new_input");
			firstGate.open(); await first;
			next = message(context, "next", "NEXT");
			await waitUntil(() => adapter.requests.some((r) => r.input === "NEXT"), "new real-input request");
			expect(captainTurns(db).map((t) => t.status)).toEqual(["cancelled", "running"]);
			expect(requestText(adapter.requests.find((r) => r.input === "NEXT")!)).toContain(SUMMARY);
			if (fixed) expect(db.sqlite.prepare("SELECT DISTINCT occurred_at FROM events").all()).toEqual([{ occurred_at: CLOCK }]);
			assertAsyncStoreSound(db, { checkpoint: `legal trace ${number}: new Turn is running` });
		} finally { firstGate.open(); nextGate.open(); await first; await next; await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
		assertAsyncStoreSound(db);
	});

	it("async invariant check: legal trace 2 cancelled Flow appears in summary and one distinct full terminal notice", async () => {
		const db = await openTempSessionDb();
		const held = gate();
		const adapter = new TraceAdapter(db, async (info) => { if (info.input === "INITIAL-STOP") await held.promise; return { text: "noted" }; });
		const context = await makeContext(db, adapter, "flow-summary");
		try {
			const flowRunId = await stopWaitingFlow(db, context, adapter, held, "flow_summary");
			await message(context, "after_flow_stop", "AFTER-FLOW-STOP");
			const info = adapter.requests.find((r) => r.input === "AFTER-FLOW-STOP")!;
			expect(requestText(info)).toContain(SUMMARY);
			expect(requestText(info)).toContain(flowRunId);
			expect(requestText(info)).toContain(FLOW_NOTICE);
			expect(requestText(info).indexOf(SUMMARY)).toBeLessThan(requestText(info).indexOf(FLOW_NOTICE));
			expect(count(db, "session_stop_summary_deliveries")).toBe(1);
			expect(count(db, "captain_flow_terminal_deliveries")).toBe(1);
			assertAsyncStoreSound(db);
		} finally { held.open(); await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});

	it("async invariant check: legal trace 3 queued notice folded into Stop counts once after its command is cancelled", async () => {
		const db = await openTempSessionDb();
		const childGate = gate();
		const adapter = new TraceAdapter(db, async (info) => {
			if (info.role === "nimbling") { await childGate.promise; return { text: "FOLDED-CHILD-ANSWER" }; }
			if (info.input === "SPAWN" && info.call === 1) return { tools: [spawn("fold_child")] };
			return { text: "done" };
		});
		const context = await makeContext(db, adapter, "folded");
		try {
			await message(context, "spawn", "SPAWN");
			await waitUntil(() => adapter.requests.some((r) => r.role === "nimbling"), "held child request");
			await control(context, "pause", 0);
			childGate.open();
			await waitUntil(() => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE status='queued' AND queue_scope='conversation:conversation_captain'").get() as { n: number }).n === 1, "queued child notice");
			const queued = db.sqlite.prepare("SELECT command_id FROM commands WHERE status='queued' AND queue_scope='conversation:conversation_captain'").get() as { command_id: string };
			await stop(context, "fold_stop");
			expect(db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(queued.command_id)).toEqual({ status: "cancelled" });
			await control(context, "continue", 1);
			await message(context, "folded_input", "READ-FOLDED");
			expect(requestText(adapter.requests.find((r) => r.input === "READ-FOLDED")!)).toContain("FOLDED-CHILD-ANSWER");
			expect(adapter.requests.filter((r) => r.input.includes(NIMBLING_NOTICE))).toHaveLength(0);
			expect(count(db, "agent_spawn_deliveries")).toBe(1);
			assertAsyncStoreSound(db);
		} finally { childGate.open(); await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});

	it.each([{ number: 4, compact: false }, { number: 5, compact: true }])("async invariant check: legal trace $number unanswered notice redelivers once (compaction only=$compact)", async ({ number, compact }) => {
		const db = await openTempSessionDb();
		const childGate = gate();
		let firstNoticeTurn: string | undefined;
		const adapter = new TraceAdapter(db, async (info) => {
			if (info.compaction) return { text: "CHECKPOINT-ONLY" };
			if (info.role === "nimbling") { await childGate.promise; return { text: "REDELIVER-CHILD-ANSWER" }; }
			if (info.input === "SPAWN" && info.call === 1) return { tools: [spawn("redeliver_child")] };
			if (info.input.includes(NIMBLING_NOTICE)) {
				firstNoticeTurn ??= info.turnId;
				if (info.turnId === firstNoticeTurn) return { fail: true };
			}
			return { text: "done" };
		});
		const context = await makeContext(db, adapter, `redeliver-${number}`, { compact });
		try {
			await message(context, "spawn", "SPAWN");
			await waitUntil(() => adapter.requests.some((r) => r.role === "nimbling"), "child request");
			childGate.open();
			await waitUntil(() => captainTurns(db).length >= 2 && captainTurns(db)[1]!.status === "failed", "first failed notice carrier");
			// A fresh normal runtime queue scan retries an owed notice; no delivery row is authored by the test.
			await context.captainInteractionService?.kickCaptainQueue?.("conversation_captain");
			await waitUntil(() => captainTurns(db).length === 3 && captainTurns(db)[2]!.status === "completed", "redelivered notice carrier");
			const notices = adapter.requests.filter((r) => r.input.includes(NIMBLING_NOTICE) && !r.compaction);
			expect(notices).toHaveLength(2);
			expect(count(db, "agent_spawn_deliveries")).toBe(2);
			if (compact) {
				expect(adapter.requests.some((r) => r.turnId === firstNoticeTurn && r.compaction)).toBe(true);
				expect(db.sqlite.prepare(`SELECT operation.outcome FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id
					WHERE call.turn_id=? ORDER BY call.call_ordinal`).all(firstNoticeTurn!)).toEqual([{ outcome: "success" }, { outcome: "failure" }]);
			}
			assertAsyncStoreSound(db);
		} finally { childGate.open(); await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});

	it("async invariant check: legal trace 6 effective delivery before Stop remains legal during the new hold", async () => {
		const db = await openTempSessionDb();
		const held = gate();
		const adapter = new TraceAdapter(db, async (info) => { if (info.input === "STOP-ME") await held.promise; return { text: "noted" }; });
		const context = await makeContext(db, adapter, "historical");
		let running: ReturnType<typeof message> | undefined;
		try {
			await startFlow(context, db, "historical");
			await waitUntil(() => captainTurns(db)[0]?.status === "completed", "pre-Stop Flow notice");
			expect(count(db, "captain_flow_terminal_deliveries")).toBe(1);
			running = message(context, "stop_me", "STOP-ME");
			await waitUntil(() => adapter.requests.some((r) => r.input === "STOP-ME"), "Captain request before Stop");
			await stop(context, "historical_stop");
			held.open(); await running;
			expect(count(db, "session_stop_summary_deliveries")).toBe(0);
			assertAsyncStoreSound(db);
		} finally { held.open(); await running; await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});

	it("async invariant check: legal trace 7 failed summary carrier reattaches without a notice during the renewed hold", async () => {
		const db = await openTempSessionDb();
		const initial = gate();
		const failCarrier = gate();
		const adapter = new TraceAdapter(db, async (info) => {
			if (info.input === "INITIAL-STOP") await initial.promise;
			if (info.input === "FAIL-SUMMARY") { await failCarrier.promise; return { fail: true }; }
			return { text: "noted" };
		});
		const context = await makeContext(db, adapter, "reattach");
		let failing: ReturnType<typeof message> | undefined;
		try {
			await stopWaitingFlow(db, context, adapter, initial, "reattach");
			failing = message(context, "fail_summary", "FAIL-SUMMARY");
			await waitUntil(() => adapter.requests.some((r) => r.input === "FAIL-SUMMARY"), "running summary carrier");
			expect(count(db, "session_stop_summary_deliveries")).toBe(1);
			assertAsyncStoreSound(db, { checkpoint: "summary counts while its carrier is running" });
			failCarrier.open(); await failing;
			const before = count(db, "captain_flow_terminal_deliveries");
			await context.captainInteractionService?.kickCaptainQueue?.("conversation_captain");
			expect(count(db, "captain_flow_terminal_deliveries")).toBe(before);
			assertAsyncStoreSound(db, { checkpoint: "carrier failed and hold resumed" });
			await message(context, "reattach", "READ-SUMMARY-AGAIN");
			expect(requestText(adapter.requests.find((r) => r.input === "READ-SUMMARY-AGAIN")!)).toContain(SUMMARY);
			expect(count(db, "session_stop_summary_deliveries")).toBe(2);
			assertAsyncStoreSound(db);
		} finally { initial.open(); failCarrier.open(); await failing; await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});

	it("async invariant check: legal trace 8 three unanswered summaries exhaust and release a pre-existing reminder", async () => {
		const db = await openTempSessionDb();
		const held = gate();
		const adapter = new TraceAdapter(db, async (info) => {
			if (info.input === "INITIAL-STOP") {
				if (info.call === 1) return { tools: [{ tool_call_id: "old_reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 120, note: "OLD-REMINDER-RESULT" } }] };
				await held.promise;
			}
			if (info.input.startsWith("FAIL-SUMMARY-")) return { fail: true };
			return { text: "noted" };
		});
		let atMs = Date.parse(CLOCK);
		const context = await makeContext(db, adapter, "exhausted", { now: () => new Date(atMs++).toISOString() });
		const initial = message(context, "initial", "INITIAL-STOP");
		try {
			await waitUntil(() => adapter.requests.filter((r) => r.input === "INITIAL-STOP").length === 2, "reminder created and Captain awaiting its ordinary answer");
			await stop(context, "exhausted_stop");
			held.open(); await initial;
			const reminder = db.sqlite.prepare("SELECT reminder_id,due_at FROM reminders").get() as { reminder_id: string; due_at: string };
			for (let n = 1; n <= 3; n += 1) {
				await message(context, `fail_${n}`, `FAIL-SUMMARY-${n}`);
				expect(count(db, "session_stop_summary_deliveries")).toBe(n);
				if (n === 2) {
					// The old reminder becomes due while the summary is still held, and cannot start a notice Turn.
					atMs = Math.max(atMs, Date.parse(reminder.due_at));
					expect(checkCaptainReminders(context)).toHaveLength(1);
					await context.captainInteractionService?.kickCaptainQueue?.("conversation_captain");
					expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
				}
				assertAsyncStoreSound(db, { checkpoint: `summary failure ${n}` });
			}
			await context.captainInteractionService?.kickCaptainQueue?.("conversation_captain");
			await waitUntil(() => adapter.requests.some((r) => r.input.includes("OLD-REMINDER-RESULT")), "released old reminder notice");
			await waitUntil(() => captainTurns(db).at(-1)?.status === "completed", "released notice completed");
			await message(context, "fourth", "FOURTH-REAL-INPUT");
			expect(count(db, "session_stop_summary_deliveries")).toBe(3);
			const fourth = adapter.requests.find((r) => r.input === "FOURTH-REAL-INPUT")!;
			expect(db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE producer_turn_id=? AND json_extract(json_body,'$.kind')='session_stop_summary'").all(fourth.turnId)).toEqual([]);
			assertAsyncStoreSound(db);
		} finally { held.open(); await initial; disposeCaptainReminderWatch(context); await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});

	it("async invariant check: legal trace 9 a Flow created after Stop delivers normally while old sources are held", async () => {
		const db = await openTempSessionDb();
		const held = gate();
		const adapter = new TraceAdapter(db, async (info) => { if (info.input === "STOP-ME") await held.promise; return { text: "noted" }; });
		const context = await makeContext(db, adapter, "new-source");
		const running = message(context, "initial", "STOP-ME");
		try {
			await waitUntil(() => adapter.requests.length === 1, "initial Captain call");
			await stop(context, "before_new_flow");
			held.open(); await running;
			const flowRunId = await startFlow(context, db, "new_source");
			await waitUntil(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "new Flow notice");
			expect(adapter.requests.some((r) => r.input.includes(FLOW_NOTICE) && requestText(r).includes(flowRunId))).toBe(true);
			expect(count(db, "session_stop_summary_deliveries")).toBe(0);
			expect(count(db, "captain_flow_terminal_deliveries")).toBe(1);
			assertAsyncStoreSound(db);
		} finally { held.open(); await running; await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});

	it("async invariant check: legal trace 10 completed_with_failures Kill retains the visible unresolved process step", async () => {
		const h = await openKillHarness();
		try {
			h.modes.set(h.sw.captainShell.processRef, "fail");
			await postSessionStopRoute(h.context, { sessionId: h.context.sessionId, action: "kill" }, killBody("legal_failed_process"));
			await h.settle();
			const action = h.killAction();
			expect(stepResults(action)).toMatchObject({ complete: "completed_with_failures", [`process:${h.sw.captainShell.processRef}`]: "failed" });
			expect(h.held.has(h.sw.captainShell.processRef)).toBe(true);
			expect(action.steps.find((step) => step.step_key === `process:${h.sw.captainShell.processRef}`)?.resolved).toBe(false);
			assertAsyncStoreSound(h.world.db);
		} finally { await h.settle(); h.dispose(); }
	});

	// These durable checkpoints use the real storage writers, without a live runtime advancing past queued/waiting/paused.
	// In particular a queued Turn is observed between admission and execution, rather than forged by UPDATE.
	it.each(["queued", "waiting_input", "waiting_agent", "waiting_tool", "pausing", "paused"] as const)(
		"async invariant check: stored legal %s carrier keeps the summary effective when an old Flow notice arrives",
		async (status) => {
			const world = await openIdleWorld(CLOCK);
			const { db } = world;
			const flowRunId = `flow_carrier_${status}`;
			endedFlow(world, flowRunId);
			addTurn(world, CAPTAIN_HANDLE, `anchor_${status}`);
			const stopped = submitSessionStop(db, { kind: "stop", client_command_id: `stop_${status}`, requested_by: { kind: "user" }, now: world.tick() });
			expect(stopped.kind).toBe("applied");
			const carrier = addTurn(world, CAPTAIN_HANDLE, `state_${status}`, { start: status !== "queued" });
			expect(db.transaction((tx) => attachStopSummaryInTx(tx, carrier, world.tick())).kind).toBe("attached");
			if (status === "waiting_input") askUser(world, carrier, `state_${status}`);
			if (status === "waiting_agent") spawnChild(world, CAPTAIN_HANDLE, carrier, `state_${status}`, "foreground");
			if (status === "waiting_tool") startTool(world, carrier, `state_${status}`, "tool:shell.exec", { command: "printf waiting" });
			if (status === "pausing") { startUnansweredModelCall(world, carrier, `state_${status}`); pauseTurn(world, carrier); }
			if (status === "paused") pauseTurn(world, carrier);
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(carrier)).toEqual({ status });
			expect(isConversationDeferredSync(db, CAPTAIN_HANDLE.conversationId)).toBe(false);
			expect(deliverFlowRunTerminalsIntoCaptainTurn(db, { turn_id: carrier, render: () => `Old Flow ${flowRunId} ended.`, at: world.tick() })).toEqual([flowRunId]);
			expect(readFlowRunTerminalDeliveryStatusSync(db, flowRunId)).toEqual({ attempts: 1, counted: true, exhausted: false });
			assertAsyncStoreSound(db, { checkpoint: `summary and Flow notice both retained by ${status} carrier` });
		},
	);

	it("async invariant check: a notice input stays effective through its answered original Turn when its Resume Turn fails unanswered", async () => {
		const world = await openIdleWorld(CLOCK);
		const { db } = world;
		const flowRunId = "flow_any_retained_carrier";
		endedFlow(world, flowRunId);
		expect(deliverFlowRunTerminalAsCaptainInput(db, { flow_run_id: flowRunId, render: () => "FLOW-NOTICE-ANY-CARRIER", now: world.tick() }).kind).toBe("queued");
		const delivery = db.sqlite.prepare("SELECT item_id FROM captain_flow_terminal_deliveries WHERE flow_run_id=?").get(flowRunId) as { item_id: string };
		const original = "turn_any_retained_original";
		db.transaction((tx) => createTurnInTx(tx, { turn_id: original, conversation_id: CAPTAIN_HANDLE.conversationId, actor_id: CAPTAIN_HANDLE.actorId, input_item_id: delivery.item_id, created_at: world.tick() }));
		startTurn(db, original, world.tick());
		const tool = startTool(world, original, "any_retained_answer", "tool:graph.list", {});
		finishTool(world, tool);
		startUnansweredModelCall(world, original, "any_retained_inflight");
		// Simulate startup at an actual in-flight model boundary; no old runtime is alive and no second notice is queued.
		recoverSessionStartup({ db, now: () => world.tick() });
		assertAsyncStoreSound(db);
		const retry = submitCommand(db, { command_type: "turn.retry_interrupted", client_command_id: "resume_any_retained", conversation_id: CAPTAIN_HANDLE.conversationId, turn_id: original, server_ids: { turn_id: "turn_any_retained_retry" }, now: world.tick() });
		expect(retry.kind).toBe("accepted");
		expect(db.sqlite.prepare("SELECT turn_id,status FROM turns WHERE input_item_id=? ORDER BY turn_ordinal").all(delivery.item_id)).toEqual([
			{ turn_id: original, status: "interrupted" }, { turn_id: "turn_any_retained_retry", status: "queued" },
		]);
		assertAsyncStoreSound(db, { checkpoint: "original plus queued Resume share one notice input" });
		startTurn(db, "turn_any_retained_retry", world.tick());
		terminalizeTurn(db, { turn_id: "turn_any_retained_retry", status: "failed", terminal_at: world.tick() });
		expect(readFlowRunTerminalDeliveryStatusSync(db, flowRunId)).toEqual({ attempts: 1, counted: true, exhausted: false });
		assertAsyncStoreSound(db, { checkpoint: "latest retry failed; answered original still retains the notice input" });
	});

	it("async invariant check: later ordinary success preserves a failed carrier without changing the earlier publication checkpoint", async () => {
		const db = await openTempSessionDb();
		const initial = gate();
		const beforeAnswer = gate();
		const afterAnswer = gate();
		const adapter = new TraceAdapter(db, async (info) => {
			if (info.input === "INITIAL-STOP") await initial.promise;
			if (info.input === "LATER-ORDINARY-ANSWER") {
				if (info.call === 1) { await beforeAnswer.promise; return { tools: [{ tool_call_id: "later_answer", tool_id: "tool:graph.list", arguments_json: {} }] }; }
				await afterAnswer.promise;
				return { fail: true };
			}
			return { text: "noted" };
		});
		const context = await makeContext(db, adapter, "later-answer-prefix");
		let running: ReturnType<typeof message> | undefined;
		try {
			const flowRunId = await stopWaitingFlow(db, context, adapter, initial, "later_answer_prefix");
			running = message(context, "later_answer", "LATER-ORDINARY-ANSWER");
			await waitUntil(() => adapter.requests.some((r) => r.input === "LATER-ORDINARY-ANSWER"), "notice delivered before the ordinary answer");
			const carrier = adapter.requests.find((r) => r.input === "LATER-ORDINARY-ANSWER")!.turnId;
			const published = db.sqlite.prepare(`SELECT event.event_seq FROM captain_flow_terminal_deliveries delivery JOIN events event
				ON event.subject_kind='conversation_item' AND event.subject_id=delivery.item_id AND event.event_type='conversation_item.published' WHERE delivery.flow_run_id=?`).get(flowRunId) as { event_seq: number };
			const successes = () => db.sqlite.prepare(`SELECT event.event_seq FROM model_calls call JOIN events event ON event.operation_id=call.model_call_id
				WHERE call.turn_id=? AND event.event_type='operation.terminal' AND json_extract(event.payload_json,'$.outcome')='success' ORDER BY event.event_seq`).all(carrier) as Array<{ event_seq: number }>;
			expect(successes()).toEqual([]);
			expect(readFlowRunTerminalDeliveryStatusSync(db, flowRunId).counted).toBe(true);
			const before = assertAsyncStoreSound(db, { checkpoint: "publication exists; ordinary model answer has not happened" });
			beforeAnswer.open();
			await waitUntil(() => adapter.requests.filter((r) => r.turnId === carrier).length === 2, "one ordinary tool-call answer followed by another model request");
			expect(successes()).toHaveLength(1);
			expect(successes()[0]!.event_seq).toBeGreaterThan(published.event_seq);
			const after = assertAsyncStoreSound(db, { checkpoint: "ordinary success is strictly later than the publication" });
			expect(after.violations).toEqual(before.violations);
			expect(after.undecidable).toEqual(before.undecidable);
			afterAnswer.open(); await running;
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(carrier)).toEqual({ status: "failed" });
			expect(readFlowRunTerminalDeliveryStatusSync(db, flowRunId).counted).toBe(true);
			assertAsyncStoreSound(db, { checkpoint: "failed carrier retains its earlier ordinary answer" });
			await message(context, "after_later_answer", "AFTER-LATER-ANSWER");
			expect(count(db, "captain_flow_terminal_deliveries")).toBe(1);
			assertAsyncStoreSound(db);
		} finally { initial.open(); beforeAnswer.open(); afterAnswer.open(); await running; await context.agentRuntime?.stop({ timeoutMs: 5000 }); }
	});
});

// rework-invariants-2 item 2: a background result whose own text holds "- " list lines. The summary cuts a result over 2,000
// teammates; the checker must judge by the result's own text, not by the first line of the summary that looks like an entry.
describe("async invariant check: a background result with list lines in the Stop summary", () => {
	it.each([
		["short", "lead\n- item one\nshort tail", false],
		["long", `lead\n- item one\n${"y".repeat(3000)}`, true],
	] as const)("async invariant check: real Stop summary carries a %s background result whose text has list lines", async (label, answer, cut) => {
		const world = await AsyncKeepWorld.open({
			tag: `bg-result-lines-${label}`,
			script: (call) => {
				if (call.actorId !== "actor_captain") return { text: answer };
				if (call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice")) return { text: "reading" };
				return call.index === 0
					? { tools: [{ tool_call_id: "child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "work", mode: "background" } }] }
					: { text: "ok" };
			},
		});
		try {
			const reading = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice"));
			await world.sendCaptain("delegate");
			await reading.entered;
			const stopped = await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody(`bg_lines_${label}`));
			expect(stopped.body).toMatchObject({ status: "applied" });
			const stopActionId = (stopped.body as { action: { stop_action_id: string } }).action.stop_action_id;
			reading.release();
			await world.sendCaptain("NEXT real input");
			await vi.waitFor(async () => {
				const turns = await world.turns();
				expect(turns.map((turn) => turn.status)).toEqual(["completed", "cancelled", "completed"]);
			}, { timeout: testTime(15_000), interval: 20 });
			const spawnId = (world.db.sqlite.prepare("SELECT agent_spawn_id FROM agent_spawns").get() as { agent_spawn_id: string }).agent_spawn_id;
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT real input"));
			expect(next && keepRequestText(next)).toContain("- item one");
			expect(next && keepRequestText(next).includes(answer)).toBe(!cut);
			world.expectedSoundness = { undecidable: cut ? [{ invariant: 2, code: "summary_truncated", subject_id: spawnId, stop_action_id: stopActionId, recipient_conversation_id: "conversation_captain" }] : [] };
		} finally { await world.finish(); }
	});
});

// rework-invariants-3 items 1 and 2: the summary judged against what the product delivers. A round the Stop ended is named only;
// a round whose unread result the Stop cut off is told with its result, which is the latest response's non-commentary answer
// Items, joined and trimmed.
describe("async invariant check: background rounds in the Stop summary, as the product tells them", () => {
	type Events = Extract<KeepReply, { events: unknown }>["events"];
	const answer = (parts: Array<{ id: string; text: string; phase?: "commentary" | "final_answer" }>): Events => [
		...parts.flatMap((part) => [
			{ kind: "text_delta" as const, text: part.text, message_id: part.id, ...(part.phase ? { message_phase: part.phase } : {}) },
			{ kind: "message_completed" as const, message_id: part.id, text: part.text, ...(part.phase ? { message_phase: part.phase } : {}) },
		]),
		{ kind: "completed" as const, response: { status: "completed" as const, stop_reason: "stop" as const } },
	];

	it("async invariant check: a round the Stop ended while its tool ran, after saying something, is named only and carried", async () => {
		const tool = { tool_call_id: "child_wait", tool_id: "tool:shell.exec", arguments_json: { command: "sleep 30" } };
		const world = await AsyncKeepWorld.open({
			tag: "round-ended-by-stop",
			script: (call) => {
				if (call.actorId !== "actor_captain") return call.turnRequest === 1
					? { events: [{ kind: "text_delta", text: "Looking first.", message_id: "c1" }, { kind: "message_completed", message_id: "c1", text: "Looking first." },
						{ kind: "tool_call_completed", tool_call: tool }, { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [tool] } }] }
					: { text: "done" };
				return call.index === 0 ? { tools: [{ tool_call_id: "child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "work", mode: "background" } }] } : { text: "ok" };
			},
		});
		try {
			await world.sendCaptain("delegate");
			await vi.waitFor(() => expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations t JOIN operations o ON o.operation_id=t.tool_invocation_id WHERE t.tool_id='tool:shell.exec' AND o.operation_status='running'").get()).toEqual({ n: 1 }), { timeout: testTime(15_000), interval: 20 });
			expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("round_ended_stop"))).body).toMatchObject({ status: "applied" });
			await world.sendCaptain("NEXT real input");
			await vi.waitFor(async () => expect((await world.turns()).at(-1)?.status).toBe("completed"), { timeout: testTime(15_000), interval: 20 });
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT real input"));
			expect(next && keepRequestText(next)).toContain("that this ended");
		} finally { await world.finish(); }
	});

	it.each([
		["padded with spaces and a newline", [{ id: "a1", text: "  final answer\n" }]],
		["only white space", [{ id: "a1", text: "   \n" }]],
		["two answer Items in the last response", [{ id: "a1", text: "part one, " }, { id: "a2", text: "part two" }]],
		["a commentary Item last", [{ id: "a1", text: "THE ANSWER", phase: "final_answer" as const }, { id: "a2", text: "note to self", phase: "commentary" as const }]],
	] as const)("async invariant check: an unread round result %s is carried in full", async (label, parts) => {
		const world = await AsyncKeepWorld.open({
			tag: `round-result-${label.replace(/\W+/g, "-")}`,
			script: (call) => {
				if (call.actorId !== "actor_captain") return { events: answer(parts.map((part) => ({ ...part }))) };
				if (call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice")) return { text: "reading" };
				return call.index === 0 ? { tools: [{ tool_call_id: "child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "work", mode: "background" } }] } : { text: "ok" };
			},
		});
		try {
			const reading = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice"));
			await world.sendCaptain("delegate");
			await reading.entered;
			expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody(`round_result_${label.length}`))).body).toMatchObject({ status: "applied" });
			reading.release();
			await world.sendCaptain("NEXT real input");
			await vi.waitFor(async () => expect((await world.turns()).map((turn) => turn.status)).toEqual(["completed", "cancelled", "completed"]), { timeout: testTime(15_000), interval: 20 });
			const next = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("NEXT real input"));
			expect(next && keepRequestText(next)).toContain("had not finished reading");
		} finally { await world.finish(); }
	});
});
