import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readConversationPage,
} from "../../../../../server";
import { deliverTeammateAgentSpawnNoticesAndKick } from "../../../../../server/captain/captainRuntimeNotices";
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
	createFlowRun,
	createGraphWithSnapshot,
	ensureTeammateConversation,
	recoverSessionStartup,
	markFlowRunRunning,
	type SessionDbHandle,
} from "../../../../../storage";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// Through the real runtime: a Teammate outside any Flow can start a Nimbling or another Teammate in the background
// (mode "background"). Its result reaches that Teammate: inside the running Turn before the next model
// request, or as a notice Turn of the Teammate's own conversation queue after the Turn ended, in the order the work was
// accepted. The model is faked and only answers the requests the runtime really sends.

const CLOCK_START = "2030-01-01T00:00:00.000Z";
/** Before the run's clock, so the chat a test sends comes first. */
const CHAT_AT = "2029-12-31T23:59:00.000Z";

type Role = "captain" | "reviewer" | "nimbling";
type Round = { text: string } | { toolCalls: ModelToolCall[] };
type Info = { role: Role; input: string; call: number; request: ModelRequest };

/** Answers each request from who asks (Captain, the Teammate, a Nimbling), what its Turn was given, and how many times that Turn asked. */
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

/** What the Turn was given: a chat text, a delegated task, or a notice. */
function inputOf(db: SessionDbHandle, turnId: string): string {
	const row = db.sqlite.prepare(`SELECT COALESCE(item.text_body, json_extract(item.json_body,'$.text')) AS text FROM turns turn
		JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE turn.turn_id=?`).get(turnId) as { text: string | null } | undefined;
	return row?.text ?? "";
}

const text = (request: ModelRequest) => request.input.map((item) => item.text ?? "").join("\n");
const spawn = (id: string, prompt: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:agent.spawn",
	arguments_json: { prompt, ...extra },
});
const notifyNimbling = (id: string, prompt: string) => spawn(id, prompt, { mode: "background" });
const isNotice = (info: Info) => info.input.startsWith("[Runtime notice, not a user message]");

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

/** The Teammate a Turn belongs to. */
function charOf(db: SessionDbHandle, info: Info): string {
	return (db.sqlite.prepare("SELECT teammate_id FROM actors WHERE actor_id=?").get(info.request.provenance?.actor_id ?? "") as { teammate_id: string | null } | undefined)?.teammate_id ?? "";
}

/** Waits until neither the number of spawns nor the number of unfinished Turns changes for about 0.8 s. */
async function settle(spawnRows: () => number, busy: () => number): Promise<void> {
	let last = -1;
	for (let stable = 0; stable < 8; ) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		const now = spawnRows() * 1000 + busy();
		stable = now === last ? stable + 1 : 0;
		last = now;
	}
}

const refusalCount = (db: SessionDbHandle) => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:agent.spawn' AND json_extract(error_json,'$.code')='agent_spawn_teammate_budget'").get() as { n: number }).n;

async function appContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string, clockStart = CLOCK_START) {
	const clock = createDeterministicClock({ now: clockStart, step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`teammate-notify-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: `teammate-notify-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `teammate-notify-${suffix}` },
		modelAdapters: [adapter],
		shellRuntime: "disabled",
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT"), teammateDefinition("other", "OTHER-PROMPT"), teammateDefinition("third", "THIRD-PROMPT")),
	});
}
type Context = Awaited<ReturnType<typeof appContext>>;

let chatCounter = 0;
/** A chat message to the Teammate, started on its runtime. */
function chat(db: SessionDbHandle, context: Context, message: string): void {
	const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: CHAT_AT });
	chatCounter += 1;
	submitAgentDirectMessage({ db, conversationId, clientCommandId: `chat_${chatCounter}`, text: message, at: CHAT_AT });
	void context.agentRuntime?.drainReadyTurns();
}

function submitCaptain(context: Context, id: string, message: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: `client_${id}`,
		payload: { message_text: message, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

const teammateConversation = (db: SessionDbHandle) => (db.sqlite.prepare(`SELECT conversation.conversation_id FROM conversations conversation
	JOIN actors actor ON actor.actor_id=conversation.owner_actor_id WHERE actor.teammate_id='reviewer'`).get() as { conversation_id: string }).conversation_id;

const teammateTurns = (db: SessionDbHandle) => db.sqlite.prepare(`SELECT turn_id, status, input_item_id FROM turns WHERE conversation_id=? ORDER BY turn_ordinal`)
	.all(teammateConversation(db)) as Array<{ turn_id: string; status: string; input_item_id: string }>;

const deliveries = (db: SessionDbHandle) => db.sqlite.prepare(`SELECT delivery.agent_spawn_id, item.item_kind, item.producer_turn_id, item.text_body FROM agent_spawn_deliveries delivery
	JOIN conversation_items item ON item.item_id=delivery.item_id ORDER BY item.item_ordinal`)
	.all() as Array<{ agent_spawn_id: string; item_kind: string; producer_turn_id: string | null; text_body: string }>;

const noticeCommands = (db: SessionDbHandle) => db.sqlite.prepare("SELECT command_type, status FROM commands WHERE client_command_id LIKE 'agent_spawn_notice_%' ORDER BY queue_seq")
	.all() as Array<{ command_type: string; status: string }>;

async function stop(...contexts: Array<Context | undefined>) {
	for (const context of contexts) await context?.agentRuntime?.stop({ timeoutMs: 5_000 });
}

describe("a Teammate's background Nimbling (mode background)", () => {
	it("hands the result to the same Turn before its next request, with no notice Turn", async () => {
		const db = await openTempSessionDb();
		const nimblingA = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") {
				if (!info.input.includes("NIMBLING-A")) return { text: "W says 2" };
				await nimblingA.opened;
				return { text: "A says 1" };
			}
			if (info.call === 1) return { toolCalls: [notifyNimbling("spawn_a", "NIMBLING-A")] };
			if (info.call === 2) {
				// Nimbling A was held until this Turn had made its second request; it ends before the third.
				nimblingA.open();
				await until(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns turn JOIN conversation_items item ON item.item_id=turn.input_item_id WHERE json_extract(item.json_body,'$.text')='NIMBLING-A' AND turn.status='completed'").get()), "Nimbling A to finish");
				return { toolCalls: [spawn("spawn_w", "NIMBLING-W")] };
			}
			return { text: "inline done" };
		});
		const context = await appContext(db, adapter, "inline");
		try {
			chat(db, context, "CHAT-INLINE");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
		} finally {
			nimblingA.open();
			await stop(context);
		}
		const reviewer = adapter.requests.filter((info) => info.role === "reviewer");
		expect(reviewer).toHaveLength(3);
		expect(text(reviewer[1]!.request)).toContain("works on its own");
		expect(text(reviewer[1]!.request)).not.toContain("A says 1");
		expect(text(reviewer[2]!.request)).toContain("[Runtime notice, not a user message] Nimbling");
		expect(text(reviewer[2]!.request)).toContain("A says 1");
		expect(teammateTurns(db)).toHaveLength(1);
		const [notice] = deliveries(db);
		expect(notice).toMatchObject({ item_kind: "system", producer_turn_id: teammateTurns(db)[0]!.turn_id });
		expect(noticeCommands(db)).toEqual([]);
	});

	it("starts one notice Turn in the Teammate's own conversation when the result arrives after its Turn ended, and never a second", async () => {
		const db = await openTempSessionDb();
		const late = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await late.opened; return { text: "L says 7" }; }
			if (isNotice(info)) return { text: "Noted the report." };
			return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_l", "NIMBLING-L")] } : { text: "launched" };
		});
		const context = await appContext(db, adapter, "late");
		try {
			chat(db, context, "CHAT-LATE");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			expect(deliveries(db)).toEqual([]);
			late.open();
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn");
			await new Promise((resolve) => setTimeout(resolve, 100));
		} finally {
			late.open();
			await stop(context);
		}
		const turns = teammateTurns(db);
		expect(turns).toHaveLength(2);
		const [notice] = deliveries(db);
		expect(deliveries(db)).toHaveLength(1);
		expect(turns[1]!.input_item_id).toBe((db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries").get() as { item_id: string }).item_id);
		expect(notice!.text_body).toContain("L says 7");
		expect(noticeCommands(db)).toEqual([{ command_type: "ainode.send_message", status: "applied" }]);
		const noticeRequests = adapter.requests.filter((info) => info.role === "reviewer" && isNotice(info));
		expect(noticeRequests).toHaveLength(1);
		expect(text(noticeRequests[0]!.request)).toContain("L says 7");
		// The Teammate's page shows where the notice came from, the same card Captain's page shows.
		const page = await readConversationPage(context, teammateConversation(db));
		expect(JSON.stringify(page)).toContain(`"kind":"agent_spawn_result","agent_spawn_id":"${(db.sqlite.prepare("SELECT agent_spawn_id FROM agent_spawn_deliveries").get() as { agent_spawn_id: string }).agent_spawn_id}"`);
		// A user message, not a notice, to the Teammate: the notice Turn never counts as one.
		expect(adapter.requests.filter((info) => info.role === "reviewer" && info.input === "CHAT-LATE")).toHaveLength(2);
	});

	it("tells the Teammate after its Turn ended without another request, when the Nimbling finished meanwhile (the Turn-end scan)", async () => {
		const db = await openTempSessionDb();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "R says 9" };
			if (isNotice(info)) return { text: "Noted." };
			if (info.call === 1) return { toolCalls: [notifyNimbling("spawn_r", "NIMBLING-R")] };
			// The Nimbling ends while this Turn is still answering; the Turn ends with no further request.
			await until(() => Boolean(db.sqlite.prepare("SELECT 1 FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id WHERE child.status='completed'").get()), "the Nimbling");
			return { text: "done" };
		});
		const context = await appContext(db, adapter, "race");
		try {
			chat(db, context, "CHAT-RACE");
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn");
		} finally {
			await stop(context);
		}
		expect(deliveries(db)).toHaveLength(1);
		expect(deliveries(db)[0]!.text_body).toContain("R says 9");
		expect(noticeCommands(db)).toEqual([{ command_type: "ainode.send_message", status: "applied" }]);
	});

	it("starts one notice Turn for each of two Nimblings that end after the Turn, in the order they ended", async () => {
		const db = await openTempSessionDb();
		const first = gate();
		const second = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") {
				if (info.input.includes("NIMBLING-T1")) { await first.opened; return { text: "T1 says one" }; }
				await second.opened;
				return { text: "T2 says two" };
			}
			if (isNotice(info)) return { text: "Noted." };
			return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_t1", "NIMBLING-T1"), notifyNimbling("spawn_t2", "NIMBLING-T2")] } : { text: "launched two" };
		});
		const context = await appContext(db, adapter, "two");
		try {
			chat(db, context, "CHAT-TWO");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			// T2 ends first.
			second.open();
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the first notice Turn");
			first.open();
			await until(() => teammateTurns(db).length === 3 && teammateTurns(db)[2]!.status === "completed", "the second notice Turn");
		} finally {
			first.open();
			second.open();
			await stop(context);
		}
		const notices = deliveries(db);
		expect(notices.map((notice) => (notice.text_body.includes("T2 says two") ? "T2" : notice.text_body.includes("T1 says one") ? "T1" : "?"))).toEqual(["T2", "T1"]);
		expect(noticeCommands(db)).toEqual([
			{ command_type: "ainode.send_message", status: "applied" },
			{ command_type: "ainode.send_message", status: "applied" },
		]);
	});

	it("starts another Teammate's task in the background, and its result reaches the starter as a notice Turn", async () => {
		const db = await openTempSessionDb();
		const late = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "should not run" };
			if (info.input === "TASK-FOR-OTHER") { await late.opened; return { text: "OTHER says 5" }; }
			if (isNotice(info)) return { text: "Noted the other Teammate." };
			if (info.input === "CHAT-TEAMMATE")
				return info.call === 1 ? { toolCalls: [spawn("spawn_char", "TASK-FOR-OTHER", { mode: "background", target: { kind: "teammate", teammate_id: "other" } })] } : { text: "handed over" };
			return { text: "ok" };
		});
		const context = await appContext(db, adapter, "char-task");
		try {
			chat(db, context, "CHAT-TEAMMATE");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			expect(db.sqlite.prepare("SELECT mode FROM agent_spawns").all()).toEqual([{ mode: "background" }]);
			expect(text(adapter.requests.find((info) => info.input === "CHAT-TEAMMATE" && info.call === 2)!.request)).toContain("works on its own");
			expect(deliveries(db)).toEqual([]);
			late.open();
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn");
		} finally {
			late.open();
			await stop(context);
		}
		expect(deliveries(db)).toHaveLength(1);
		expect(deliveries(db)[0]!.text_body).toContain("OTHER says 5");
		expect(noticeCommands(db)).toEqual([{ command_type: "ainode.send_message", status: "applied" }]);
	});

	it("does not let two Teammates wait for each other: the one started in the background cannot start its starter back", async () => {
		const db = await openTempSessionDb();
		let otherTried = false;
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "should not run" };
			if (info.input === "TASK-FOR-OTHER") {
				if (info.call !== 1) return { text: "OTHER could not hand it back" };
				otherTried = true;
				return { toolCalls: [spawn("other_back", "TASK-BACK", { target: { kind: "teammate", teammate_id: "reviewer" } })] };
			}
			if (isNotice(info)) return { text: "Noted." };
			if (info.input === "CHAT-LOOP") {
				if (info.call === 1) return { toolCalls: [spawn("spawn_other", "TASK-FOR-OTHER", { mode: "background", target: { kind: "teammate", teammate_id: "other" } })] };
				// The starter's Turn is still running while the other Teammate tries to start it.
				await until(() => otherTried && Boolean(db.sqlite.prepare("SELECT 1 FROM tool_invocations WHERE tool_id='tool:agent.spawn' AND json_extract(error_json,'$.code')='agent_spawn_teammate_cycle'").get()), "the refused hand-back");
				return { text: "starter done" };
			}
			return { text: "ok" };
		});
		const context = await appContext(db, adapter, "loop");
		try {
			chat(db, context, "CHAT-LOOP");
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn");
		} finally {
			await stop(context);
		}
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
		expect(deliveries(db)[0]!.text_body).toContain("OTHER could not hand it back");
		const retry = adapter.requests.find((info) => info.input === "TASK-FOR-OTHER" && info.call === 2)!;
		expect(text(retry.request)).toContain("agent_spawn_teammate_cycle");
	});

	it("stops two Teammates that keep handing each other tasks in the background once the notice-Turn budget is used, with one user message", async () => {
		const db = await openTempSessionDb();
		const CAP = 70;
		let spawned = 0;
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "should not run" };
			if (isNotice(info)) return { text: "Noted." };
			// A fresh task or the user's message: the first request hands the work to the other Teammate, the second one ends the Turn.
			if (info.call === 1) {
				if (spawned >= CAP) return { text: "script cap reached" };
				spawned += 1;
				const other = info.input === "CHAT-PINGPONG" || info.input.startsWith("PONG") ? "other" : "reviewer";
				const prefix = other === "other" ? "PING" : "PONG";
				return { toolCalls: [spawn(`pp_${spawned}`, `${prefix}-${spawned}`, { mode: "background", target: { kind: "teammate", teammate_id: other } })] };
			}
			return { text: "turn over" };
		});
		const context = await appContext(db, adapter, "pingpong");
		const spawnRows = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get() as { n: number }).n;
		const busy = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted')").get() as { n: number }).n;
		try {
			chat(db, context, "CHAT-PINGPONG");
			await until(() => spawnRows() >= 1, "the first hand-over");
			let last = -1;
			for (let stable = 0; stable < 8; ) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				const now = spawnRows() * 1000 + busy();
				stable = now === last ? stable + 1 : 0;
				last = now;
			}
		} finally {
			await stop(context);
		}
		// One message from the user; the hand-overs stop by themselves well before the script's own cap.
		expect(spawnRows()).toBeLessThan(CAP);
		expect(spawnRows()).toBeLessThanOrEqual(2 * 24 + 2);
		expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:agent.spawn' AND json_extract(error_json,'$.code')='agent_spawn_teammate_budget'").get() as { n: number }).n).toBeGreaterThan(0);
	});

	it("stops a chain that a notice Turn starts: the task it hands over, and the tasks handed on, are counted and refused after 24", async () => {
		const db = await openTempSessionDb();
		const CAP = 70;
		let spawned = 0;
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "nimbling done" };
			if (info.input === "CHAT-NOTICE-CHAIN") return info.call === 1 ? { toolCalls: [notifyNimbling("nc_nimbling", "NIMBLING-NC")] } : { text: "launched" };
			// The Nimbling's result comes back as a notice Turn of the starter: that Turn hands a task to the other Teammate, which hands it back.
			const handTo = isNotice(info) ? "other" : charOf(db, info) === "other" ? "reviewer" : "other";
			if (info.call === 1 && !info.input.startsWith("NIMBLING-NC")) {
				if (spawned >= CAP) return { text: "script cap reached" };
				spawned += 1;
				return { toolCalls: [spawn(`nc_${spawned}`, `LINK-${spawned}`, { mode: "background", target: { kind: "teammate", teammate_id: handTo } })] };
			}
			return { text: "turn over" };
		});
		const context = await appContext(db, adapter, "noticechain");
		const spawnRows = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get() as { n: number }).n;
		const busy = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted')").get() as { n: number }).n;
		try {
			chat(db, context, "CHAT-NOTICE-CHAIN");
			await until(() => spawnRows() >= 2, "the chain to start");
			await settle(spawnRows, busy);
		} finally {
			await stop(context);
		}
		expect(spawned).toBeLessThan(CAP);
		expect(refusalCount(db)).toBeGreaterThan(0);
	});

	it("stops three Teammates that hand a task round, reviewer to other to third and back, once the budget is used", async () => {
		const db = await openTempSessionDb();
		const CAP = 90;
		let spawned = 0;
		const next: Record<string, string> = { reviewer: "other", other: "third", third: "reviewer" };
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "should not run" };
			if (isNotice(info)) return { text: "Noted." };
			if (info.call === 1) {
				if (spawned >= CAP) return { text: "script cap reached" };
				spawned += 1;
				return { toolCalls: [spawn(`ring_${spawned}`, `RING-${spawned}`, { mode: "background", target: { kind: "teammate", teammate_id: next[charOf(db, info)]! } })] };
			}
			return { text: "turn over" };
		});
		const context = await appContext(db, adapter, "ring");
		const spawnRows = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get() as { n: number }).n;
		const busy = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE status NOT IN ('completed','failed','cancelled','interrupted')").get() as { n: number }).n;
		try {
			chat(db, context, "CHAT-RING");
			await until(() => spawnRows() >= 1, "the first hand-over");
			await settle(spawnRows, busy);
		} finally {
			await stop(context);
		}
		expect(spawned).toBeLessThan(CAP);
		expect(refusalCount(db)).toBeGreaterThan(0);
	});

	it("is refused for a Teammate while a Flow runs, with the reason and the way on", async () => {
		const db = await openTempSessionDb();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") return { text: "should not run" };
			if (info.input === "CHAT-FLOW") return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_flow", "NIMBLING-FLOW")] } : { text: "ok" };
			if (info.input === "CHAT-FLOW-TEAMMATE")
				return info.call === 1 ? { toolCalls: [spawn("spawn_flow_char", "TASK-FOR-OTHER", { mode: "background", target: { kind: "teammate", teammate_id: "other" } })] } : { text: "ok" };
			return { text: "ok" };
		});
		const context = await appContext(db, adapter, "refused");
		try {
			const graph = createGraphFixtureBuilder().start("start").end("end").edge("start_end", "start", "end").build();
			createGraphWithSnapshot(db, { graph_id: "graph_flow", graph_snapshot_id: "snapshot_flow", graph_json: graphSnapshotDocument(graph) });
			createFlowRun(db, { flow_run_id: "flow_open", graph_snapshot_id: "snapshot_flow", created_at: CLOCK_START });
			markFlowRunRunning(db, "flow_open", CLOCK_START);
			chat(db, context, "CHAT-FLOW");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the first chat Turn");
			const refusedFlow = adapter.requests.find((info) => info.input === "CHAT-FLOW" && info.call === 2)!;
			expect(text(refusedFlow.request)).toContain("not available while a Flow is running");
			chat(db, context, "CHAT-FLOW-TEAMMATE");
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the second chat Turn");
			expect(text(adapter.requests.find((info) => info.input === "CHAT-FLOW-TEAMMATE" && info.call === 2)!.request)).toContain("not available while a Flow is running");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 0 });
		} finally {
			await stop(context);
		}
	});

	it("goes out after a host restart, once, for a result that ended while the host was down", async () => {
		const db = await openTempSessionDb();
		const never = gate();
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await never.opened; return { text: "late" }; }
			if (isNotice(info)) return { text: "Noted the restart." };
			return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_x", "NIMBLING-X")] } : { text: "launched" };
		});
		const before = await appContext(db, adapter, "restart-before");
		let after: Context | undefined;
		try {
			chat(db, before, "CHAT-RESTART");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			await until(() => Boolean(db.sqlite.prepare(`SELECT 1 FROM agent_spawns spawn JOIN model_calls call ON call.turn_id=spawn.child_turn_id
				JOIN operations op ON op.operation_id=call.model_call_id WHERE op.operation_status IN ('starting','running')`).get()), "the Nimbling's model call");
			// What a restart finds: the Nimbling's model call in flight. Nothing tells the Teammate yet.
			recoverSessionStartup({ db, now: () => "2030-01-01T03:00:00.000Z" });
			expect(deliveries(db)).toEqual([]);
			after = await appContext(db, adapter, "restart-after", "2030-01-01T06:00:00.000Z");
			// The scan the host makes at start-up.
			deliverTeammateAgentSpawnNoticesAndKick(after);
			deliverTeammateAgentSpawnNoticesAndKick(after);
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn after the restart");
		} finally {
			never.open();
			await stop(before, after);
		}
		expect(deliveries(db)).toHaveLength(1);
		expect(deliveries(db)[0]!.text_body).toContain("was interrupted by a host restart");
		expect(teammateTurns(db)).toHaveLength(2);
	});
});

describe("one order for a Teammate's tasks and notices", () => {
	/** The Teammate is busy with CHAT-B while a notice and a task from Captain wait; returns the order the Teammate handled them. */
	async function arrange(noticeFirst: boolean) {
		const db = await openTempSessionDb();
		const nimbling = gate();
		const chatB = gate();
		const order: string[] = [];
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.role === "nimbling") { await nimbling.opened; return { text: "N says 5" }; }
			if (info.role === "captain") return info.input === "CAPTAIN-GIVE-TASK" && info.call === 1
				? { toolCalls: [spawn("give_task", "TASK-X", { mode: "background", target: { kind: "teammate", teammate_id: "reviewer" } })] }
				: { text: "Handed over." };
			if (info.call === 1) order.push(isNotice(info) ? "NOTICE" : info.input);
			if (info.input === "CHAT-A") return info.call === 1 ? { toolCalls: [notifyNimbling("spawn_n", "NIMBLING-N")] } : { text: "A done" };
			if (info.input === "CHAT-B") { await chatB.opened; return { text: "B done" }; }
			return { text: "Handled." };
		});
		const context = await appContext(db, adapter, `fifo-${noticeFirst ? "notice" : "task"}`);
		const giveTask = async () => {
			expect((await submitCaptain(context, `task_${noticeFirst}`, "CAPTAIN-GIVE-TASK")).body).toMatchObject({ status: "completed" });
			await until(() => db.sqlite.prepare(`SELECT 1 FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
				JOIN conversation_items input ON input.item_id=child.input_item_id WHERE json_extract(input.json_body,'$.text')='TASK-X' AND child.status='queued'`).get() !== null, "the task to queue");
		};
		const endNimbling = async () => {
			nimbling.open();
			await until(() => noticeCommands(db).length === 1, "the notice to queue");
		};
		try {
			chat(db, context, "CHAT-A");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "CHAT-A");
			chat(db, context, "CHAT-B");
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "running", "CHAT-B to hold the Teammate");
			if (noticeFirst) { await endNimbling(); await giveTask(); } else { await giveTask(); await endNimbling(); }
			chatB.open();
			await until(() => order.length === 4, "all four Turns", 15_000);
			await new Promise((resolve) => setTimeout(resolve, 100));
		} finally {
			nimbling.open();
			chatB.open();
			await stop(context);
		}
		return { order, db };
	}

	it("runs a task handed over before the notice came first", async () => {
		const { order } = await arrange(false);
		expect(order).toEqual(["CHAT-A", "CHAT-B", "TASK-X", "NOTICE"]);
	});

	it("runs a notice that came before the task first", async () => {
		const { order } = await arrange(true);
		expect(order).toEqual(["CHAT-A", "CHAT-B", "NOTICE", "TASK-X"]);
	});
});
