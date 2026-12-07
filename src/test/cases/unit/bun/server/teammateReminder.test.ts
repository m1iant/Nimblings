import { describe, expect, it } from "vitest";

import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts } from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { ensureTeammateConversation, type SessionDbHandle } from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../../support/common/testTime";

// Through the real runtime: a Teammate outside any graph sets a reminder and wakes up in its own
// conversation when it is due, and receives notices in its own Turn. The model is faked. Clock: 2030-01-01 (moved by hand).

type Round = { text: string } | { toolCalls: ModelToolCall[] };

class Adapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly delegate = new FakeProviderAdapter();
	readonly requests: Array<{ actor: string; input: string; call: number; request: AdapterStreamInput["request"] }> = [];
	private readonly calls = new Map<string, number>();
	constructor(private readonly db: SessionDbHandle, private readonly respond: (call: number, input: string, request: AdapterStreamInput["request"]) => Round | Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities { return this.delegate.capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const turnId = input.request.provenance?.turn_id ?? "";
		const call = (this.calls.get(turnId) ?? 0) + 1;
		this.calls.set(turnId, call);
		const actor = (this.db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(input.request.provenance?.actor_id ?? "") as { actor_kind: string } | undefined)?.actor_kind ?? "";
		const turnInput = (this.db.sqlite.prepare("SELECT COALESCE(item.text_body, json_extract(item.json_body,'$.text')) AS text FROM turns turn JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?").get(turnId) as { text: string | null } | undefined)?.text ?? "";
		this.requests.push({ actor, input: turnInput, call, request: structuredClone(input.request) });
		const round = actor === "captain" ? { text: "Captain is idle." } : await this.respond(call, turnInput, input.request);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
}

const call = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const isNotice = (input: string) => input.startsWith("[Runtime notice, not a user message]");

function movableClock(startIso = "2030-01-01T00:00:00.000Z") {
	let offset = 0;
	let ticks = 0;
	return { now: () => new Date(Date.parse(startIso) + offset + ++ticks).toISOString(), advance: (ms: number) => { offset += ms; } };
}

async function until(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + testTime(timeoutMs);
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function open(respond: (call: number, input: string, request: AdapterStreamInput["request"]) => Round | Promise<Round>) {
	const db = await openTempSessionDb();
	const adapter = new Adapter(db, respond);
	const clock = movableClock();
	await ensureCaptainSessionFacts(db, undefined, () => clock.now());
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
		ids: createDeterministicIdSource(`char-reminder-${db.session.db_path}`), now: () => clock.now(),
		model: { provider_id: "fake", model_id: "char-reminder" }, graphGeneratorModel: { provider_id: "fake", model_id: "char-reminder" },
		modelAdapters: [adapter],
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
	});
	const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: "2029-12-31T23:59:00.000Z" });
	let chats = 0;
	const chat = (text: string) => {
		chats += 1;
		submitAgentDirectMessage({ db, conversationId, clientCommandId: `chat_${chats}`, text, at: "2029-12-31T23:59:00.000Z" });
		void context.agentRuntime?.drainReadyTurns();
	};
	return { db, adapter, clock, context, conversationId, chat };
}
type Env = Awaited<ReturnType<typeof open>>;
const stop = (env: Env) => env.context.agentRuntime?.stop({ timeoutMs: 5_000 });
const turns = (env: Env) => env.db.sqlite.prepare("SELECT turn_id, status, input_item_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal").all(env.conversationId) as Array<{ turn_id: string; status: string; input_item_id: string }>;
const resultOf = (db: SessionDbHandle, toolId: string) => JSON.parse((db.sqlite.prepare("SELECT result.json_body AS body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id WHERE tool.tool_id=? ORDER BY tool.rowid DESC LIMIT 1").get(toolId) as { body: string }).body) as
	{ ok?: boolean; is_error?: boolean; payload: { structured?: Record<string, unknown>; model_text?: string } };

describe("a Teammate's reminder", () => {
	it("is set by the Teammate, comes due later, and starts a notice Turn in that Teammate's own conversation, not Captain's", async () => {
		const env = await open((callNo, input) => {
			if (isNotice(input)) return { text: "Looked again." };
			return callNo === 1 ? { toolCalls: [call("set", "tool:captain.reminder_set", { delay_seconds: 120, note: "look at the build output" })] } : { text: "I will look again in two minutes." };
		});
		try {
			env.chat("CHAT-REMINDER");
			await until(() => turns(env).length === 1 && turns(env)[0]!.status === "completed", "the chat Turn");
			expect(resultOf(env.db, "tool:captain.reminder_set").payload.structured).toMatchObject({ delay_seconds: 120, pending_count: 1, chain_count: 1 });
			expect(env.db.sqlite.prepare("SELECT conversation_id FROM reminders").all()).toEqual([{ conversation_id: env.conversationId }]);
			// Not due: nothing starts.
			expect(checkCaptainReminders(env.context)).toEqual([]);
			expect(turns(env)).toHaveLength(1);
			env.clock.advance(121_000);
			expect(checkCaptainReminders(env.context)).toHaveLength(1);
			await until(() => turns(env).length === 2 && turns(env)[1]!.status === "completed", "the notice Turn");
			const delivered = env.db.sqlite.prepare("SELECT delivery.item_id, item.text_body AS text, item.conversation_id FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id").all() as Array<{ item_id: string; text: string; conversation_id: string }>;
			expect(delivered).toEqual([{ item_id: turns(env)[1]!.input_item_id, text: expect.stringContaining("look at the build output"), conversation_id: env.conversationId }]);
			expect(delivered[0]!.text).toContain("[Runtime notice, not a user message] Reminder");
			// Captain heard nothing of it.
			expect(env.adapter.requests.some((request) => request.actor === "captain")).toBe(false);
			expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id='conversation_captain'").get()).toEqual({ n: 0 });
		} finally {
			await stop(env);
		}
	}, testTime(60_000));
});

describe("cancelling a Teammate's reminder", () => {
	it("is done by the Teammate with tool:captain.reminder_cancel: the reminder never comes due, no notice Turn starts, and the call says what happened", async () => {
		let envRef: Env | undefined;
		const env = await open((callNo, input) => {
			if (isNotice(input)) return { text: "Unexpected notice." };
			if (callNo === 1) return { toolCalls: [call("set", "tool:captain.reminder_set", { delay_seconds: 120, note: "look at the build output" })] };
			if (callNo === 2) {
				const row = envRef!.db.sqlite.prepare("SELECT reminder_id FROM reminders").get() as { reminder_id: string };
				return { toolCalls: [call("cancel", "tool:captain.reminder_cancel", { reminder_id: row.reminder_id })] };
			}
			return { text: "Set it and took it back." };
		});
		envRef = env;
		try {
			env.chat("CHAT-CANCEL-REMINDER");
			await until(() => turns(env).length === 1 && turns(env)[0]!.status === "completed", "the chat Turn");
			expect(resultOf(env.db, "tool:captain.reminder_cancel").payload.structured).toMatchObject({ status: "cancelled", pending_count: 0 });
			expect(env.db.sqlite.prepare("SELECT outcome, cancelled_by_turn_id FROM reminders WHERE outcome IS NOT NULL").all()).toEqual([{ outcome: "cancelled", cancelled_by_turn_id: turns(env)[0]!.turn_id }]);
			env.clock.advance(121_000);
			expect(checkCaptainReminders(env.context)).toEqual([]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(turns(env)).toHaveLength(1);
			expect(env.db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get()).toEqual({ n: 0 });
		} finally {
			await stop(env);
		}
	}, testTime(60_000));
});

describe("a Teammate's sleep", () => {
	it("has no sleep handler and refuses an old model call", async () => {
		const env = await open((round) => round === 1 ? { toolCalls: [call("old_sleep", "tool:sleep", { duration_ms: 1000 })] } : { text: "I will wait for a notice." });
		try {
			expect(env.context.toolInvocationService?.getSpec("tool:sleep")).toBeUndefined();
			env.chat("CHAT-OLD-SLEEP");
			await until(() => turns(env)[0]?.status === "completed", "the refused call's Turn");
			expect(env.adapter.requests[0]?.request.tools?.map((tool) => tool.id)).not.toContain("tool:sleep");
			expect(JSON.stringify(resultOf(env.db, "tool:sleep"))).toContain("tool_not_visible");
			expect(env.db.sqlite.prepare("SELECT outcome FROM operations WHERE operation_id IN (SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:sleep')").all()).toEqual([{ outcome: "denied" }]);
		} finally {
			await stop(env);
		}
	}, testTime(30_000));

});
