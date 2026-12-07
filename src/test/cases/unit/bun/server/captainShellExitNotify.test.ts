import { beginSessionRuntimeClose, completeSessionRuntimeClose, prepareSessionRuntimeStartup, recoverSessionStartup } from "../../../../../storage";
import { shutdownProductSessionExecutionWaiters } from "../../../../../server/bootstrap/start";
import { reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readConversationPage,
} from "../../../../../server";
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
import { captainShellExitNoticeId } from "../../../../../core";
import { deliverCaptainRuntimeNotices } from "../../../../../execution";
import { cleanupSessionShellProcesses, postShellProcessStopRoute } from "../../../../../server/operations/operationShell";
import { deliverCaptainRuntimeNoticeAsCaptainInput, deliverNoticeSourcesAsInputBatch, readCommandQueueStateSync, type SessionDbHandle } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";

// Captain starts a background Shell command and goes on; when the command ends
// the end reaches Captain once, as a runtime notice. These tests run a real Captain, a real Shell and a fake model.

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
const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:shell.exec",
	arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});

async function until(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function captainContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string, clockStart = "2026-10-29T00:00:00.000Z") {
	const clock = createDeterministicClock({ now: clockStart, step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-shell-notify-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: `captain-shell-notify-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `captain-shell-notify-${suffix}` },
		modelAdapters: [adapter],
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

function captainTurns(db: SessionDbHandle): Array<{ turn_id: string; status: string; input_item_id: string }> {
	return db.sqlite.prepare("SELECT turn_id, status, input_item_id FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal")
		.all() as Array<{ turn_id: string; status: string; input_item_id: string }>;
}

const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("a Captain background command is always told", () => {
	it.each([
		["mode background", { mode: "background" }],
	])("starts a notice Turn when it ends after the Captain Turn: %s", async (label, extra) => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: [shell("start_job", "sh -c 'sleep 0.3; echo AUTO-RESULT-$((40+2))'", extra)] };
			return { text: captainCall === 2 ? "The job runs on its own." : "Noted the job." };
		});
		const context = await captainContext(db, adapter, `auto-${label.length}`);
		try {
			expect((await submit(context, "auto", "CAPTAIN-AUTO")).body).toMatchObject({ status: "completed" });
			expect(countNoticeSources(db)).toBe(1);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn", 15_000);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(adapter.captainRequests.some((request) => text(request).includes("AUTO-RESULT-42"))).toBe(true);
		expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
	});

	it("does not tell Captain about a foreground command that was never moved to the background", async () => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) =>
			captainCall === 1 ? { toolCalls: [shell("fg_job", "echo FG-RESULT", { mode: "foreground" })] } : { text: "Done." });
		const context = await captainContext(db, adapter, "foreground-flag");
		try {
			expect((await submit(context, "fg", "CAPTAIN-FG")).body).toMatchObject({ status: "completed" });
			expect(countNoticeSources(db)).toBe(0);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});
});

describe("a background shell.exec from Captain", () => {
	it("starts one notice Turn when the command ends after the Captain Turn ended, and never a second", async () => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: [shell("start_job", "sh -c 'sleep 0.4; echo JOB-RESULT-$((40+2)); exit 3'", { mode: "background" })] };
			if (captainCall === 2) return { text: "The job runs on its own." };
			return { text: "Noted the job." };
		});
		const context = await captainContext(db, adapter, "after-turn");
		try {
			expect((await submit(context, "after_turn", "CAPTAIN-AFTER-TURN")).body).toMatchObject({ status: "completed" });
			// The Turn ended without waiting for the command.
			expect(captainTurns(db).map((turn) => turn.status)).toEqual(["completed"]);
			expect(countNoticeSources(db)).toBe(1);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn", 15_000);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const noticeRequest = adapter.captainRequests.find((request) => text(request).includes("JOB-RESULT-42"));
		expect(noticeRequest).toBeDefined();
		const noticeText = text(noticeRequest!);
		expect(noticeText).toContain("[Runtime notice, not a user message]");
		expect(noticeText).toContain("exit code 3");
		const [, noticeTurn] = captainTurns(db);
		const deliveries = db.sqlite.prepare("SELECT notice_id, item_id FROM captain_runtime_notice_deliveries").all() as Array<{ notice_id: string; item_id: string }>;
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]!.item_id).toBe(noticeTurn!.input_item_id);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id=?").get(`captain_runtime_notice_${deliveries[0]!.notice_id}`)).toEqual({ n: 1 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(captainTurns(db)).toHaveLength(2);
		// Codex review AB-P1-5: the page shows it as a runtime notice linked to its process, not as the user's message.
		const page = JSON.stringify(await readConversationPage(context, "conversation_captain"));
		expect(page).toContain(`"kind":"runtime_notice","commands":[{"notice_id":"${deliveries[0]!.notice_id}"`);
		expect(page).toContain(`"process_ref":"process_`);
		const projected = await readConversationPage(context, "conversation_captain");
		if (projected?.status !== "ok") throw new Error("Captain notice page unavailable");
		const source = projected.recent_turns.flatMap(turn => [turn.input_item, ...turn.items])
			.find(item => item?.runtime_notice?.kind === "runtime_notice")?.runtime_notice;
		if (source?.kind !== "runtime_notice") throw new Error("Command notice unavailable");
		expect(source.commands[0]).toMatchObject({ command: expect.stringContaining("JOB-RESULT-"), outcome: "failure" });
	});

	it("hands the end to the same Turn before its next request when the Turn is still running", async () => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: [shell("start_job", "sh -c 'sleep 0.2; echo INLINE-RESULT-$((3+4))'", { mode: "background" })] };
			// A foreground wait long enough for the job to end while this Turn is still open.
			if (captainCall === 2) return { toolCalls: [shell("wait_a_while", "sleep 1.2")] };
			return { text: "Done." };
		});
		const context = await captainContext(db, adapter, "inline");
		try {
			expect((await submit(context, "inline", "CAPTAIN-INLINE")).body).toMatchObject({ status: "completed" });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		// One Turn only: the notice did not start another one.
		expect(captainTurns(db)).toHaveLength(1);
		const last = adapter.captainRequests.at(-1)!;
		expect(text(last)).toContain("[Runtime notice, not a user message]");
		expect(text(last)).toContain("INLINE-RESULT-7");
		expect(text(adapter.captainRequests[1]!)).not.toContain("[Runtime notice, not a user message]");
		expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
		expect(db.sqlite.prepare("SELECT item.item_kind FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id").get())
			.toEqual({ item_kind: "system" });
		expect(JSON.stringify(await readConversationPage(context, "conversation_captain"))).toContain('"kind":"runtime_notice"');
	});

	it("records the source and tells Captain without any flag", async () => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) =>
			captainCall === 1 ? { toolCalls: [shell("quiet_job", "sh -c 'sleep 0.1'", { mode: "background" })] } : { text: "Started." });
		const context = await captainContext(db, adapter, "quiet");
		try {
			expect((await submit(context, "quiet", "CAPTAIN-QUIET")).body).toMatchObject({ status: "completed" });
			expect(countNoticeSources(db)).toBe(1);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn", 15_000);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
	});
	// Codex review AB-P1-4: every writer that ends the command hands the notice over, not only the process closing by itself.
	it("tells Captain when the command is stopped on the page, after Captain's Turn ended", async () => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) =>
			captainCall === 1 ? { toolCalls: [shell("long_job", "sh -c 'sleep 30'", { mode: "background" })] } : { text: `Reply ${captainCall}.` });
		const context = await captainContext(db, adapter, "stopped");
		try {
			expect((await submit(context, "stopped", "CAPTAIN-STOPPED")).body).toMatchObject({ status: "completed" });
			const queue = (action: "hold" | "release") => postQueueManagementRoute(context, { sessionId: db.session.session_id, action }, {
				client_command_id: action, payload: { queue_scope: "conversation:conversation_captain",
					expected_snapshot_event_seq: readCommandQueueStateSync(db, "conversation:conversation_captain").snapshot_event_seq,
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			expect(await queue("hold")).toMatchObject({ body: { status: "completed" } });
			const started = db.sqlite.prepare("SELECT origin_tool_invocation_id AS id FROM shell_processes").get() as { id: string };
			const stop = await postShellProcessStopRoute(context, { sessionId: db.session.session_id, operationId: started.id },
				{ client_command_id: "stop_long_job", payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
			expect(stop).toMatchObject({ http_status: 200 });
			expect(await queue("release")).toMatchObject({ body: { status: "completed" } });
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn", 15_000);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const noticeRequest = adapter.captainRequests.find((request) => text(request).includes("Its end after the stop was confirmed."));
		expect(noticeRequest).toBeDefined();
		expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
	});

	// plan-4 §2: closing creates owed history, reopening holds it until user input.
	it("holds the end of a Session-close command until the next real Captain opening and reports it once", async () => {
		let db = await openTempSessionDb();
		prepareSessionRuntimeStartup(db, "2026-10-29T00:00:00.000Z");
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) =>
			captainCall === 1 ? { toolCalls: [shell("closing_job", "sh -c 'sleep 30'", { mode: "background" })] } : { text: `Reply ${captainCall}.` });
		let context = await captainContext(db, adapter, "session-close");
		try {
			expect((await submit(context, "session_close", "CAPTAIN-SESSION-CLOSE")).body).toMatchObject({ status: "completed" });
			beginSessionRuntimeClose(db, "2026-10-29T01:00:00.000Z");
			shutdownProductSessionExecutionWaiters(context);
			await cleanupSessionShellProcesses(context);
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			completeSessionRuntimeClose(db, "2026-10-29T01:01:00.000Z");
			db = await reopenTempSessionDb(db);
			prepareSessionRuntimeStartup(db, "2026-10-30T00:00:00.000Z");
			recoverSessionStartup({ db, now: () => "2026-10-30T00:00:00.000Z" });
			context = await captainContext(db, adapter, "session-reopened", "2026-10-30T00:00:00.000Z");
			expect(captainTurns(db)).toHaveLength(1);
			expect(deliverCaptainRuntimeNotices(db)).toEqual([]);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			const origin = db.sqlite.prepare("SELECT origin_tool_invocation_id AS id FROM shell_processes").get() as { id: string };
			const noticeId = captainShellExitNoticeId(origin.id);
			// The owner rechecks the actual reopen gate inside the transaction.
			expect(deliverCaptainRuntimeNoticeAsCaptainInput(db, { notice_id: noticeId, conversation_id: "conversation_captain", render: () => "forced" })).toEqual({ kind: "held" });
			expect(deliverNoticeSourcesAsInputBatch(db, { conversation_id: "conversation_captain", sources: [{ kind: "runtime_notice", id: noticeId }], label_sources: true, render: () => "forced" })).toEqual({ kind: "held" });
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			expect((await submit(context, "open_after_close", "Read the old job's end.")).body).toMatchObject({ status: "completed" });
			expect(captainTurns(db)).toHaveLength(2);
			expect(db.sqlite.prepare("SELECT notice_id FROM captain_runtime_notice_deliveries").all()).toEqual([{ notice_id: noticeId }]);
			const commandsBefore = count(db, "commands"), itemsBefore = count(db, "conversation_items");
			expect(() => deliverNoticeSourcesAsInputBatch(db, { conversation_id: "conversation_captain", sources: [noticeId, "notice_not_here"].map(id => ({ kind: "runtime_notice" as const, id })), label_sources: true, render: () => "forced" })).toThrow(/captain_runtime_notice_unknown/);
			expect(count(db, "commands")).toBe(commandsBefore);
			expect(count(db, "conversation_items")).toBe(itemsBefore);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
			expect(deliverCaptainRuntimeNotices(db)).toEqual([]);
		} finally { await context.agentRuntime?.stop({ timeoutMs: 5_000 }); }
	});

	// Codex review AB-P1-2: several commands that ended while Captain's Turn was still running reach Captain as one input.
	// Three real commands that end only when the test creates a barrier file (no sleeps decide the order).
	function barrierJobs(): { dir: string; barrier: string; calls: ModelToolCall[]; release: () => void; cleanup: () => void } {
		const dir = mkdtempSync(join(tmpdir(), "notify-barrier-"));
		const script = join(dir, "job.cjs");
		const barrier = join(dir, "go");
		writeFileSync(script, "const fs=require('fs');const [,, barrier, label]=process.argv;const t=setInterval(()=>{if(fs.existsSync(barrier)){clearInterval(t);console.log(label);}else if(!fs.existsSync(require('path').dirname(barrier)))process.exit(0);},20);\n");
		const calls = ["one", "two", "three"].map((name, index) => shell(`job_${name}`, `node ${script} ${barrier} BATCH-${name}-${index + 10}`, { mode: "background" }));
		return { dir, barrier, calls, release: () => writeFileSync(barrier, "go"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
	}
	const threeEnded = (db: SessionDbHandle) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM shell_processes process JOIN operations op ON op.operation_id=process.process_ref
		WHERE op.operation_status='finished'`).get() as { n: number }).n === 3;

	it("hands several ended commands to Captain as one input, with a delivery row for each", async () => {
		const db = await openTempSessionDb();
		const jobs = barrierJobs();
		let open!: () => void;
		const held = new Promise<void>((resolve) => { open = resolve; });
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: jobs.calls };
			if (captainCall === 2) { await held; return { text: "Turn over." }; }
			return { text: "Noted the three." };
		});
		const context = await captainContext(db, adapter, "batch");
		try {
			const turn = submit(context, "batch", "CAPTAIN-BATCH");
			await until(() => countNoticeSources(db) === 3, "the three subscriptions");
			jobs.release();
			await until(() => threeEnded(db), "the three commands to end");
			// Captain's Turn still runs (held): nothing was handed over yet.
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			open();
			expect((await turn).body).toMatchObject({ status: "completed" });
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the one notice Turn", 15_000);
		} finally {
			open();
			jobs.release();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			jobs.cleanup();
		}
		expect(captainTurns(db)).toHaveLength(2);
		const rows = db.sqlite.prepare("SELECT notice_id, item_id FROM captain_runtime_notice_deliveries").all() as Array<{ notice_id: string; item_id: string }>;
		expect(rows).toHaveLength(3);
		expect(new Set(rows.map((row) => row.item_id)).size).toBe(1);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_batch_%'").get()).toEqual({ n: 1 });
		const noticeRequest = adapter.captainRequests.find((request) => text(request).includes("BATCH-three-12"));
		expect(noticeRequest).toBeDefined();
		for (const name of ["BATCH-one-10", "BATCH-two-11", "BATCH-three-12"]) expect(text(noticeRequest!)).toContain(name);
	});

	// Codex AB-P1-3: a failure after the batch was accepted (the third delivery row) leaves no Command, Item or delivery behind.
	it("rolls a whole batch back when the last delivery cannot be written, then delivers it once", async () => {
		const db = await openTempSessionDb();
		const jobs = barrierJobs();
		let open!: () => void;
		const held = new Promise<void>((resolve) => { open = resolve; });
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: jobs.calls };
			if (captainCall === 2) { await held; return { text: "Turn over." }; }
			return { text: "Noted the three." };
		});
		const context = await captainContext(db, adapter, "batch-rollback");
		try {
			const turn = submit(context, "batch_rollback", "CAPTAIN-BATCH-ROLLBACK");
			await until(() => countNoticeSources(db) === 3, "the three subscriptions");
			jobs.release();
			await until(() => threeEnded(db), "the three commands to end");
			// A controlled write fault on the third delivery row, inside the accepting transaction.
			db.sqlite.exec(`CREATE TRIGGER fail_third_delivery BEFORE INSERT ON captain_runtime_notice_deliveries
				WHEN (SELECT COUNT(*) FROM captain_runtime_notice_deliveries) = 2 BEGIN SELECT RAISE(ABORT, 'injected delivery fault'); END`);
			// Captain's Turn ends: the automatic hand-over runs once into the fault and rolls back.
			open();
			expect((await turn).body).toMatchObject({ status: "completed" });
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_batch_%'").get()).toEqual({ n: 0 });
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			expect(captainTurns(db)).toHaveLength(1);
			const itemsBefore = count(db, "conversation_items");
			db.sqlite.exec("DROP TRIGGER fail_third_delivery");
			// All three are still owed and go out once, as one input.
			expect(deliverCaptainRuntimeNotices(db)).toEqual(["conversation_captain"]);
			expect(count(db, "conversation_items")).toBe(itemsBefore + 1);
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(3);
			expect(new Set((db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries").all() as Array<{ item_id: string }>).map((row) => row.item_id)).size).toBe(1);
			expect(deliverCaptainRuntimeNotices(db)).toEqual([]);
		} finally {
			open();
			jobs.release();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			jobs.cleanup();
		}
	});
});
