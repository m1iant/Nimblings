import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { beginSessionRuntimeClose, completeSessionRuntimeClose, prepareSessionRuntimeStartup, createFlowRun, createGraphWithSnapshot, ensureTeammateConversation, readCommandQueueStateSync, recoverSessionStartup, markFlowRunRunning, type SessionDbHandle } from "../../../../../storage";
import { shutdownProductSessionExecutionWaiters } from "../../../../../server/bootstrap/start";
import { reopenTempSessionDb, openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { describe, expect, it } from "vitest";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute, readConversationPage } from "../../../../../server";
import { cleanupSessionShellProcesses, postShellProcessStopRoute } from "../../../../../server/operations/operationShell";
import { readSessionProcesses } from "../../../../../server/sessions/sessionProcesses";
import { deliverTeammateRuntimeNotices } from "../../../../../execution";
import { type AdapterStreamInput, type ModelCapabilities, type ModelProviderAdapter, type ModelProviderRef, type ModelRequest, type ModelStreamEvent, type ModelToolCall } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { submitAgentDirectMessage } from "../../../../../storage/agents/agentDirectMessage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";
import { testTime } from "../../../../support/common/testTime";

// Through the real runtime and a real Shell: a Teammate outside any Flow can start
// a background Shell command. Its end reaches that Teammate: inside the running Turn before the next model
// request, or as a notice Turn of the Teammate's own conversation queue after the Turn ended. The model is faked and only
// answers the requests the runtime really sends.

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
const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:shell.exec",
	arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});
const notifyShell = (id: string, command: string) => shell(id, command, { mode: "background" });
const isNotice = (info: Info) => info.input.startsWith("[Runtime notice, not a user message]");

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	return { opened, open };
}

function shellExitGate(db: SessionDbHandle) {
	const marker = "release-background-command";
	return {
		wait: `while [ ! -f ${marker} ]; do sleep 0.02; done`,
		release: () => writeFileSync(join(db.session.project_root, marker), ""),
	};
}

async function until(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + testTime(timeoutMs);
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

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
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT"), teammateDefinition("other", "OTHER-PROMPT")),
	});
}
type Context = Awaited<ReturnType<typeof appContext>>;

let chatCounter = 0;
/** A chat message to the Teammate, started on its runtime. */
function chat(db: SessionDbHandle, context: Context, message: string, at = CHAT_AT): void {
	const { conversation_id: conversationId } = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: at });
	chatCounter += 1;
	submitAgentDirectMessage({ db, conversationId, clientCommandId: `chat_${chatCounter}`, text: message, at });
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

const deliveries = (db: SessionDbHandle) => db.sqlite.prepare(`SELECT delivery.notice_id, item.item_id, item.item_kind, item.producer_turn_id, item.text_body FROM captain_runtime_notice_deliveries delivery
	JOIN conversation_items item ON item.item_id=delivery.item_id ORDER BY item.item_ordinal`)
	.all() as Array<{ notice_id: string; item_id: string; item_kind: string; producer_turn_id: string | null; text_body: string }>;

const noticeCommands = (db: SessionDbHandle) => db.sqlite.prepare("SELECT command_type, status FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_%' ORDER BY queue_seq")
	.all() as Array<{ command_type: string; status: string }>;

const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

async function stop(...contexts: Array<Context | undefined>) {
	for (const context of contexts) await context?.agentRuntime?.stop({ timeoutMs: 5_000 });
}

describe("a Teammate's background Shell command is told automatically, like Captain's", () => {
	it("starts one notice Turn for a background command", async () => {
		const db = await openTempSessionDb();
		const job = shellExitGate(db);
		const adapter = new RoleAdapter(db, async (info) => {
			if (isNotice(info)) return { text: "Noted the job." };
			return info.call === 1 ? { toolCalls: [shell("start_job", `${job.wait}; echo CHAR-AUTO-$((40+2))`, { mode: "background" })] } : { text: "The job runs on its own." };
		});
		const context = await appContext(db, adapter, "auto");
		try {
			chat(db, context, "CHAT-AUTO");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			expect(countNoticeSources(db)).toBe(1);
			job.release();
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn", 15_000);
		} finally {
			job.release();
			await stop(context);
		}
		expect(deliveries(db)).toHaveLength(1);
		expect(deliveries(db)[0]!.text_body).toContain("CHAR-AUTO-42");
	});
});

describe("a Teammate's background Shell command", () => {
	it("starts one notice Turn in the Teammate's own conversation when the command ends after its Turn ended, and never a second", async () => {
		const db = await openTempSessionDb();
		const job = shellExitGate(db);
		const adapter = new RoleAdapter(db, async (info) => {
			if (isNotice(info)) return { text: "Noted the job." };
			return info.call === 1 ? { toolCalls: [notifyShell("start_job", `${job.wait}; echo CHAR-JOB-$((40+2)); exit 3`)] } : { text: "The job runs on its own." };
		});
		const context = await appContext(db, adapter, "after-turn");
		try {
			chat(db, context, "CHAT-AFTER");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			// The Turn ended without waiting for the command, and the source is recorded for the Teammate.
			expect(countNoticeSources(db)).toBe(1);
			job.release();
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn", 15_000);
			await new Promise((resolve) => setTimeout(resolve, 150));
		} finally {
			job.release();
			await stop(context);
		}
		const turns = teammateTurns(db);
		expect(turns).toHaveLength(2);
		const [notice] = deliveries(db);
		expect(deliveries(db)).toHaveLength(1);
		expect(turns[1]!.input_item_id).toBe(notice!.item_id);
		expect(notice!.text_body).toContain("[Runtime notice, not a user message] Your background command");
		expect(notice!.text_body).toContain("exit code 3");
		expect(notice!.text_body).toContain("CHAT-JOB-42".replace("CHAT", "CHAR"));
		expect(noticeCommands(db)).toEqual([{ command_type: "ainode.send_message", status: "applied" }]);
		const noticeRequests = adapter.requests.filter((info) => info.role === "reviewer" && isNotice(info));
		expect(noticeRequests).toHaveLength(1);
		expect(text(noticeRequests[0]!.request)).toContain("CHAR-JOB-42");
		// The page of the Teammate shows it as a runtime notice linked to its process, not as the user's message.
		const page = JSON.stringify(await readConversationPage(context, teammateConversation(db)));
		expect(page).toContain(`"kind":"runtime_notice","commands":[{"notice_id":"${notice!.notice_id}"`);
		// Nothing was written for Captain.
		expect(count(db, "turns WHERE conversation_id='conversation_captain'")).toBe(0);
	});

	it("hands a command end to the same Teammate Turn before its next request when the Turn is still running, with no notice Turn", async () => {
		const db = await openTempSessionDb();
		const job = shellExitGate(db);
		const adapter = new RoleAdapter(db, async (info) => {
			if (info.call === 1) return { toolCalls: [notifyShell("start_job", `${job.wait}; echo INLINE-JOB-$((3+4))`)] };
			if (info.call === 2) {
				job.release();
				await until(() => Boolean(db.sqlite.prepare("SELECT 1 FROM shell_processes process JOIN operations op ON op.operation_id=process.process_ref WHERE op.operation_status='finished'").get()), "the command to end");
				return { toolCalls: [shell("other_work", "echo other")] };
			}
			return { text: "inline done" };
		});
		const context = await appContext(db, adapter, "inline");
		try {
			chat(db, context, "CHAT-INLINE");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn", 15_000);
		} finally {
			job.release();
			await stop(context);
		}
		const reviewer = adapter.requests.filter((info) => info.role === "reviewer");
		expect(reviewer).toHaveLength(3);
		expect(text(reviewer[1]!.request)).not.toContain("INLINE-JOB-7");
		expect(text(reviewer[2]!.request)).toContain("[Runtime notice, not a user message] Your background command");
		expect(text(reviewer[2]!.request)).toContain("INLINE-JOB-7");
		expect(teammateTurns(db)).toHaveLength(1);
		expect(deliveries(db)).toHaveLength(1);
		expect(deliveries(db)[0]).toMatchObject({ item_kind: "system", producer_turn_id: teammateTurns(db)[0]!.turn_id });
		expect(noticeCommands(db)).toEqual([]);
	});

	it("tells the Teammate when the command is stopped on the page, after its Turn ended", async () => {
		const db = await openTempSessionDb();
		const adapter = new RoleAdapter(db, async (info) => {
			if (isNotice(info)) return { text: "Noted the stop." };
			return info.call === 1 ? { toolCalls: [notifyShell("long_job", "sh -c 'sleep 30'")] } : { text: "started" };
		});
		// The Stop route stamps the command with the real clock, so this one starts in the past rather than the far future.
		const context = await appContext(db, adapter, "stopped", "2026-01-01T00:00:00.000Z");
		try {
			chat(db, context, "CHAT-STOP", "2025-12-31T23:59:00.000Z");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			const queueScope = `conversation:${teammateConversation(db)}`;
			const queue = (action: "hold" | "release") => postQueueManagementRoute(context, { sessionId: db.session.session_id, action }, {
				client_command_id: action, payload: { queue_scope: queueScope,
					expected_snapshot_event_seq: readCommandQueueStateSync(db, queueScope).snapshot_event_seq,
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			expect(await queue("hold")).toMatchObject({ body: { status: "completed" } });
			const started = db.sqlite.prepare("SELECT origin_tool_invocation_id AS id FROM shell_processes").get() as { id: string };
			const stopped = await postShellProcessStopRoute(context, { sessionId: db.session.session_id, operationId: started.id },
				{ client_command_id: "stop_long_job", payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
			expect(stopped).toMatchObject({ http_status: 200 });
			// The page shows whose command it was and that the user stopped it; the notice still goes to the owner.
			const listed = await readSessionProcesses(context, 10);
			expect(listed).toMatchObject({ status: "ok", processes: [{ state: "stopped", owner: { kind: "teammate" }, stopped_by: { kind: "user" } }] });
			expect(await queue("release")).toMatchObject({ body: { status: "completed" } });
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the notice Turn", 15_000);
		} finally {
			await stop(context);
		}
		expect(adapter.requests.some((info) => isNotice(info) && text(info.request).includes("Its end after the stop was confirmed."))).toBe(true);
		expect(deliveries(db)).toHaveLength(1);
	});

	it("holds a Session-close Teammate command until that Teammate receives a real opening", async () => {
		let db = await openTempSessionDb();
		prepareSessionRuntimeStartup(db, CLOCK_START);
		const adapter = new RoleAdapter(db, async (info) => (info.call === 1 ? { toolCalls: [notifyShell("closing_job", "sh -c 'sleep 30'")] } : { text: "started" }));
		let context = await appContext(db, adapter, "session-close");
		try {
			const conversationId = ensureTeammateConversation(db, { teammate_id: "reviewer", created_at: CLOCK_START }).conversation_id;
			expect((await handleAppServerHttpMutationRequest(context, { method: "POST", path: `/sessions/${context.sessionId}/conversations/${conversationId}/agent-messages`,
				body: JSON.stringify({ client_command_id: "close_teammate_chat", payload: { message: "CHAT-CLOSE" } }) })).statusCode).toBe(200);
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			expect(countNoticeSources(db)).toBe(1);
			beginSessionRuntimeClose(db, "2030-01-02T00:00:00.000Z");
			shutdownProductSessionExecutionWaiters(context);
			await cleanupSessionShellProcesses(context);
			await stop(context);
			completeSessionRuntimeClose(db, "2030-01-02T00:01:00.000Z");
			db = await reopenTempSessionDb(db);
			prepareSessionRuntimeStartup(db, "2030-01-03T00:00:00.000Z");
			recoverSessionStartup({ db, now: () => "2030-01-03T00:00:00.000Z" });
			const next = new RoleAdapter(db, async () => ({ text: "Read the old job's end." }));
			context = await appContext(db, next, "session-reopened", "2030-01-03T00:00:00.000Z");
			expect(deliverTeammateRuntimeNotices(db)).toEqual([]);
			expect(teammateTurns(db)).toHaveLength(1);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			expect(next.requests).toHaveLength(0);
			expect((await handleAppServerHttpMutationRequest(context, { method: "POST", path: `/sessions/${context.sessionId}/conversations/${conversationId}/agent-messages`,
				body: JSON.stringify({ client_command_id: "open_teammate_chat", payload: { message: "CHAT-OPEN" } }) })).statusCode).toBe(200);
			await until(() => teammateTurns(db).length === 2 && teammateTurns(db)[1]!.status === "completed", "the real Teammate opening");
			expect(next.requests).toHaveLength(1);
			expect(deliveries(db)).toHaveLength(1);
			expect(deliverTeammateRuntimeNotices(db)).toEqual([]);
		} finally { await stop(context); }
	});

	it("is refused while a Flow runs, with the reason and the way on, and records no source", async () => {
		const db = await openTempSessionDb();
		const adapter = new RoleAdapter(db, async (info) => (info.call === 1 ? { toolCalls: [notifyShell("flow_job", "echo no")] } : { text: "ok" }));
		const context = await appContext(db, adapter, "flow");
		try {
			const graph = createGraphFixtureBuilder().start("start").end("end").edge("start_end", "start", "end").build();
			createGraphWithSnapshot(db, { graph_id: "graph_flow", graph_snapshot_id: "snapshot_flow", graph_json: graphSnapshotDocument(graph) });
			createFlowRun(db, { flow_run_id: "flow_open", graph_snapshot_id: "snapshot_flow", created_at: CLOCK_START });
			markFlowRunRunning(db, "flow_open", CLOCK_START);
			chat(db, context, "CHAT-FLOW");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			const refused = adapter.requests.find((info) => info.input === "CHAT-FLOW" && info.call === 2)!;
			expect(text(refused.request)).toContain("not available while a Flow is running");
			expect(countNoticeSources(db)).toBe(0);
			expect(count(db, "shell_processes")).toBe(0);
		} finally {
			await stop(context);
		}
	});

	it("hands the same Shell definition to Captain and to a Teammate", async () => {
		const db = await openTempSessionDb();
		const adapter = new RoleAdapter(db, async () => ({ text: "ok" }));
		const context = await appContext(db, adapter, "definition");
		try {
			chat(db, context, "CHAT-DEFINITION");
			await until(() => teammateTurns(db).length === 1 && teammateTurns(db)[0]!.status === "completed", "the chat Turn");
			await submitCaptain(context, "definition", "CAPTAIN-DEFINITION");
		} finally {
			await stop(context);
		}
		const definitionOf = (role: Role) => {
			const request = adapter.requests.find((info) => info.role === role)!.request;
			const tools = request.tools?.filter((tool) => tool.id === "tool:shell.exec") ?? [];
			expect(tools).toHaveLength(1);
			return JSON.stringify({ description: tools[0]!.description, input_schema: tools[0]!.input_schema });
		};
		expect(definitionOf("captain")).toBe(definitionOf("reviewer"));
		expect(definitionOf("reviewer")).not.toContain("notify_on_exit");
	});
});
