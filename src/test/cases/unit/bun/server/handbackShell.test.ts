import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute } from "../../../../../server";
import { disposeCaptainReminderWatch } from "../../../../../server/runtime/reminderWatch";
import { settleDetachedShellCalls } from "../../../../../server/captain/captainFlowRunReattach";
import { resumeRecoveredCaptainAndAgentWork, runCaptainStartupDeliveries } from "../../../../../server/bootstrap/start";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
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
import { ensureTeammateConversation, markManagedShellRunning, recordToolDetachmentInTx, recoverSessionStartup, startManagedShell, type SessionDbHandle } from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";
import { addTeammate, addTurn, finishTool, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { worldOver } from "../../../../support/fixtures/storage/noticeCarrierFixture";
import { testTime } from "../../../../support/common/testTime";

// Handback through the real runtime and a real Shell. A foreground shell.exec with
// handback_seconds is handed back as a background command when the time is up, for Captain and for a Teammate outside any graph. The
// model is faked; the handback timer is a controllable schedule (the real delay is at least 30 seconds): a test fires it itself, either
// while the real command is known to be running (it waits on a file the test writes) or after the real command ended. The shell, the
// process and its end are real. Clock: 2030-01-01.

type Round = { text: string } | { toolCalls: ModelToolCall[] };
type Who = "captain" | "teammate";

class Adapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly delegate = new FakeProviderAdapter();
	readonly requests: Array<{ who: Who; input: string; /** The whole ModelRequest.input the model was sent, as JSON. */ sent: string }> = [];
	private readonly calls = new Map<string, number>();
	constructor(private readonly db: SessionDbHandle, private readonly respond: (who: Who, call: number, input: string) => Round) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities { return this.delegate.capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const turnId = input.request.provenance?.turn_id ?? "";
		const call = (this.calls.get(turnId) ?? 0) + 1;
		this.calls.set(turnId, call);
		const kind = (this.db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(input.request.provenance?.actor_id ?? "") as { actor_kind: string } | undefined)?.actor_kind;
		const who: Who = kind === "captain" ? "captain" : "teammate";
		const turnInput = (this.db.sqlite.prepare("SELECT COALESCE(item.text_body, json_extract(item.json_body,'$.text')) AS text FROM turns turn JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?").get(turnId) as { text: string | null } | undefined)?.text ?? "";
		this.requests.push({ who, input: turnInput, sent: JSON.stringify(input.request.input) });
		const round = this.respond(who, call, turnInput);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
}

const handbackShell = (id: string, command: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, handback_seconds: 30 } as ModelToolCall["arguments_json"] });
const isNotice = (input: string) => input.startsWith("[Runtime notice, not a user message]");

async function until(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function open(respond: (who: Who, call: number, input: string) => Round) {
	const db = await openTempSessionDb();
	const adapter = new Adapter(db, respond);
	const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	const delays: number[] = [];
	// The handback schedule: what the tool asked for, whether it cancelled it, and a way to run it when the test says so.
	const handbacks: Array<{ run: () => void; cancelled: boolean }> = [];
	const workDir = mkdtempSync(join(tmpdir(), "nimblings-handback-"));
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
		ids: createDeterministicIdSource(`handback-${db.session.db_path}`), now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "handback" }, graphGeneratorModel: { provider_id: "fake", model_id: "handback" },
		modelAdapters: [adapter],
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
		// The model asks for 30 seconds; nothing runs until the test fires it.
		shellHandbackSchedule: (run, delayMs) => { delays.push(delayMs); const entry = { run, cancelled: false }; handbacks.push(entry); return () => { entry.cancelled = true; }; },
	});
	return { db, adapter, context, delays, handbacks, workDir, gates: [] as string[] };
}
type Env = Awaited<ReturnType<typeof open>>;
// Cleanup that also runs when the test failed half way. First every gate of this test is released (a gated command that was handed back
// is a background process nobody else would end), then every writer this host started is stopped (the Agent runtime, the exit observer
// and the notice tasks it sent, Captain's queue), then the processes are confirmed gone, and only then the watcher, the directory and (after
// the test) the database go. Each step runs even if an earlier one threw; the first error is raised at the end.
const stop = async (env: Env) => {
	const errors: unknown[] = [];
	const step = async (action: () => unknown) => { try { await action(); } catch (error) { errors.push(error); } };
	await step(() => { for (const go of env.gates) try { writeFileSync(go, ""); } catch { /* the directory is still there here */ } });
	await step(() => env.context.agentRuntime?.stop({ timeoutMs: 5_000 }));
	await step(() => env.context.shellProcessExitObserver?.waitForIdle());
	await step(() => env.context.shellProcessExitObserver?.close());
	// After the exit observer is closed no new notice source can come; Captain's queue is idle only then.
	await step(() => env.context.captainInteractionService?.waitForIdle?.());
	await step(() => disposeCaptainReminderWatch(env.context));
	await step(() => until(() => !gatedProcessesAlive(env.workDir), "the gated commands of this test to exit", 5_000));
	await step(() => rmSync(env.workDir, { recursive: true, force: true }));
	if (errors.length > 0) throw errors[0];
};
/** Whether a command that waits on a gate file inside `workDir` is still running (the directory name is unique to one test). */
function gatedProcessesAlive(workDir: string): boolean {
	const found = spawnSync("pgrep", ["-f", `touch ${workDir}`], { encoding: "utf8" });
	return found.status === 0 && found.stdout.trim().length > 0;
}
/** A real command that writes `<name>.started`, then waits until the test writes `<name>.go`, then prints `text`. */
const gatedCommand = (env: Env, name: string, text: string) => {
	const started = join(env.workDir, `${name}.started`);
	const go = join(env.workDir, `${name}.go`);
	env.gates.push(go);
	return { command: `sh -c 'touch ${started}; while [ ! -f ${go} ]; do sleep 0.02; done; echo ${text}'`, started, go };
};
/** The handback time comes while the real command is known to be running; afterwards the command may end. */
async function handBackWhileRunning(env: Env, gated: { started: string; go: string }, options: { letItEnd?: boolean } = {}) {
	await until(() => existsSync(gated.started) && env.handbacks.length === 1, "the command to run with its handback armed");
	env.handbacks[0]?.run();
	if (options.letItEnd !== false) writeFileSync(gated.go, "");
}
const one = (db: SessionDbHandle, sql: string) => db.sqlite.prepare(sql).get() as Record<string, unknown> | null;
const resultOf = (db: SessionDbHandle) => JSON.parse((one(db, `SELECT result.json_body AS body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id WHERE tool.tool_id='tool:shell.exec' ORDER BY tool.rowid DESC LIMIT 1`) as { body: string }).body) as
	{ ok?: boolean; payload: { structured?: Record<string, unknown>; model_text?: string } };

describe("a foreground shell.exec handed back after its handback time", () => {
	it("for a Teammate outside any graph: the call returns handed_back, the command runs on tracked, and its end is told to that Teammate", async () => {
		let gated: ReturnType<typeof gatedCommand> | undefined;
		const env = await open((who, call, input) => {
			if (who !== "teammate") return { text: "Captain is idle." };
			if (isNotice(input)) return { text: "Noted the job." };
			return call === 1 ? { toolCalls: [handbackShell("long_job", gated?.command ?? "")] } : { text: "Handed back; the job runs on." };
		});
		try {
			gated = gatedCommand(env, "char", "HANDED-BACK-$((40+2))");
			const { conversation_id: conversationId } = ensureTeammateConversation(env.db, { teammate_id: "reviewer", created_at: "2029-12-31T23:59:00.000Z" });
			submitAgentDirectMessage({ db: env.db, conversationId, clientCommandId: "chat_hb", text: "CHAT-HB", at: "2029-12-31T23:59:00.000Z" });
			void env.context.agentRuntime?.drainReadyTurns();
			await handBackWhileRunning(env, gated, { letItEnd: false });
			await until(() => (one(env.db, "SELECT COUNT(*) AS n FROM tool_invocation_detachments") as { n: number }).n === 1, "the handback to be recorded");
			expect(env.delays).toEqual([30_000]);
			expect(one(env.db, "SELECT detached_by FROM tool_invocation_detachments")).toEqual({ detached_by: "handback" });
			await until(() => (one(env.db, "SELECT COUNT(*) AS n FROM turns WHERE conversation_id='" + conversationId + "' AND status='completed'") as { n: number }).n === 1, "the chat Turn to end");
			const result = resultOf(env.db);
			expect(result.payload.structured).toMatchObject({ mode: "background", moved_to_background: true, handed_back: true });
			expect(result.payload.model_text).toMatch(/handed back/i);
			// Only now may the real command end: the chat Turn is over, so its end is the one notice.
			writeFileSync(gated.go, "");
			// The command is a tracked background process of the Teammate whose end is owed to it.
			expect(one(env.db, "SELECT COUNT(*) AS n FROM shell_processes")).toEqual({ n: 1 });
			expect(countNoticeSources(env.db)).toBe(1);
			await until(() => (one(env.db, "SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries") as { n: number }).n === 1, "the end notice to reach the Teammate", 20_000);
			await until(() => env.adapter.requests.some((request) => request.who === "teammate" && isNotice(request.input)), "the notice Turn");
			const delivered = one(env.db, "SELECT item.text_body AS text, item.conversation_id AS conversation FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id") as { text: string; conversation: string };
			expect(delivered.conversation).toBe(conversationId);
			expect(delivered.text).toContain("HANDED-BACK-42");
		} finally {
			await stop(env);
		}
	}, testTime(60_000));

	it("for Captain: the call returns handed_back, and the page row says it was handed back, not moved by the user", async () => {
		let gated: ReturnType<typeof gatedCommand> | undefined;
		const env = await open((who, call, input) => {
			if (who !== "captain") return { text: "unused" };
			if (isNotice(input)) return { text: "Noted the job." };
			return call === 1 ? { toolCalls: [handbackShell("captain_job", gated?.command ?? "")] } : { text: "Handed back; the job runs on." };
		});
		try {
			gated = gatedCommand(env, "captain", "CAPTAIN-HB-$((40+2))");
			const handedBack = handBackWhileRunning(env, gated);
			const sent = await postCaptainUserMessageRoute(env.context, { sessionId: env.context.sessionId }, {
				client_command_id: "hb_captain", payload: { message_text: "Run it.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			await handedBack;
			expect(sent.body).toMatchObject({ status: "completed" });
			expect(one(env.db, "SELECT detached_by FROM tool_invocation_detachments")).toEqual({ detached_by: "handback" });
			expect(resultOf(env.db).payload.structured).toMatchObject({ moved_to_background: true, handed_back: true });
			const page = await readConversationPage(env.context, "conversation_captain");
			const rows: unknown[] = [];
			const walk = (value: unknown) => {
				if (Array.isArray(value)) { value.forEach(walk); return; }
				if (!value || typeof value !== "object") return;
				const tool = (value as { tool?: { tool_id?: string; background?: unknown } }).tool;
				if (tool?.tool_id === "tool:shell.exec" && tool.background) rows.push(tool.background);
				Object.values(value as Record<string, unknown>).forEach(walk);
			};
			walk(page);
			expect(rows[0]).toEqual({ can_move: false, moved_at: expect.any(String), moved_by: "handback" });
			await until(() => (one(env.db, "SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries") as { n: number }).n === 1, "the end notice to reach Captain", 20_000);
		} finally {
			await stop(env);
		}
	}, testTime(60_000));

	it("is not handed back when the command ends before its time: the call is an ordinary foreground result", async () => {
		const env = await open((who, call) => who === "captain" && call === 1 ? { toolCalls: [handbackShell("quick", "echo QUICK-DONE")] } : { text: "Done." });
		try {
			await postCaptainUserMessageRoute(env.context, { sessionId: env.context.sessionId }, {
				client_command_id: "hb_quick", payload: { message_text: "Run it.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			// The real command ended and the call returned; the tool cancelled its handback. A handback that still fires afterwards (a timer that
			// was already due) detaches nothing: the ended call is not released and nothing is written.
			expect(env.delays).toEqual([30_000]);
			expect(env.handbacks).toHaveLength(1);
			expect(env.handbacks[0]?.cancelled).toBe(true);
			env.handbacks[0]?.run();
			expect(one(env.db, "SELECT COUNT(*) AS n FROM tool_invocation_detachments")).toEqual({ n: 0 });
			expect(one(env.db, "SELECT COUNT(*) AS n FROM shell_processes")).toEqual({ n: 0 });
			expect(JSON.stringify(resultOf(env.db))).toContain("QUICK-DONE");
			expect(resultOf(env.db).payload.structured?.moved_to_background).toBeUndefined();
		} finally {
			await stop(env);
		}
	}, testTime(60_000));
});

// S9 step 6: a Teammate's handed-back call across a restart. The call is settled once on the original ToolInvocation as "moved to the
// background", the Turn is continued once by the Agent runtime (the Teammate's own), and the end of the command is another object: a
// notice delivered once, only when a tracked process ends. The facts a restart leaves are written with the storage fixtures (the
// host died); the host, recovery, settlement and the Agent runtime are the real ones. Fixture facts are stamped before the clock.

const toolResultCount = (db: SessionDbHandle, conversationId: string) =>
	(one(db, `SELECT COUNT(*) AS n FROM conversation_items WHERE conversation_id='${conversationId}' AND item_kind='tool_result'`) as { n: number }).n;
const teammateRequests = (env: Env) => env.adapter.requests.filter((request) => request.who === "teammate");

describe("a Teammate's handed-back call across a restart", () => {
	it("is settled once as moved on the original call, and the Teammate's Turn goes on once as the Teammate; no end notice comes for a command that was never tracked", async () => {
		const env = await open((who, ignoredCall, input) => who === "teammate" && !isNotice(input) ? { text: "Carried on after the restart." } : { text: "unused" });
		try {
			const { conversation_id: conversationId } = ensureTeammateConversation(env.db, { teammate_id: "reviewer", created_at: "2029-12-30T00:00:00.000Z" });
			const world = worldOver(env.db, "2029-12-31T00:00:00.000Z");
			const handle = addTeammate(world, "reviewer");
			expect(handle.conversationId).toBe(conversationId);
			const turn = addTurn(world, handle, "hb_restart");
			const call = startTool(world, turn, "hb_call", "tool:shell.exec", { command: "sleep 100", handback_seconds: 30 });
			expect(env.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: call, at: world.tick(), by: "handback" }))).toEqual({ kind: "recorded" });
			// The host died here: the call has no result, no process was ever recorded for it.
			const recovery = recoverSessionStartup({ db: env.db, now: () => "2030-01-02T00:00:00.000Z" });
			expect(recovery.interruptedTurnIds).not.toContain(turn);
			expect(recovery.crashedOperationIds).not.toContain(call);
			await resumeRecoveredCaptainAndAgentWork(env.context, recovery);
			await runCaptainStartupDeliveries(env.context);
			await until(() => (one(env.db, `SELECT status FROM turns WHERE turn_id='${turn}'`) as { status: string }).status === "completed", "the Teammate's Turn to end");
			// Three separate facts. The original call's result: once, as moved and not tracked.
			expect(toolResultCount(env.db, conversationId)).toBe(1);
			expect(resultOf(env.db).payload.structured).toMatchObject({ moved_to_background: true, handed_back: true, process_tracked: false });
			expect(one(env.db, `SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_invocation_id='${call}' AND result_item_id IS NOT NULL`)).toEqual({ n: 1 });
			// The Turn's resumption: one model request for the Teammate after the result (its ModelRequest.input is asserted below).
			expect(teammateRequests(env)).toHaveLength(1);
			expect(env.adapter.requests[0]?.input).toBe("Work for hb_restart.");
			// The model was really sent the stored result: the actual ModelRequest.input carries the moved-call result.
			expect(env.adapter.requests[0]?.sent).toContain("moved_to_background");
			expect(env.adapter.requests[0]?.sent).toContain("process_tracked");
			// The end notice: none (nothing is tracked), and a second settlement finds nothing to settle or resume.
			expect(one(env.db, "SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries")).toEqual({ n: 0 });
			expect(settleDetachedShellCalls(env.context)).toBe(0);
			await env.context.agentRuntime?.waitForIdle();
			expect(teammateRequests(env)).toHaveLength(1);
			expect(toolResultCount(env.db, conversationId)).toBe(1);
		} finally {
			await stop(env);
		}
	}, testTime(60_000));

	it("is not settled again when it already has its result: the end of the lost tracked command is a notice delivered once", async () => {
		const env = await open((who, ignoredCall, input) => who === "teammate" && isNotice(input) ? { text: "Noted the job." } : { text: "unused" });
		try {
			const { conversation_id: conversationId } = ensureTeammateConversation(env.db, { teammate_id: "reviewer", created_at: "2029-12-30T00:00:00.000Z" });
			const world = worldOver(env.db, "2029-12-31T00:00:00.000Z");
			const handle = addTeammate(world, "reviewer");
			const turn = addTurn(world, handle, "hb_tracked");
			const call = startTool(world, turn, "hb_tracked_call", "tool:shell.exec", { command: "sleep 100", handback_seconds: 30 });
			expect(env.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: call, at: world.tick(), by: "handback" }))).toEqual({ kind: "recorded" });
			// The result was stored with the tracked process (the normal handback), then the host died with the process still running.
			finishTool(world, call, { mode: "background", moved_to_background: true, handed_back: true, process_ref: "process_hb_tracked", command_display: "sleep 100" });
			startManagedShell(env.db, { process_ref: "process_hb_tracked", origin_tool_invocation_id: call, command: "sleep 100", created_at: world.tick() });
			markManagedShellRunning(env.db, "process_hb_tracked", { started_at: world.tick() });
			const recovery = recoverSessionStartup({ db: env.db, now: () => "2030-01-02T00:00:00.000Z" });
			await resumeRecoveredCaptainAndAgentWork(env.context, recovery);
			await runCaptainStartupDeliveries(env.context);
			expect(settleDetachedShellCalls(env.context)).toBe(0);
			// The original call keeps the one result it had; the end of the lost command is told to the Teammate once, as a notice.
			expect(toolResultCount(env.db, conversationId)).toBe(1);
			await until(() => (one(env.db, "SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries") as { n: number }).n === 1, "the lost command's notice to reach the Teammate");
			await env.context.agentRuntime?.waitForIdle();
			// One delivery, into the Teammate's own Conversation, carrying the end of that command; a second pass delivers nothing more.
			const delivered = one(env.db, "SELECT item.conversation_id AS conversation, item.text_body AS text FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id") as { conversation: string; text: string };
			expect(delivered.conversation).toBe(conversationId);
			expect(delivered.text).toContain("sleep 100");
			await runCaptainStartupDeliveries(env.context);
			await env.context.agentRuntime?.waitForIdle();
			expect(one(env.db, "SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries")).toEqual({ n: 1 });
			expect(toolResultCount(env.db, conversationId)).toBe(1);
		} finally {
			await stop(env);
		}
	}, testTime(60_000));
});
