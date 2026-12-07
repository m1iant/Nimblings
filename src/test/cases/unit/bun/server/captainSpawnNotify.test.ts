import { describe, expect, it } from "vitest";

import {
	createInMemoryServerPushBus,
	type ServerPushBus,
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readConversationPage,
} from "../../../../../server";
import { deliverCaptainSpawnNotices } from "../../../../../execution";
import { agentTurnLeftQueue } from "../../../../../execution/agents/agentRuntime";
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
import { cancelAgentSpawnNotifyChild, ensureTeammateConversation, recoverSessionStartup, type SessionDbHandle } from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { AGENT_SPAWN_TOOL_SPEC, createFileSystemToolHandlers } from "../../../../../tools";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

/** Before the deterministic clock of the run: the chat that keeps the Teammate busy. */
const CHAT_AT = "2026-10-28T23:59:00.000Z";

type Round = { text: string } | { toolCalls: ModelToolCall[] };

/** Answers Captain and its child Agents separately, so their requests can interleave. */
class RoutingAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	readonly captainRequests: ModelRequest[] = [];
	constructor(private readonly respond: (request: ModelRequest, captainCall: number) => Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const isCaptain = input.request.provenance?.actor_id === "actor_captain";
		if (isCaptain) this.captainRequests.push(structuredClone(input.request));
		const round = await this.respond(input.request, isCaptain ? this.captainRequests.length : 0);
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
const spawn = (id: string, prompt: string, mode?: "foreground" | "background"): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:agent.spawn",
	arguments_json: { prompt, ...(mode ? { mode } : {}) },
});

/** The same call, with the mode given as foreground/background directly. */
const spawnShown = (id: string, prompt: string, mode?: "foreground" | "background"): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:agent.spawn",
	arguments_json: { prompt, ...(mode ? { mode } : {}) },
});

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

async function captainContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string, withTeammate = false, clockStart = "2026-10-29T00:00:00.000Z", extra: { serverPushBus?: ServerPushBus } = {}) {
	const clock = createDeterministicClock({ now: clockStart, step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-notify-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: `captain-notify-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `captain-notify-${suffix}` },
		modelAdapters: [adapter],
		shellRuntime: "disabled",
		extraHandlers: [...createFileSystemToolHandlers({ defaultCwd: db.session.project_root })],
		...(withTeammate ? { teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")) } : {}),
		...extra,
	});
}

function submit(context: Awaited<ReturnType<typeof captainContext>>, id: string, message: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: `client_${id}`,
		payload: {
			message_text: message,
			conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
		},
	});
}

function childStatus(db: SessionDbHandle, prompt: string): string | undefined {
	return (db.sqlite.prepare(`SELECT child.status FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN conversation_items input ON input.item_id=child.input_item_id
		WHERE json_extract(input.json_body,'$.text')=?`).get(prompt) as { status: string } | undefined)?.status;
}

function captainTurns(db: SessionDbHandle): Array<{ turn_id: string; status: string; input_item_id: string }> {
	return db.sqlite.prepare("SELECT turn_id, status, input_item_id FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal")
		.all() as Array<{ turn_id: string; status: string; input_item_id: string }>;
}

describe("agent.spawn mode background from Captain", () => {
	it("returns at once, waits only for wait spawns, and hands the notify result to the same Turn before its next request", async () => {
		const db = await openTempSessionDb();
		const childA = gate();
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			const body = text(request);
			if (captainCall === 0) {
				if (body.includes("CHILD-A-TASK")) { await childA.opened; return { text: "A says 1" }; }
				return { text: "B says 2" };
			}
			if (captainCall === 1) return { toolCalls: [spawnShown("spawn_a", "CHILD-A-TASK", "background"), spawnShown("spawn_b", "CHILD-B-TASK", "foreground")] };
			if (captainCall === 2) {
				childA.open();
				await until(() => childStatus(db, "CHILD-A-TASK") === "completed", "child A to finish");
				return { toolCalls: [{ tool_call_id: "write", tool_id: "tool:file.write", arguments_json: { path: "between.txt", content: "x" } }] };
			}
			return { text: "All done." };
		});
		const context = await captainContext(db, adapter, "same-turn");
		try {
			expect((await submit(context, "same_turn", "CAPTAIN-SAME-TURN")).body).toMatchObject({ status: "completed" });
		} finally {
			childA.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(db.sqlite.prepare("SELECT mode FROM agent_spawns ORDER BY mode").all())
			.toEqual([{ mode: "background" }, { mode: "foreground" }]);
		expect(adapter.captainRequests).toHaveLength(3);
		for (const request of adapter.captainRequests) {
			const spawns = request.tools?.filter(tool => tool.id === AGENT_SPAWN_TOOL_SPEC.tool_id) ?? [];
			expect(spawns).toHaveLength(1);
			expect(spawns[0]!.description).toBe(AGENT_SPAWN_TOOL_SPEC.description);
			expect(spawns[0]!.input_schema).toEqual(AGENT_SPAWN_TOOL_SPEC.input_schema);
		}
		const second = text(adapter.captainRequests[1]!);
		// The wait spawn's result is there; the background spawn's call already ended without it.
		expect(second).toContain("B says 2");
		expect(second).toContain("works on its own");
		expect(second).not.toContain("A says 1");
		const third = text(adapter.captainRequests[2]!);
		expect(third).toContain("[Runtime notice, not a user message] Nimbling");
		expect(third).toContain("A says 1");
		// One Captain Turn: the notice joined it as a system Item it produced.
		expect(captainTurns(db)).toHaveLength(1);
		expect(db.sqlite.prepare(`SELECT item.item_kind, item.producer_turn_id IS NOT NULL AS produced FROM agent_spawn_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id`).all()).toEqual([{ item_kind: "system", produced: 1 }]);
	});

	it("starts one notice Turn when the result arrives after the Captain Turn ended, and never a second", async () => {
		const db = await openTempSessionDb();
		const child = gate();
		const adapter = new RoutingAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 0) { await child.opened; return { text: "child report ready" }; }
			if (captainCall === 1) return { toolCalls: [spawn("spawn_late", "CHILD-LATE-TASK", "background")] };
			if (captainCall === 2) return { text: "I sent it off." };
			return { text: "Noted the report." };
		});
		const context = await captainContext(db, adapter, "notice-turn");
		try {
			expect((await submit(context, "notice_turn", "CAPTAIN-NOTICE-TURN")).body).toMatchObject({ status: "completed" });
			// The Turn ended without waiting: its spawn call succeeded and the child still runs.
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["completed"]);
			expect(childStatus(db, "CHILD-LATE-TASK")).not.toMatch(/completed|failed|cancelled|interrupted/u);
			child.open();
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn");
		} finally {
			child.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const [, noticeTurn] = captainTurns(db);
		const delivery = db.sqlite.prepare("SELECT agent_spawn_id, item_id FROM agent_spawn_deliveries").all() as Array<{ agent_spawn_id: string; item_id: string }>;
		expect(delivery).toHaveLength(1);
		expect(delivery[0]!.item_id).toBe(noticeTurn!.input_item_id);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id=?").get(`agent_spawn_notice_${delivery[0]!.agent_spawn_id}`)).toEqual({ n: 1 });
		expect(text(adapter.captainRequests[2]!)).toContain("child report ready");
		// The page shows where the notice came from and links the Agent.
		const page = await readConversationPage(context, "conversation_captain");
		expect(JSON.stringify(page)).toContain(`"kind":"agent_spawn_result","agent_spawn_id":"${delivery[0]!.agent_spawn_id}"`);
		// Another delivery pass finds nothing left to send.
		expect(deliverCaptainSpawnNotices(db)).toEqual([]);
		expect(captainTurns(db)).toHaveLength(2);
	});

	it("pushes session_processes the moment a background child ends, without waiting for Captain's notice Turn", async () => {
		const db = await openTempSessionDb();
		const child = gate();
		const adapter = new RoutingAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 0) { await child.opened; return { text: "child report ready" }; }
			if (captainCall === 1) return { toolCalls: [spawn("spawn_push", "CHILD-PUSH-TASK", "background")] };
			return { text: "Sent." };
		});
		const bus = createInMemoryServerPushBus();
		const context = await captainContext(db, adapter, "child-end-push", false, "2026-10-29T00:00:00.000Z", { serverPushBus: bus });
		try {
			expect((await submit(context, "child_end_push", "CAPTAIN-PUSH")).body).toMatchObject({ status: "completed" });
			// Captain's queue never starts the notice Turn here, so only the child's own end can announce the change.
			context.captainInteractionService = { ...context.captainInteractionService, kickCaptainQueue: async () => undefined } as typeof context.captainInteractionService;
			const subscription = bus.subscribe({ sessionId: db.session.session_id });
			while (subscription.pendingCount > 0) await subscription.next();
			child.open();
			await until(() => childStatus(db, "CHILD-PUSH-TASK") === "completed", "the child to finish");
			// Collect pushes until the Processes hint arrives (or time runs out); no assumption about how many pushes come first.
			const hints: string[] = [];
			const deadline = Date.now() + 10_000;
			while (!hints.includes("session_processes") && Date.now() < deadline) {
				if (subscription.pendingCount === 0) { await new Promise((resolve) => setTimeout(resolve, 10)); continue; }
				const push = (await subscription.next()).value;
				if (push?.kind === "target_updated") for (const hint of push.read_model_hints) hints.push(hint.kind);
			}
			expect(hints).toContain("session_processes");
			expect(captainTurns(db)).toHaveLength(1);
		} finally {
			child.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("reports a child interrupted by a restart once, without interrupting or rerunning anything else", async () => {
		const db = await openTempSessionDb();
		const never = gate();
		const adapter = new RoutingAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 0) { await never.opened; return { text: "late" }; }
			return captainCall === 1 ? { toolCalls: [spawn("spawn_lost", "CHILD-LOST-TASK", "background")] } : { text: "Sent." };
		});
		const context = await captainContext(db, adapter, "restart");
		try {
			expect((await submit(context, "restart", "CAPTAIN-RESTART")).body).toMatchObject({ status: "completed" });
			await until(() => Boolean(db.sqlite.prepare(`SELECT 1 FROM agent_spawns spawn JOIN model_calls call ON call.turn_id=spawn.child_turn_id
				JOIN operations op ON op.operation_id=call.model_call_id WHERE op.operation_status IN ('starting','running')`).get()), "the child model call");
			// What a host restart finds: the child's model call in flight.
			recoverSessionStartup({ db });
			expect(childStatus(db, "CHILD-LOST-TASK")).toBe("interrupted");
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["completed"]);
			expect(db.sqlite.prepare("SELECT op.outcome FROM agent_spawns spawn JOIN operations op ON op.operation_id=spawn.agent_spawn_id").get())
				.toEqual({ outcome: "success" });
			expect(deliverCaptainSpawnNotices(db)).toEqual(["conversation_captain"]);
			expect(deliverCaptainSpawnNotices(db)).toEqual([]);
			const notice = db.sqlite.prepare(`SELECT item.text_body FROM agent_spawn_deliveries delivery
				JOIN conversation_items item ON item.item_id=delivery.item_id`).all() as Array<{ text_body: string }>;
			expect(notice).toHaveLength(1);
			expect(notice[0]!.text_body).toContain("was interrupted by a host restart and was not run again");
			// Nothing reran the child.
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id IS NOT NULL").get()).toEqual({ n: 0 });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 200 });
		}
	});

	it("stops exactly one notify spawn and still delivers the other one's result", async () => {
		const db = await openTempSessionDb();
		const first = gate();
		const second = gate();
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				if (text(request).includes("CHILD-STOPPED")) { await first.opened; return { text: "stopped child answer" }; }
				await second.opened;
				return { text: "kept child answer" };
			}
			if (captainCall === 1) return { toolCalls: [spawn("spawn_stopped", "CHILD-STOPPED", "background"), spawn("spawn_kept", "CHILD-KEPT", "background")] };
			return { text: "Ok." };
		});
		const context = await captainContext(db, adapter, "cancel");
		try {
			expect((await submit(context, "cancel", "CAPTAIN-CANCEL")).body).toMatchObject({ status: "completed" });
			const stopped = db.sqlite.prepare(`SELECT spawn.agent_spawn_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
				JOIN conversation_items input ON input.item_id=child.input_item_id WHERE json_extract(input.json_body,'$.text')='CHILD-STOPPED'`).get() as { agent_spawn_id: string };
			const cancelled = cancelAgentSpawnNotifyChild(db, { agent_spawn_id: stopped.agent_spawn_id });
			expect(cancelled.kind).toBe("cancelled");
			if (cancelled.kind === "cancelled") context.agentRuntime?.abortFencedTurns(cancelled.turn_ids);
			expect(childStatus(db, "CHILD-STOPPED")).toBe("cancelled");
			expect(childStatus(db, "CHILD-KEPT")).not.toMatch(/completed|failed|cancelled|interrupted/u);
			first.open();
			second.open();
			await until(() => childStatus(db, "CHILD-KEPT") === "completed", "the kept child");
			await until(() => captainTurns(db).length === 3 && captainTurns(db).every((turn) => turn.status === "completed"), "both notice Turns");
		} finally {
			first.open();
			second.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const notices = (db.sqlite.prepare(`SELECT item.text_body FROM agent_spawn_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id ORDER BY item.item_ordinal`).all() as Array<{ text_body: string }>)
			.map((row) => row.text_body);
		expect(notices).toHaveLength(2);
		expect(notices.some((body) => body.includes("was stopped before it finished") && !body.includes("stopped child answer"))).toBe(true);
		expect(notices.some((body) => body.includes("kept child answer"))).toBe(true);
	});

	it("delivers once the stop of a notify child that was still queued, with no drain running it and Captain's Turn already ended", async () => {
		const db = await openTempSessionDb();
		const chat = gate();
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				if (text(request).includes("CHILD-QUEUED")) return { text: "the queued child must not run" };
				await chat.opened;
				return { text: "chat reply" };
			}
			if (captainCall === 1) return { toolCalls: [{ ...spawn("spawn_queued", "CHILD-QUEUED", "background"),
				arguments_json: { prompt: "CHILD-QUEUED", mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } }] };
			return captainCall === 2 ? { text: "Sent to the reviewer." } : { text: "Noted the stop." };
		});
		const context = await captainContext(db, adapter, "queued-stop", true);
		let chatTurnId: string | undefined;
		try {
			// The Teammate is busy with a chat that does not end during this test.
			const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: CHAT_AT });
			const chatReceipt = submitAgentDirectMessage({ db, conversationId, clientCommandId: "CHAT_0", text: "CHAT_0", at: CHAT_AT });
			expect(chatReceipt).toMatchObject({ queued: false });
			chatTurnId = chatReceipt.turnId;
			expect(chatTurnId).toBeDefined();
			void context.agentRuntime?.drainReadyTurns();
			await until(() => Boolean(db.sqlite.prepare(`SELECT 1 FROM turns WHERE conversation_id=? AND status='running'`).get(conversationId)), "the chat to hold the Teammate");
			expect((await submit(context, "queued_stop", "CAPTAIN-QUEUED-STOP")).body).toMatchObject({ status: "completed" });
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["completed"]);
			await until(() => childStatus(db, "CHILD-QUEUED") === "queued", "the child to queue behind the chat");
			const spawnRow = db.sqlite.prepare("SELECT agent_spawn_id, child_turn_id FROM agent_spawns").get() as { agent_spawn_id: string; child_turn_id: string };
			// Only this child is stopped: nothing else ends, and no drain is running it.
			expect(cancelAgentSpawnNotifyChild(db, { agent_spawn_id: spawnRow.agent_spawn_id })).toMatchObject({ kind: "cancelled", turn_ids: [spawnRow.child_turn_id] });
			expect(childStatus(db, "CHILD-QUEUED")).toBe("cancelled");
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn");
			// The chat still holds the Teammate: the stop ended only the queued child.
			expect(db.sqlite.prepare('SELECT status FROM turns WHERE turn_id=?').get(chatTurnId!)).toEqual({ status: "running" });
			// Another pass and another signal find nothing left to send.
			expect(deliverCaptainSpawnNotices(db)).toEqual([]);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(captainTurns(db)).toHaveLength(2);
		} finally {
			chat.open();
			// The chat ends on its own before the runtime stops.
			if (chatTurnId) await until(() => !db.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=? AND status='running'").get(chatTurnId!), "the chat to end");
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const notices = db.sqlite.prepare(`SELECT item.text_body FROM agent_spawn_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id`).all() as Array<{ text_body: string }>;
		expect(notices).toHaveLength(1);
		expect(notices[0]!.text_body).toContain("Teammate reviewer");
		expect(notices[0]!.text_body).toContain("was stopped before it finished");
		expect(adapter.captainRequests.some((request) => text(request).includes("was stopped before it finished"))).toBe(true);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM model_calls call JOIN agent_spawns spawn ON spawn.child_turn_id=call.turn_id").get()).toEqual({ n: 0 });
	});
	// Captain hands the same Teammate a second background task while the first still
	// runs. The second queues behind it; nobody waits for a background child, so nothing started it when the first one ended.
	it("starts a second notify child queued behind the first one of the same Teammate by itself, and notifies Captain once for each", async () => {
		const db = await openTempSessionDb();
		const first = gate();
		const toReviewer = (id: string, prompt: string): ModelToolCall => ({ ...spawn(id, prompt, "background"),
			arguments_json: { prompt, mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } });
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				if (text(request).includes("CHILD-SECOND")) return { text: "second report" };
				await first.opened;
				return { text: "first report" };
			}
			if (captainCall === 1) return { toolCalls: [toReviewer("spawn_first", "CHILD-FIRST")] };
			if (captainCall === 3) return { toolCalls: [toReviewer("spawn_second", "CHILD-SECOND")] };
			return { text: "Noted." };
		});
		const context = await captainContext(db, adapter, "queued-notify", true);
		try {
			expect((await submit(context, "q_first", "CAPTAIN-FIRST")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-FIRST") === "running", "the first child to run");
			expect((await submit(context, "q_second", "CAPTAIN-SECOND")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-SECOND") === "queued", "the second child to queue behind the first");
			first.open();
			// No new command, no manual drain: the first child's end must be what starts the second one.
			await until(() => childStatus(db, "CHILD-SECOND") === "completed", "the queued child to start by itself", 3_000);
			await until(() => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawn_deliveries").get() as { n: number }).n === 2, "both notices");
		} finally {
			first.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(childStatus(db, "CHILD-FIRST")).toBe("completed");
		const notices = (db.sqlite.prepare(`SELECT item.text_body FROM agent_spawn_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id ORDER BY delivery.rowid`).all() as Array<{ text_body: string }>).map((row) => row.text_body);
		expect(notices.some((body) => body.includes("first report"))).toBe(true);
		expect(notices.some((body) => body.includes("second report"))).toBe(true);
		expect(deliverCaptainSpawnNotices(db)).toEqual([]);
	});
	// D0, second half: after a host restart the queued background child has no in-memory admission, so it must be rebuilt from its
	// durable source. Its spawn operation is already finished (notify returns at once), which the recovery used to refuse.
	it("starts a queued notify child after a host restart, though its spawn operation finished long ago", async () => {
		const db = await openTempSessionDb();
		const never = gate();
		const toReviewer = (id: string, prompt: string): ModelToolCall => ({ ...spawn(id, prompt, "background"),
			arguments_json: { prompt, mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } });
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				if (text(request).includes("CHILD-SECOND")) return { text: "second report" };
				await never.opened;
				return { text: "first report" };
			}
			if (captainCall === 1) return { toolCalls: [toReviewer("spawn_first", "CHILD-FIRST")] };
			if (captainCall === 3) return { toolCalls: [toReviewer("spawn_second", "CHILD-SECOND")] };
			return { text: "Noted." };
		});
		const before = await captainContext(db, adapter, "restart-queued-before", true);
		let after: Awaited<ReturnType<typeof captainContext>> | undefined;
		try {
			expect((await submit(before, "r_first", "CAPTAIN-FIRST")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-FIRST") === "running", "the first child to run");
			expect((await submit(before, "r_second", "CAPTAIN-SECOND")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-SECOND") === "queued", "the second child to queue");
			expect(db.sqlite.prepare("SELECT op.operation_status AS status FROM agent_spawns spawn JOIN operations op ON op.operation_id=spawn.agent_spawn_id ORDER BY op.created_at").all())
				.toEqual([{ status: "finished" }, { status: "finished" }]);
			// What a host restart finds: the first child's model call in flight. The queued child is left alone. This
			// simulates the restart inside one process (a graceful stop would cancel the child instead of interrupting it);
			// the old runtime still exists but only the new one is asked to run anything.
			recoverSessionStartup({ db });
			expect(childStatus(db, "CHILD-FIRST")).toBe("interrupted");
			expect(childStatus(db, "CHILD-SECOND")).toBe("queued");
			// The new process: a runtime that has never seen this child. Start-up drains the ready Turns once
			// (src/server/bootstrap/start.ts), which is the call made here.
			after = await captainContext(db, adapter, "restart-queued-after", true, "2026-10-29T06:00:00.000Z");
			await after.agentRuntime?.drainReadyTurns();
			await until(() => childStatus(db, "CHILD-SECOND") === "completed", "the queued child to start after the restart", 3_000);
		} finally {
			never.open();
			await before.agentRuntime?.stop({ timeoutMs: 5_000 });
			await after?.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		// The interrupted child is not run again; the second one ran once.
		expect(childStatus(db, "CHILD-FIRST")).toBe("interrupted");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE retry_of_turn_id IS NOT NULL").get()).toEqual({ n: 0 });
	});
	// D0 acceptance: a busy lane must not wake itself, and a queued child that was stopped must not come back.
	it("does not spin while the lane is busy, and never runs a queued notify child that was stopped, neither now nor after a restart", async () => {
		const db = await openTempSessionDb();
		const first = gate();
		const toReviewer = (id: string, prompt: string): ModelToolCall => ({ ...spawn(id, prompt, "background"),
			arguments_json: { prompt, mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } } });
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				if (text(request).includes("CHILD-SECOND")) return { text: "the stopped child must not run" };
				await first.opened;
				return { text: "first report" };
			}
			if (captainCall === 1) return { toolCalls: [toReviewer("spawn_first", "CHILD-FIRST")] };
			if (captainCall === 3) return { toolCalls: [toReviewer("spawn_second", "CHILD-SECOND")] };
			return { text: "Noted." };
		});
		const before = await captainContext(db, adapter, "busy-cancel-before", true);
		let after: Awaited<ReturnType<typeof captainContext>> | undefined;
		const secondModelCalls = () => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM model_calls call JOIN agent_spawns spawn ON spawn.child_turn_id=call.turn_id
			JOIN conversation_items input ON input.item_id=(SELECT input_item_id FROM turns WHERE turn_id=spawn.child_turn_id)
			WHERE json_extract(input.json_body,'$.text')='CHILD-SECOND'`).get() as { n: number }).n;
		try {
			expect((await submit(before, "b_first", "CAPTAIN-FIRST")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-FIRST") === "running", "the first child to run");
			expect((await submit(before, "b_second", "CAPTAIN-SECOND")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-SECOND") === "queued", "the second child to queue");
			const runtime = before.agentRuntime!;
			const secondSpawn = db.sqlite.prepare(`SELECT spawn.agent_spawn_id, spawn.child_turn_id FROM agent_spawns spawn
				JOIN conversation_items input ON input.item_id=(SELECT input_item_id FROM turns WHERE turn_id=spawn.child_turn_id)
				WHERE json_extract(input.json_body,'$.text')='CHILD-SECOND'`).get() as { agent_spawn_id: string; child_turn_id: string };
			// Busy lane: asking to run the queued child finds the lane taken and changes nothing, however often it is asked.
			let drains = 0;
			const drainReady = runtime.drainReadyTurns.bind(runtime);
			runtime.drainReadyTurns = async () => { drains += 1; return drainReady(); };
			expect(await runtime.drainTurn(secondSpawn.child_turn_id)).toMatchObject({ status: "queued" });
			expect(await runtime.drainTurn(secondSpawn.child_turn_id)).toMatchObject({ status: "queued" });
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(drains).toBe(0);
			expect(secondModelCalls()).toBe(0);
			expect(childStatus(db, "CHILD-SECOND")).toBe("queued");
			// Stop only the queued child, then let the first one finish: nothing starts the stopped one.
			expect(cancelAgentSpawnNotifyChild(db, { agent_spawn_id: secondSpawn.agent_spawn_id })).toMatchObject({ kind: "cancelled", turn_ids: [secondSpawn.child_turn_id] });
			first.open();
			await until(() => childStatus(db, "CHILD-FIRST") === "completed", "the first child to finish");
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(childStatus(db, "CHILD-SECOND")).toBe("cancelled");
			expect(secondModelCalls()).toBe(0);
			// A restart does not bring it back either, and rebuilding admissions for the rest does not fail.
			await before.agentRuntime?.stop({ timeoutMs: 5_000 });
			recoverSessionStartup({ db });
			after = await captainContext(db, adapter, "busy-cancel-after", true, "2026-10-29T06:00:00.000Z");
			await expect(after.agentRuntime?.drainReadyTurns()).resolves.toBeDefined();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(childStatus(db, "CHILD-SECOND")).toBe("cancelled");
			expect(secondModelCalls()).toBe(0);
		} finally {
			first.open();
			await after?.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});
	// D0 review P1-A: only an ended or waiting Turn frees the Conversation for the one behind it. A Turn that is still running
	// without progress (the Teammate lane taken by another Turn, a refused recovery) must not ask for another drain, or the
	// two would wake each other every tick.
	it.each([
		["queued", false], ["running", false],
		["completed", true], ["failed", true], ["cancelled", true], ["interrupted", true],
		["paused", true], ["pausing", true], ["waiting_input", true], ["waiting_agent", true], ["waiting_tool", true],
	])("treats a %s Agent Turn as leaving the queue: %s", (status, left) => {
		expect(agentTurnLeftQueue(status)).toBe(left);
	});
});
