import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	postSessionStopRoute,
	readConversationPage,
} from "../../../../../server";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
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
import { ensureTeammateConversation, type SessionDbHandle } from "../../../../../storage";
import { isConversationDeferredSync } from "../../../../../storage/sessions/sessionStopDeferral";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";

// Through the real runtime: the Session Stop summary reaches the model request of the
// next real input of a Conversation the Stop held back, before any notice. The model is faked and answers only the requests the
// runtime really sends. Clock: 2030-01-01.

const CLOCK_START = "2030-01-01T00:00:00.000Z";
const CHAT_AT = "2029-12-31T23:59:00.000Z";

type Role = "captain" | "reviewer" | "nimbling";
type Round = { text: string } | { toolCalls: ModelToolCall[] };
type Info = { role: Role; input: string; call: number; request: ModelRequest };

class RoleAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	readonly requests: Info[] = [];
	private readonly calls = new Map<string, number>();
	constructor(private readonly db: SessionDbHandle, private readonly respond: (info: Info) => Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const turnId = input.request.provenance?.turn_id ?? "";
		const call = (this.calls.get(turnId) ?? 0) + 1;
		this.calls.set(turnId, call);
		const info: Info = { role: roleOf(this.db, input.request), input: inputOf(this.db, turnId), call, request: structuredClone(input.request) };
		this.requests.push(info);
		const round = await this.respond(info);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
}

function roleOf(db: SessionDbHandle, request: ModelRequest): Role {
	const row = db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(request.provenance?.actor_id ?? "") as { actor_kind: string } | undefined;
	return row?.actor_kind === "captain" ? "captain" : row?.actor_kind === "nimbling" ? "nimbling" : "reviewer";
}

function inputOf(db: SessionDbHandle, turnId: string): string {
	const row = db.sqlite.prepare(`SELECT COALESCE(item.text_body, json_extract(item.json_body,'$.text')) AS text FROM turns turn
		JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?`).get(turnId) as { text: string | null } | undefined;
	return row?.text ?? "";
}

const text = (request: ModelRequest) => request.input.map((item) => item.text ?? "").join("\n");
const notifyNimbling = (id: string, prompt: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt, mode: "background" } });

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	return { opened, open };
}

async function until(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function appContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string) {
	const clock = createDeterministicClock({ now: CLOCK_START, step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`stop-summary-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: `stop-summary-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `stop-summary-${suffix}` },
		modelAdapters: [adapter],
		shellRuntime: "disabled",
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
	});
}
type Context = Awaited<ReturnType<typeof appContext>>;

let chatCounter = 0;
function chat(db: SessionDbHandle, context: Context, message: string): void {
	const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: CHAT_AT });
	chatCounter += 1;
	submitAgentDirectMessage({ db, conversationId, clientCommandId: `chat_${chatCounter}`, text: message, at: CHAT_AT });
	void context.agentRuntime?.drainReadyTurns();
}
const submitCaptain = (context: Context, id: string, message: string) => postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
	client_command_id: `client_${id}`,
	payload: { message_text: message, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
});
const pressStop = (context: Context, id: string, action: "stop" | "kill" = "stop") =>
	postSessionStopRoute(context, { sessionId: context.sessionId, action }, { client_command_id: id, payload: { requested_by: { actor_id: "actor_captain" } } });

const teammateConversation = (db: SessionDbHandle) => (db.sqlite.prepare(`SELECT conversation.conversation_id FROM conversations conversation
	JOIN actors actor ON actor.actor_id=conversation.owner_actor_id WHERE actor.teammate_id='reviewer'`).get() as { conversation_id: string }).conversation_id;
const teammateTurns = (db: SessionDbHandle) => db.sqlite.prepare("SELECT turn_id, status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal")
	.all(teammateConversation(db)) as Array<{ turn_id: string; status: string }>;
const captainTurns = (db: SessionDbHandle) => db.sqlite.prepare("SELECT turn_id, status FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal")
	.all() as Array<{ turn_id: string; status: string }>;

const SUMMARY_HEAD = "Session Stop requested by user";
const REMINDER_HEAD = "Reminder of an earlier Session Stop";

describe("the Session Stop summary in a real model request", () => {
	it("reaches Captain's next real input before its first request, in the text the model reads, and shows on the page as a Stop card", async () => {
		const db = await openTempSessionDb();
		const hold = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.input === "CAPTAIN-ONE") { await hold.opened; return { text: "one done" }; }
			return { text: "two done" };
		});
		const context = await appContext(db, adapter, "captain");
		try {
			const first = submitCaptain(context, "one", "CAPTAIN-ONE");
			await until(() => adapter.requests.length === 1, "Captain's first request");
			expect((await pressStop(context, "stop_captain_one")).body).toMatchObject({ status: "applied" });
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["cancelled"]);
			hold.open();
			await first;
			expect((await submitCaptain(context, "two", "CAPTAIN-TWO")).body).toMatchObject({ status: "completed" });
		} finally {
			hold.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const second = adapter.requests.find((info) => info.input === "CAPTAIN-TWO");
		expect(second).toBeDefined();
		const read = text(second!.request);
		expect(read).toContain(SUMMARY_HEAD);
		expect(read).toContain("It is a report, not a new instruction.");
		// The model reads the report's text, not the stored JSON.
		expect(read).not.toContain("session_stop_summary");
		expect(read).not.toContain("stop_action_ids");
		// The first Turn was stopped before the Stop's summary existed.
		expect(text(adapter.requests[0]!.request)).not.toContain(SUMMARY_HEAD);
		// Once reached, it is not carried again by the next real input.
		const page = JSON.stringify(await readConversationPage(context, "conversation_captain"));
		expect(page).toContain(`"kind":"session_stop_summary"`);
		expect(page).toContain("Stopped by you");
	});

	it("reaches a Teammate's next chat message first, which names the Nimbling the Stop ended; no notice Turn follows for it", async () => {
		const db = await openTempSessionDb();
		const holdChat = gate();
		const holdNimbling = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await holdNimbling.opened; return { text: "S says 5" }; }
			if (info.input === "CHAT-ONE") {
				if (info.call === 1) return { toolCalls: [notifyNimbling("spawn_s", "NIMBLING-S")] };
				await holdChat.opened;
				return { text: "one done" };
			}
			return { text: "noted" };
		});
		const context = await appContext(db, adapter, "teammate");
		try {
			chat(db, context, "CHAT-ONE");
			await until(() => adapter.requests.filter((info) => info.role === "reviewer").length === 2, "the Teammate's second request");
			expect((await pressStop(context, "stop_teammate")).body).toMatchObject({ status: "applied" });
			holdChat.open();
			holdNimbling.open();
			await until(() => teammateTurns(db)[0]?.status === "cancelled", "the stopped Turn");
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(teammateTurns(db)).toHaveLength(1);
			chat(db, context, "CHAT-TWO");
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the chat Turn");
			// The Stop stopped the Nimbling, replies included: its result is told in the summary and no Turn is started for it.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(teammateTurns(db)).toHaveLength(2);
		} finally {
			holdChat.open();
			holdNimbling.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const reviewer = adapter.requests.filter((info) => info.role === "reviewer");
		const two = reviewer.findIndex((info) => info.input === "CHAT-TWO");
		expect(two).toBeGreaterThan(0);
		expect(text(reviewer[two]!.request)).toContain(SUMMARY_HEAD);
		expect(text(reviewer[two]!.request)).toContain("Background agents you started that this ended");
		expect(text(reviewer[two]!.request)).toContain("NIMBLING-S");
		expect(reviewer.some((info) => text(info.request).includes("[Runtime notice, not a user message] Nimbling"))).toBe(false);
		const page = JSON.stringify(await readConversationPage(context, teammateConversation(db)));
		expect(page).toContain(`"kind":"session_stop_summary"`);
	});

	it("carries the summary again with the next real input when the Turn that carried it failed before the model answered", async () => {
		const db = await openTempSessionDb();
		const hold = gate();
		let failNext = false;
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.input === "CAPTAIN-ONE") { await hold.opened; return { text: "one done" }; }
			if (info.input === "CAPTAIN-FAIL" && failNext) throw new Error("provider exploded");
			return { text: "ok" };
		});
		const context = await appContext(db, adapter, "retry");
		try {
			const first = submitCaptain(context, "one", "CAPTAIN-ONE");
			await until(() => adapter.requests.length === 1, "Captain's first request");
			await pressStop(context, "stop_retry");
			hold.open();
			await first;
			failNext = true;
			await submitCaptain(context, "fail", "CAPTAIN-FAIL");
			failNext = false;
			await submitCaptain(context, "again", "CAPTAIN-AGAIN");
		} finally {
			hold.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const failed = adapter.requests.find((info) => info.input === "CAPTAIN-FAIL");
		expect(text(failed!.request)).toContain(SUMMARY_HEAD);
		const again = adapter.requests.find((info) => info.input === "CAPTAIN-AGAIN");
		expect(text(again!.request)).toContain(SUMMARY_HEAD);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_stop_summary_deliveries").get()).toEqual({ n: 2 });
	});
	// What the Stop folds away is told, not just named.
	async function foldedNimblingAnswer(answer: string): Promise<{ summary: string; db: SessionDbHandle }> {
		const db = await openTempSessionDb();
		const holdNimbling = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await holdNimbling.opened; return { text: answer }; }
			if (info.input === "CAPTAIN-ONE") return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_m", "NIMBLING-M")] } : { text: "one done" };
			return { text: "two done" };
		});
		const context = await appContext(db, adapter, `fold-${answer.length}`);
		const control = (id: string, seq: number, action: "pause" | "continue") => postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action },
			{ client_command_id: id, payload: { expected_control_sequence: seq, requested_by: { actor_id: "actor_captain" } } });
		try {
			expect((await submitCaptain(context, "one", "CAPTAIN-ONE")).body).toMatchObject({ status: "completed" });
			await control("pause_fold", 0, "pause");
			holdNimbling.open();
			// The Nimbling ends while the Session is paused: its notice waits in Captain's queue and does not start.
			await until(() => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE queue_scope='conversation:conversation_captain' AND status='queued'").get() as { n: number }).n === 1, "the queued notice");
			expect((await pressStop(context, "stop_fold")).body).toMatchObject({ status: "applied" });
			await control("continue_fold", 1, "continue");
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(captainTurns(db)).toHaveLength(1);
			expect((await submitCaptain(context, "two", "CAPTAIN-TWO")).body).toMatchObject({ status: "completed" });
		} finally {
			holdNimbling.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const second = adapter.requests.find((info) => info.input === "CAPTAIN-TWO");
		expect(second).toBeDefined();
		return { summary: text(second!.request), db };
	}

	it("puts the text of a notice the Stop folded away into the summary the next real input carries", async () => {
		const { summary } = await foldedNimblingAnswer("S says 5, and the reason is the cache key.");
		expect(summary).toContain(SUMMARY_HEAD);
		// The Nimbling's final answer, as the notice would have told it.
		expect(summary).toContain("S says 5, and the reason is the cache key.");
		expect(summary).toContain("[Runtime notice, not a user message] Nimbling");
	});

	it("keeps the head of a folded notice that is too long and says it was cut, never dropping it silently", async () => {
		const long = `HEAD-OF-ANSWER ${"x".repeat(20_000)} TAIL-OF-ANSWER`;
		const { summary } = await foldedNimblingAnswer(long);
		expect(summary).toContain("HEAD-OF-ANSWER");
		expect(summary).not.toContain("TAIL-OF-ANSWER");
		expect(summary).toMatch(/\[truncated: \d+ more characters of this notice are not shown\]/);
		expect(summary).not.toContain("x".repeat(9_000));
		expect(summary).toContain("x".repeat(7_000));
	});
	// A Conversation with a folded notice in its queue is a receiver too.
	it("holds back a Teammate that has no Turn, only a notice queued while the Session was paused, and tells it with its next message", async () => {
		const db = await openTempSessionDb();
		const holdNimbling = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await holdNimbling.opened; return { text: "S says 7 for the Teammate." }; }
			if (info.input === "CHAT-ONE") return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_q", "NIMBLING-Q")] } : { text: "one done" };
			return { text: "noted" };
		});
		const context = await appContext(db, adapter, "idle-receiver");
		const control = (id: string, seq: number, action: "pause" | "continue") => postSessionExecutionControlRoute(context, { sessionId: context.sessionId, action },
			{ client_command_id: id, payload: { expected_control_sequence: seq, requested_by: { actor_id: "actor_captain" } } });
		let stop: Awaited<ReturnType<typeof pressStop>>;
		try {
			chat(db, context, "CHAT-ONE");
			await until(() => teammateTurns(db)[0]?.status === "completed", "the Teammate's first Turn");
			await control("pause_idle", 0, "pause");
			holdNimbling.open();
			const queuedNotices = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE queue_scope=? AND status='queued'").get(`conversation:${teammateConversation(db)}`) as { n: number }).n;
			await until(() => queuedNotices() === 1, "the notice queued for the idle Teammate");
			stop = await pressStop(context, "stop_idle");
			expect(stop.body).toMatchObject({ status: "applied" });
			expect(queuedNotices()).toBe(0);
			await control("continue_idle", 1, "continue");
			await new Promise((resolve) => setTimeout(resolve, 150));
			// Continue starts no notice Turn for her: the notice was folded into the summary.
			expect(teammateTurns(db)).toHaveLength(1);
			chat(db, context, "CHAT-TWO");
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the chat Turn");
		} finally {
			holdNimbling.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_stop_action_receivers WHERE conversation_id=?").get(teammateConversation(db))).toEqual({ n: 1 });
		const two = adapter.requests.find((info) => info.input === "CHAT-TWO");
		expect(two).toBeDefined();
		expect(text(two!.request)).toContain(SUMMARY_HEAD);
		expect(text(two!.request)).toContain("S says 7 for the Teammate.");
	});
	// After a Stop the Captain's Conversation is only held back for notices whose source is older
	// than the Stop. A Flow the person starts afterwards ends with a notice Turn that may open first. That Turn carries the summary text
	// (a "Reminder:" Item, so the model reads both in its first request) but no delivery: only a real input delivers the summary.
	it("a notice Turn opened first (a Flow started after the Stop ends) carries the summary text as a Reminder, written after the notice, and no delivery", async () => {
		const db = await openTempSessionDb();
		const hold = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.input === "CAPTAIN-ONE") { await hold.opened; return { text: "one done" }; }
			return { text: "noted" };
		});
		const context = await appContext(db, adapter, "notice-turn");
		try {
			const first = submitCaptain(context, "one", "CAPTAIN-ONE");
			await until(() => adapter.requests.length === 1, "Captain's first request");
			expect((await pressStop(context, "stop_notice_turn")).body).toMatchObject({ status: "applied" });
			hold.open();
			await first;
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["cancelled"]);
			// The person starts a Flow after the Stop; its end is a notice for Captain, from a source newer than the Stop.
			const graph = createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: 'return "worked";' }).end("end")
				.edge("s_w", "start", "work").edge("w_e", "work", "end").build();
			await persistCompiledGraph(db, "gv_after_stop", graph, { teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref: ref as never }; } } });
			const started = await context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion("gv_after_stop"), graphVersionId: "gv_after_stop", clientCommandId: "user_run_after_stop", requestedBy: { actorId: "user" } });
			expect(started.status).toBe("accepted");
			await drainAppServerRuntime(context, started.flowRunId);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "Captain's notice Turn");
		} finally {
			hold.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const notice = adapter.requests[1]!;
		const read = text(notice.request);
		// The notice Turn reads a short Reminder (the action, counts, "not a new Stop"), not the formal report.
		expect(read).toContain(REMINDER_HEAD);
		expect(read).not.toContain(SUMMARY_HEAD);
		expect(read).toContain("not a new Stop");
		// The Flow's end is in the same first request (the Turn's own input), and the Turn's first request has both.
		// The notice is the Turn's own input Item (it exists before the Turn), so the summary is written right after it, still before the first request.
		expect(read).toContain("[Runtime notice, not a user message] FlowRun");
		expect(read.indexOf(REMINDER_HEAD)).toBeGreaterThan(read.indexOf("[Runtime notice, not a user message] FlowRun"));
		const summaryItems = db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE conversation_id='conversation_captain' AND item_kind='system' AND json_extract(json_body,'$.kind')='session_stop_summary'").get();
		expect(summaryItems).toEqual({ n: 1 });
		// The page titles the Reminder differently from the formal report, so one Stop does not look like two.
		const captainPage = JSON.stringify(await readConversationPage(context, "conversation_captain"));
		expect(captainPage).toContain(`"kind":"session_stop_summary"`);
		expect(captainPage).toContain("Stop reminder");
		expect(captainPage).not.toContain("Stopped by you");
		// A reminder is not a delivery: no delivery row, so the Stop still holds the Conversation back.
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_stop_summary_deliveries").get()).toEqual({ n: 0 });
		expect(isConversationDeferredSync(db, "conversation_captain")).toBe(true);
	});

	async function startUserRun(context: Context, db: SessionDbHandle, versionId: string, commandId: string, fresh: boolean): Promise<void> {
		if (fresh) {
			const graph = createGraphFixtureBuilder().start("start").typeScriptNode("work", { code: 'return "worked";' }).end("end")
				.edge("s_w", "start", "work").edge("w_e", "work", "end").build();
			await persistCompiledGraph(db, versionId, graph, { teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref: ref as never }; } } });
		}
		const started = await context.flowRunService.startGraphVersionRun({ graphId: testGraphIdForVersion(versionId), graphVersionId: versionId, clientCommandId: commandId, requestedBy: { actorId: "user" } });
		expect(started.status).toBe("accepted");
		await drainAppServerRuntime(context, started.flowRunId);
	}
	const summaryItemCount = (db: SessionDbHandle) => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE conversation_id='conversation_captain' AND item_kind='system' AND json_extract(json_body,'$.kind')='session_stop_summary'").get() as { n: number }).n;
	const deliveryCount = (db: SessionDbHandle) => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM session_stop_summary_deliveries").get() as { n: number }).n;

	it("a Flow's end notice does not lift the hold: the summary of the Nimbling the Stop ended waits for the person's next message, whose Turn delivers it and lifts the hold", async () => {
		const db = await openTempSessionDb();
		const holdCaptain = gate();
		const holdNimbling = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await holdNimbling.opened; return { text: "NIMBLING-ANSWER" }; }
			if (info.input === "CAPTAIN-ONE") {
				if (info.call === 1) return { toolCalls: [notifyNimbling("spawn_r", "NIMBLING-R")] };
				await holdCaptain.opened;
				return { text: "one done" };
			}
			return { text: "noted" };
		});
		const context = await appContext(db, adapter, "reminder-hold");
		try {
			const first = submitCaptain(context, "one", "CAPTAIN-ONE");
			await until(() => adapter.requests.filter((info) => info.role === "captain").length === 2, "Captain's second request");
			expect((await pressStop(context, "stop_reminder_hold")).body).toMatchObject({ status: "applied" });
			holdCaptain.open();
			holdNimbling.open();
			await first;
			await until(() => captainTurns(db)[0]?.status === "cancelled", "the stopped Turn");
			await startUserRun(context, db, "gv_reminder_hold", "user_run_reminder_hold", true);
			await until(() => captainTurns(db)[1]?.status === "completed", "Captain's notice Turn");
			const notice = adapter.requests.find((info) => text(info.request).includes("[Runtime notice, not a user message] FlowRun"))!;
			expect(text(notice.request)).toContain(REMINDER_HEAD);
			expect(text(notice.request).indexOf(REMINDER_HEAD)).toBeGreaterThan(text(notice.request).indexOf("[Runtime notice, not a user message] FlowRun"));
			// The reminder is no delivery: it names no Nimbling, and nothing opens a Turn for the Nimbling the Stop ended.
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(captainTurns(db)).toHaveLength(2);
			expect(deliveryCount(db)).toBe(0);
			expect(isConversationDeferredSync(db, "conversation_captain")).toBe(true);
			expect(adapter.requests.some((info) => text(info.request).includes("[Runtime notice, not a user message] Nimbling"))).toBe(false);
			// A second Flow's end opens another notice Turn; the reminder that still counts is not written again.
			await startUserRun(context, db, "gv_reminder_hold", "user_run_reminder_hold_2", false);
			await until(() => captainTurns(db)[2]?.status === "completed", "Captain's second notice Turn");
			expect(summaryItemCount(db)).toBe(1);
			expect(deliveryCount(db)).toBe(0);
			expect(isConversationDeferredSync(db, "conversation_captain")).toBe(true);
			// The person's next message: its Turn carries the summary again, as a delivery, and the hold lifts.
			expect((await submitCaptain(context, "two", "CAPTAIN-TWO")).body).toMatchObject({ status: "completed" });
			expect(deliveryCount(db)).toBe(1);
			expect(summaryItemCount(db)).toBe(2);
			expect(isConversationDeferredSync(db, "conversation_captain")).toBe(false);
			// The Nimbling was stopped with everything else: the summary names it, and no notice Turn is started for it.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(captainTurns(db)).toHaveLength(4);
		} finally {
			holdCaptain.open();
			holdNimbling.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const two = adapter.requests.find((info) => info.input === "CAPTAIN-TWO")!;
		expect(text(two.request)).toContain(SUMMARY_HEAD);
		expect(text(two.request)).toContain("NIMBLING-R");
		expect(adapter.requests.some((info) => text(info.request).includes("[Runtime notice, not a user message] Nimbling"))).toBe(false);
	});

	it("a notice Turn that is replying when the Stop comes does not come back: the summary tells the result the Turn was reading", async () => {
		const db = await openTempSessionDb();
		const holdNotice = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "NIMBLING-ANSWER" };
			if (info.input === "CAPTAIN-ONE") return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_n", "NIMBLING-N")] } : { text: "one done" };
			if (info.input.includes("[Runtime notice, not a user message] Nimbling")) { await holdNotice.opened; return { text: "noted the notice" }; }
			return { text: "two done" };
		});
		const context = await appContext(db, adapter, "notice-reply-stop");
		try {
			expect((await submitCaptain(context, "one", "CAPTAIN-ONE")).body).toMatchObject({ status: "completed" });
			await until(() => adapter.requests.some((info) => info.input.includes("[Runtime notice, not a user message] Nimbling")), "the notice Turn's request");
			expect((await pressStop(context, "stop_notice_reply")).body).toMatchObject({ status: "applied" });
			holdNotice.open();
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "cancelled", "the stopped notice Turn");
			expect((await submitCaptain(context, "two", "CAPTAIN-TWO")).body).toMatchObject({ status: "completed" });
			await new Promise((resolve) => setTimeout(resolve, 300));
			// CAPTAIN-ONE, the notice Turn the Stop ended, CAPTAIN-TWO: nothing was started again for the same result.
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["completed", "cancelled", "completed"]);
		} finally {
			holdNotice.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const two = adapter.requests.find((info) => info.input === "CAPTAIN-TWO")!;
		expect(text(two.request)).toContain(SUMMARY_HEAD);
		expect(text(two.request)).toContain("result you had not finished reading");
		expect(text(two.request)).toContain("NIMBLING-ANSWER");
		expect(adapter.requests.filter((info) => info.input.includes("[Runtime notice, not a user message] Nimbling"))).toHaveLength(1);
	});

	it("notice Turns that fail one after the other do not use up the summary's three deliveries: the hold stays until a real input", async () => {
		const db = await openTempSessionDb();
		const holdCaptain = gate();
		const holdNimbling = gate();
		let failNotices = true;
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await holdNimbling.opened; return { text: "NIMBLING-ANSWER" }; }
			if (info.input === "CAPTAIN-ONE") {
				if (info.call === 1) return { toolCalls: [notifyNimbling("spawn_f", "NIMBLING-F")] };
				await holdCaptain.opened;
				return { text: "one done" };
			}
			if (failNotices && info.input.includes("FlowRun")) throw new Error("provider unavailable");
			return { text: "noted" };
		});
		const context = await appContext(db, adapter, "reminder-fail");
		try {
			const first = submitCaptain(context, "one", "CAPTAIN-ONE");
			await until(() => adapter.requests.filter((info) => info.role === "captain").length === 2, "Captain's second request");
			await pressStop(context, "stop_reminder_fail");
			holdCaptain.open();
			holdNimbling.open();
			await first;
			await until(() => captainTurns(db)[0]?.status === "cancelled", "the stopped Turn");
			for (let run = 1; run <= 4; run += 1) {
				await startUserRun(context, db, "gv_reminder_fail", `user_run_reminder_fail_${run}`, run === 1);
				await until(() => ["failed", "completed"].includes(captainTurns(db)[run]?.status ?? ""), `notice Turn ${run}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(deliveryCount(db)).toBe(0);
			expect(isConversationDeferredSync(db, "conversation_captain")).toBe(true);
			failNotices = false;
			expect((await submitCaptain(context, "two", "CAPTAIN-TWO")).body).toMatchObject({ status: "completed" });
			expect(deliveryCount(db)).toBe(1);
			expect(isConversationDeferredSync(db, "conversation_captain")).toBe(false);
		} finally {
			holdCaptain.open();
			holdNimbling.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const two = adapter.requests.find((info) => info.input === "CAPTAIN-TWO")!;
		expect(text(two.request)).toContain(SUMMARY_HEAD);
	});
});
