import { createModelRequestGate, requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readConversationPage,
} from "../../../../../server";
import { interruptConversationCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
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
import { readReminderChainCountSync, readCaptainRemindersForPageSync, recordDueRemindersFiredSync, type SessionDbHandle } from "../../../../../storage";
import { createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";
import { testTime } from "../../../../support/common/testTime";

// Captain schedules a reminder for itself. These tests run a real Captain, the real tool, a real database
// and a fake model; the clock is moved by the test (the tool's own minimum is 60 seconds).

type Round = { text: string } | { toolCalls: ModelToolCall[] };

class CaptainAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	readonly captainRequests: ModelRequest[] = [];
	constructor(private readonly respond: (request: ModelRequest, captainCall: number) => Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.captainRequests.push(structuredClone(input.request));
		const round = await this.respond(input.request, this.captainRequests.length);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
}

const text = (request: ModelRequest) => request.input.map((item) => item.text ?? "").join("\n");
const schedule = (id: string, delaySeconds: number, note: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: delaySeconds, note } });

async function until(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + testTime(timeoutMs);
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** A clock the test moves: every reading is one millisecond later than the last, and advance() jumps ahead. */
function movableClock(startIso = "2026-11-07T00:00:00.000Z") {
	let offset = 0;
	let ticks = 0;
	return {
		now: () => new Date(Date.parse(startIso) + offset + ++ticks).toISOString(),
		advance: (ms: number) => { offset += ms; },
	};
}
type Clock = ReturnType<typeof movableClock>;

async function captainContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string, clock: Clock) {
	await ensureCaptainSessionFacts(db, undefined, () => clock.now());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-reminder-${suffix}`),
		now: () => clock.now(),
		model: { provider_id: "fake", model_id: `captain-reminder-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `captain-reminder-${suffix}` },
		modelAdapters: [adapter],
	});
}
type Context = Awaited<ReturnType<typeof captainContext>>;

function submit(context: Context, id: string, message: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: `client_${id}`,
		payload: {
			message_text: message,
			conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
		},
	});
}

function stopTurn(context: Context, turnId: string, id: string) {
	return interruptConversationCommand(context, { conversationId: "conversation_captain", expectedTurnId: turnId,
		clientCommandId: `interrupt_${id}`, requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" } }).then(result => {
		expect(result).toMatchObject({ status: "completed" });
		return result;
	});
}

const captainTurns = (db: SessionDbHandle) => db.sqlite.prepare("SELECT turn_id, status, input_item_id FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal")
	.all() as Array<{ turn_id: string; status: string; input_item_id: string }>;
const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const reminders = (db: SessionDbHandle) => db.sqlite.prepare("SELECT reminder_id, note, created_at, due_at, created_turn_id FROM reminders ORDER BY created_at, reminder_id")
	.all() as Array<{ reminder_id: string; note: string; created_at: string; due_at: string; created_turn_id: string }>;
const outcomes = (db: SessionDbHandle) => db.sqlite.prepare("SELECT reminder_id, outcome, cancelled_by_turn_id FROM reminders WHERE outcome IS NOT NULL ORDER BY reminder_id")
	.all() as Array<{ reminder_id: string; outcome: string; cancelled_by_turn_id: string | null }>;

/** What a finished reminder_set call returned: error code or structured result of its recorded result. */
function scheduleResults(db: SessionDbHandle): Array<{ ok: boolean; code?: string; structured?: Record<string, unknown> }> {
	const rows = db.sqlite.prepare(`SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id
		WHERE tool.tool_id='tool:captain.reminder_set' ORDER BY item.item_ordinal`).all() as Array<{ json_body: string }>;
	return rows.map((row) => {
		const body = JSON.parse(row.json_body) as { ok?: boolean; error?: { code?: string }; payload?: { structured?: Record<string, unknown> } };
		return { ok: body.ok === true, ...(body.error?.code ? { code: body.error.code } : {}), ...(body.payload?.structured ? { structured: body.payload.structured } : {}) };
	});
}

/** The reminder state the page reports on the schedule call's own row. */
async function toolRowStates(context: Context): Promise<Array<{ state: string; delivered_item_id?: string }>> {
	const page = await readConversationPage(context, "conversation_captain") as unknown as { recent_turns?: unknown; items?: unknown };
	const found: Array<{ state: string; delivered_item_id?: string }> = [];
	const walk = (value: unknown) => {
		if (Array.isArray(value)) { value.forEach(walk); return; }
		if (!value || typeof value !== "object") return;
		const record = value as Record<string, unknown>;
		const tool = record.tool as { tool_id?: string; reminder?: { state: string; delivered_item_id?: string } } | undefined;
		if (tool?.tool_id === "tool:captain.reminder_set" && tool.reminder && !found.some((entry) => JSON.stringify(entry) === JSON.stringify(tool.reminder && { state: tool.reminder.state, ...(tool.reminder.delivered_item_id ? { delivered_item_id: tool.reminder.delivered_item_id } : {}) })))
			found.push({ state: tool.reminder.state, ...(tool.reminder.delivered_item_id ? { delivered_item_id: tool.reminder.delivered_item_id } : {}) });
		Object.values(record).forEach(walk);
	};
	walk(page);
	return found;
}



describe("tool:captain.reminder_set from Captain", () => {
	it("records the reminder with its due time, fires it when the time comes, and tells Captain once through a notice Turn", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: [schedule("set_reminder", 120, "check the build output")] };
			if (captainCall === 2) return { text: "I will look again in two minutes." };
			return { text: "Looked again." };
		});
		const context = await captainContext(db, adapter, "after-turn", clock);
		try {
			expect((await submit(context, "after_turn", "CAPTAIN-REMINDER-1")).body).toMatchObject({ status: "completed" });
			const [reminder] = reminders(db);
			expect(reminders(db)).toHaveLength(1);
			expect(reminder!.note).toBe("check the build output");
			expect(Date.parse(reminder!.due_at) - Date.parse(reminder!.created_at)).toBe(120_000);
			// The call's own result names it, from the stored facts; a notice source exists, nothing has fired yet.
			expect(scheduleResults(db)).toEqual([expect.objectContaining({ ok: true, structured: expect.objectContaining({
				reminder_id: reminder!.reminder_id, notice_id: `reminder_${reminder!.reminder_id}`, due_at: reminder!.due_at, delay_seconds: 120, pending_count: 1, chain_count: 1 }) })]);
			expect(countNoticeSources(db)).toBe(1);
			expect(outcomes(db)).toEqual([]);
			expect(await toolRowStates(context)).toEqual([{ state: "pending" }]);
			// Not due yet: nothing fires and no Turn starts.
			expect(checkCaptainReminders(context)).toEqual([]);
			expect(captainTurns(db)).toHaveLength(1);
			clock.advance(121_000);
			expect(checkCaptainReminders(context)).toEqual([reminder!.reminder_id]);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn");
			// It fired exactly once and was delivered exactly once, as the input of the notice Turn.
			expect(outcomes(db)).toEqual([{ reminder_id: reminder!.reminder_id, outcome: "fired", cancelled_by_turn_id: null }]);
			const deliveries = db.sqlite.prepare("SELECT notice_id, item_id FROM captain_runtime_notice_deliveries").all() as Array<{ notice_id: string; item_id: string }>;
			expect(deliveries).toEqual([{ notice_id: `reminder_${reminder!.reminder_id}`, item_id: captainTurns(db)[1]!.input_item_id }]);
			expect(db.sqlite.prepare("SELECT client_command_id, status FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_%'").all())
				.toEqual([{ client_command_id: `captain_runtime_notice_reminder_${reminder!.reminder_id}`, status: "applied" }]);
			// Another check, and a later one, change nothing.
			expect(checkCaptainReminders(context)).toEqual([]);
			clock.advance(3_600_000);
			expect(checkCaptainReminders(context)).toEqual([]);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(captainTurns(db)).toHaveLength(2);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
			// Captain read the notice, worded as a runtime notice with its own note, not a user message.
			const noticeRequest = adapter.captainRequests.find((request) => text(request).includes("check the build output") && text(request).includes("[Runtime notice, not a user message] Reminder"));
			expect(noticeRequest).toBeDefined();
			expect(text(noticeRequest!)).toContain(`[Runtime notice, not a user message] Reminder ${reminder!.reminder_id} (set at ${reminder!.created_at} for 120 s): check the build output`);
			expect(text(noticeRequest!)).not.toContain("delivered late");
			// The page shows it as one runtime notice with its reminder, not as the user's message.
			const page = JSON.stringify(await readConversationPage(context, "conversation_captain"));
			expect(page).toContain('"kind":"runtime_notice","commands":[],"reminders":[{"notice_id":"reminder_');
			expect(page).toContain(`"reminder_id":"${reminder!.reminder_id}","note":"check the build output"`);
			expect(await toolRowStates(context)).toEqual([{ state: "delivered", delivered_item_id: deliveries[0]!.item_id }]);
			// Notices (this one included) are not user input: the limit counter is not reset by them.
			expect(readReminderChainCountSync(db, "conversation_captain")).toBe(1);
			// And the page's list of reminders says delivered.
			expect(readCaptainRemindersForPageSync(db, "conversation_captain")).toEqual([expect.objectContaining({ reminder_id: reminder!.reminder_id, state: "delivered", delivered_item_id: deliveries[0]!.item_id })]);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("reaches a Captain with a held model request and reaches the same Turn before its next request, without a new Turn", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const held = createModelRequestGate();
		const adapter = new CaptainAdapter(async (request, captainCall) => {
			if (captainCall === 1) return { toolCalls: [schedule("set_reminder", 60, "is the server up?")] };
			if (captainCall === 2) { await held.wait(request); return { toolCalls: [requestCheckpoint()] }; }
			return { text: "Checked." };
		});
		const context = await captainContext(db, adapter, "inline", clock);
		try {
			const first = submit(context, "inline", "CAPTAIN-INLINE");
			await held.entered;
			clock.advance(61_000);
			checkCaptainReminders(context);
			held.release();
			expect((await first).body).toMatchObject({ status: "completed" });
		} finally {
			held.release();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(captainTurns(db)).toHaveLength(1);
		const [reminder] = reminders(db);
		// The notice is a system Item of the very Turn that scheduled it, read in its next request.
		const delivery = db.sqlite.prepare(`SELECT item.item_kind, item.producer_turn_id FROM captain_runtime_notice_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id`).get() as { item_kind: string; producer_turn_id: string };
		expect(delivery).toEqual({ item_kind: "system", producer_turn_id: reminder!.created_turn_id });
		expect(text(adapter.captainRequests.at(-1)!)).toContain("is the server up?");
		expect(outcomes(db).map((row) => row.outcome)).toEqual(["fired"]);
	});

	it("allows three reminders without an outcome, refuses a fourth with the list, and allows another once one has fired", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: [schedule("w1", 60, "first"), schedule("w2", 120, "second"), schedule("w3", 180, "third"), schedule("w4", 240, "fourth")] };
			if (captainCall === 2) return { text: "Three are waiting." };
			if (captainCall === 3) return { toolCalls: [schedule("w5", 60, "fifth")] };
			return { text: "Done." };
		});
		const context = await captainContext(db, adapter, "pending", clock);
		try {
			expect((await submit(context, "pending_a", "CAPTAIN-PENDING")).body).toMatchObject({ status: "completed" });
			expect(scheduleResults(db).map((result) => result.code ?? "ok")).toEqual(["ok", "ok", "ok", "reminder_limit_reached"]);
			expect(reminders(db).map((row) => row.note)).toEqual(["first", "second", "third"]);
			expect(text(adapter.captainRequests[1]!)).toContain("You already have 3 reminders waiting");
			expect(text(adapter.captainRequests[1]!)).toContain("second");
			// One of them comes due; then there is room again.
			clock.advance(65_000);
			expect(checkCaptainReminders(context)).toHaveLength(1);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn");
			expect((await submit(context, "pending_b", "CAPTAIN-PENDING-AGAIN")).body).toMatchObject({ status: "completed" });
			expect(scheduleResults(db).map((result) => result.code ?? "ok")).toEqual(["ok", "ok", "ok", "reminder_limit_reached", "ok"]);
			expect(reminders(db)).toHaveLength(4);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("accepts 24 reminders between two user messages, refuses the 25th, and counts again after the user writes", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		let reachedLimit = false;
		const adapter = new CaptainAdapter(async (request, captainCall) => {
			if (text(request).includes("CAPTAIN-AFTER-USER")) return text(request).includes("after the user wrote") ? { text: "Scheduled again." } : { toolCalls: [schedule(`again_${captainCall}`, 60, "after the user wrote")] };
			if (text(request).includes("reminder_chain_limit") || text(request).includes("most allowed")) reachedLimit = true;
			if (captainCall > 60) return { text: "Too many rounds." };
			if (reachedLimit) return { text: "I have waited long enough; shall I keep waiting?" };
			// Hold the next model reply until the previous reminder really fired; never fill the pending quota accidentally.
			if (captainCall > 1) await until(() => outcomes(db).length >= captainCall - 1, "previous reminder fired");
			return { toolCalls: [schedule(`chain_${captainCall}`, 60, `round ${captainCall}`)] };
		});
		const context = await captainContext(db, adapter, "chain", clock);
		// Controlled clock drives real reminder notifications while the next model reply is gated.
		const driver = setInterval(() => { clock.advance(61_000); try { checkCaptainReminders(context); } catch { /* the Session is closing */ } }, 20);
		try {
			expect((await submit(context, "chain_a", "CAPTAIN-CHAIN")).body).toMatchObject({ status: "completed" });
		} finally {
			clearInterval(driver);
		}
		try {
			// 24 accepted, and the 25th was refused with the corrective error; none of them were cancelled.
			expect(reminders(db)).toHaveLength(24);
			const results = scheduleResults(db);
			expect(results.map((result) => result.code ?? "ok").filter((code) => code === "ok")).toHaveLength(24);
			expect(results.at(-1)).toMatchObject({ ok: false, code: "reminder_chain_limit" });
			expect(readReminderChainCountSync(db, "conversation_captain")).toBe(24);
			// The count is computed from the database every time, so a restart cannot reset it.
			expect(readReminderChainCountSync(db, "conversation_captain")).toBe(24);
			// Notices (the 24 deliveries) did not reset it. A real user message does.
			expect((await submit(context, "chain_b", "CAPTAIN-AFTER-USER")).body).toMatchObject({ status: "completed" });
			expect(reminders(db)).toHaveLength(25);
			expect(readReminderChainCountSync(db, "conversation_captain")).toBe(1);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	}, testTime(60_000));

	it("Interrupt preserves a Captain reminder, holding it until the user next opens the conversation", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const held = createModelRequestGate();
		const adapter = new CaptainAdapter(async (request, captainCall) => {
			if (captainCall === 1) return { toolCalls: [schedule("set_reminder", 600, "never delivered")] };
			if (captainCall === 2) await held.wait(request);
			return { text: "Stopped." };
		});
		const context = await captainContext(db, adapter, "stop", clock);
		try {
			const first = submit(context, "stop", "CAPTAIN-STOP");
			await held.entered;
			const [turn] = captainTurns(db);
			const stopping = stopTurn(context, turn!.turn_id, "a");
			held.release();
			await stopping;
			await first.catch(() => undefined);
			await until(() => captainTurns(db)[0]!.status === "interrupted", "the Turn to be interrupted");
			const [reminder] = reminders(db);
			// The local Stop ends the Turn and its in-flight model request; the reminder stays pending.
			expect(outcomes(db)).toEqual([]);
			expect(readCaptainRemindersForPageSync(db, "conversation_captain")).toEqual([expect.objectContaining({ state: "pending" })]);
			expect(readReminderChainCountSync(db, "conversation_captain")).toBe(1);
			expect(await toolRowStates(context)).toEqual([{ state: "pending" }]);
			// Later the time passes: it fires and reaches Captain in a notice Turn.
			clock.advance(700_000);
			expect(checkCaptainReminders(context)).toEqual([reminder!.reminder_id]);
			expect(outcomes(db)).toEqual([expect.objectContaining({ reminder_id: reminder!.reminder_id, outcome: "fired" })]);
			expect(captainTurns(db).map(turn => turn.status)).toEqual(["interrupted"]);
			expect(db.sqlite.prepare("SELECT notice_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").all(`reminder_${reminder!.reminder_id}`)).toEqual([{ notice_id: `reminder_${reminder!.reminder_id}` }]);
			expect((await submit(context, "open_after_interrupt", "Read the reminder.")).body).toMatchObject({ status: "completed" });
			await until(() => captainTurns(db).length === 3 && captainTurns(db)[2]!.status === "completed", "the notice Turn");
		} finally {
			held.release();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("Stopping another Captain Turn cancels no reminder an earlier Turn scheduled, fired or not", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const hold = (() => { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { opened, open }; })();
		const adapter = new CaptainAdapter(async (request, captainCall) => {
			if (captainCall === 1) return { toolCalls: [schedule("early", 60, "will fire"), schedule("late", 3000, "will be cancelled")] };
			if (captainCall === 2) return { text: "Two scheduled." };
			if (text(request).includes("CAPTAIN-SECOND-TURN")) { await hold.opened; return { text: "Second turn over." }; }
			return { text: "Notice read." };
		});
		const context = await captainContext(db, adapter, "other-turn", clock);
		try {
			expect((await submit(context, "other_a", "CAPTAIN-FIRST-TURN")).body).toMatchObject({ status: "completed" });
			const second = submit(context, "other_b", "CAPTAIN-SECOND-TURN");
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "running", "the second Turn to run");
			// The early reminder fires while the second Turn is running: its Turn ended, so it is queued behind the second.
			clock.advance(61_000);
			const [early, late] = reminders(db);
			expect(checkCaptainReminders(context)).toEqual([early!.reminder_id]);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
			// The user stops the second Turn: neither the fired reminder nor the one not yet due is cancelled.
			await stopTurn(context, captainTurns(db)[1]!.turn_id, "b");
			hold.open();
			await second.catch(() => undefined);
			expect(outcomes(db).map((row) => [row.reminder_id, row.outcome])).toEqual([[early!.reminder_id, "fired"]]);
			expect(readCaptainRemindersForPageSync(db, "conversation_captain").map((row) => [row.reminder_id, row.state]).sort()).toContainEqual([late!.reminder_id, "pending"]);
			// Interrupt holds pre-existing notice inputs; a new user message is the opening (behavior-8).
			expect(captainTurns(db).map(turn => turn.status)).toEqual(["completed", "interrupted"]);
			expect((await submit(context, "open_after_other_interrupt", "Read queued notices.")).body).toMatchObject({ status: "completed" });
			// The fired reminder is read after that opening, never due to Interrupt itself.
			await until(() => captainTurns(db).length === 4 && captainTurns(db)[3]!.status === "completed", "the notice Turn");
			expect(adapter.captainRequests.some((request) => text(request).includes(`Reminder ${early!.reminder_id} `))).toBe(true);
			expect(adapter.captainRequests.some((request) => text(request).includes(`Reminder ${late!.reminder_id} `))).toBe(false); // not due yet
		} finally {
			hold.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("decides a Stop racing the timer by which commits first: a fired reminder is not cancelled, a cancelled one never fires", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => (captainCall === 1
			? { toolCalls: [schedule("a", 60, "first"), schedule("b", 60, "second")] }
			: { text: "Scheduled." }));
		const context = await captainContext(db, adapter, "race", clock);
		try {
			expect((await submit(context, "race", "CAPTAIN-RACE")).body).toMatchObject({ status: "completed" });
			const [first, second] = reminders(db);
			const turnId = captainTurns(db)[0]!.turn_id;
			const later = new Date(Date.parse(first!.due_at) + 1000).toISOString();
			// Both reminders fire first; a later cancel finds an outcome already there.
			expect([...recordDueRemindersFiredSync(db, later)].sort()).toEqual([first!.reminder_id, second!.reminder_id].sort());
			expect(outcomes(db).map((row) => row.outcome)).toEqual(["fired", "fired"]);
			// A direct second write for the same reminder cannot be made: the outcome is written once.
			expect(() => db.sqlite.prepare("UPDATE reminders SET outcome='cancelled', outcome_at=?, cancelled_by_turn_id=? WHERE reminder_id=?")
				.run(later, turnId, first!.reminder_id)).toThrow(/immutable/u);
			expect(() => db.sqlite.prepare("UPDATE reminders SET outcome='cancelled'").run()).toThrow(/immutable/u);
			expect(() => db.sqlite.prepare("DELETE FROM reminders").run()).toThrow(/cannot be deleted/u);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("after a host restart fires what came due while it was down, delivers it once with the lateness named, and never twice", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => (captainCall === 1 ? { toolCalls: [schedule("set_reminder", 60, "after the restart")] } : { text: `Reply ${captainCall}.` }));
		const context = await captainContext(db, adapter, "restart-a", clock);
		try {
			expect((await submit(context, "restart", "CAPTAIN-RESTART")).body).toMatchObject({ status: "completed" });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const [reminder] = reminders(db);
		expect(outcomes(db)).toEqual([]);
		// The host was down for two hours; the next one starts from the database.
		clock.advance(7_200_000);
		const adapterAfter = new CaptainAdapter(async () => ({ text: "Back again." }));
		const restarted = await captainContext(db, adapterAfter, "restart-b", clock);
		try {
			expect(checkCaptainReminders(restarted)).toEqual([reminder!.reminder_id]);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn");
			expect(checkCaptainReminders(restarted)).toEqual([]);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(captainTurns(db)).toHaveLength(2);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
			const body = text(adapterAfter.captainRequests[0]!);
			expect(body).toContain("after the restart");
			expect(body).toContain(`It was due at ${reminder!.due_at} and is delivered late (the runtime was not watching this session at that time (for example the host was stopped)).`);
		} finally {
			await restarted.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("with 23 already accepted, three schedule calls in one reply accept only one", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall > 1 && captainCall <= 24) await until(() => outcomes(db).length >= captainCall - 1, "previous reminder fired");
			if (captainCall <= 23) return { toolCalls: [schedule(`chain_${captainCall}`, 60, `round ${captainCall}`)] };
			if (captainCall === 24) return { toolCalls: [schedule("last_a", 60, "a"), schedule("last_b", 60, "b"), schedule("last_c", 60, "c")] };
			return { text: "Stopped asking." };
		});
		const context = await captainContext(db, adapter, "twenty-three", clock);
		const driver = setInterval(() => { clock.advance(61_000); try { checkCaptainReminders(context); } catch { /* closing */ } }, 20);
		try {
			expect((await submit(context, "twenty_three", "CAPTAIN-23")).body).toMatchObject({ status: "completed" });
		} finally {
			clearInterval(driver);
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		// The counts are read inside the accepting transaction: the 24th is accepted, the two after it are refused.
		expect(scheduleResults(db).slice(-3).map((result) => result.code ?? "ok")).toEqual(["ok", "reminder_chain_limit", "reminder_chain_limit"]);
		expect(reminders(db)).toHaveLength(24);
		expect(readReminderChainCountSync(db, "conversation_captain")).toBe(24);
	}, testTime(60_000));
});
