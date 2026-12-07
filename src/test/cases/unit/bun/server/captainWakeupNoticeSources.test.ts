import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { deliverCaptainRuntimeNoticesAndKick } from "../../../../../server/captain/captainRuntimeNotices";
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
	deliverCaptainRuntimeNoticeAsCaptainInput,
	readUndeliveredRuntimeNoticesForQueueSync,
	type SessionDbHandle,
} from "../../../../../storage";
import { createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";

// Shell commands and reminders are two kinds of source of the same Captain runtime notices. They share
// the delivery owner, the two triggers, the batching and the rules; these tests use real Roots, real Shell commands and a real
// database that is first brought back to schema 11.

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
const shell = (id: string, command: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, mode: "background" } });
const schedule = (id: string, delaySeconds: number, note: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: delaySeconds, note } });

async function until(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function movableClock(startIso: string) {
	let offset = 0;
	let ticks = 0;
	return { now: () => new Date(Date.parse(startIso) + offset + ++ticks).toISOString(), advance: (ms: number) => { offset += ms; } };
}
type Clock = ReturnType<typeof movableClock>;

async function captainContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string, clock: Clock) {
	await ensureCaptainSessionFacts(db, undefined, () => clock.now());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-reminder-sources-${suffix}`),
		now: () => clock.now(),
		model: { provider_id: "fake", model_id: `captain-reminder-sources-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `captain-reminder-sources-${suffix}` },
		modelAdapters: [adapter],
	});
}
type Context = Awaited<ReturnType<typeof captainContext>>;

function submit(context: Context, id: string, message: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: `client_${id}`,
		payload: { message_text: message, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

const captainTurns = (db: SessionDbHandle) => db.sqlite.prepare("SELECT turn_id, status, input_item_id FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal")
	.all() as Array<{ turn_id: string; status: string; input_item_id: string }>;
const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const deliveries = (db: SessionDbHandle) => db.sqlite.prepare("SELECT notice_id, item_id FROM captain_runtime_notice_deliveries ORDER BY notice_id")
	.all() as Array<{ notice_id: string; item_id: string }>;

/** Shell commands that end only when the test creates a barrier file, so no sleeping decides their order. */
function barrierJobs(labels: string[]): { calls: ModelToolCall[]; release: () => void; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "reminder-barrier-"));
	const script = join(dir, "job.cjs");
	const barrier = join(dir, "go");
	writeFileSync(script, "const fs=require('fs');const [,, barrier, label]=process.argv;const t=setInterval(()=>{if(fs.existsSync(barrier)){clearInterval(t);console.log(label);}else if(!fs.existsSync(require('path').dirname(barrier)))process.exit(0);},20);\n");
	return {
		calls: labels.map((label, index) => shell(`job_${index}`, `node ${script} ${barrier} ${label}`)),
		release: () => writeFileSync(barrier, "go"),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}
const shellsEnded = (db: SessionDbHandle, n: number) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM shell_processes process JOIN operations op ON op.operation_id=process.process_ref
	WHERE op.operation_status='finished'`).get() as { n: number }).n === n;

describe("reminders and Shell commands as sources of one Captain runtime notice", () => {
	it("hands two ended Shell commands and a fired reminder to Captain as ONE input, one delivery row each, and rolls the whole batch back on a fault", async () => {
		const db = await openTempSessionDb();
		const clock = movableClock(new Date().toISOString());
		const jobs = barrierJobs(["MERGED-SHELL-ONE", "MERGED-SHELL-TWO"]);
		let open!: () => void;
		const held = new Promise<void>((resolve) => { open = resolve; });
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: [...jobs.calls, schedule("set_reminder", 60, "merged reminder")] };
			if (captainCall === 2) { await held; return { text: "Turn over." }; }
			return { text: "Read all three." };
		});
		const context = await captainContext(db, adapter, "merged", clock);
		try {
			const turn = submit(context, "merged", "CAPTAIN-MERGED");
			await until(() => countNoticeSources(db) === 3, "the three sources");
			jobs.release();
			await until(() => shellsEnded(db, 2), "the two commands to end");
			clock.advance(61_000);
			expect(checkCaptainReminders(context)).toHaveLength(1);
			// Captain's Turn still runs (held): nothing was handed over, and the reminder is not queued behind its own Turn.
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			db.sqlite.exec(`CREATE TRIGGER fail_third_delivery BEFORE INSERT ON captain_runtime_notice_deliveries
				WHEN (SELECT COUNT(*) FROM captain_runtime_notice_deliveries) = 2 BEGIN SELECT RAISE(ABORT, 'injected delivery fault'); END`);
			open();
			expect((await turn).body).toMatchObject({ status: "completed" });
			await new Promise((resolve) => setTimeout(resolve, 500));
			// The whole batch rolled back: no Command, no delivery, no new Turn.
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_batch_%'").get()).toEqual({ n: 0 });
			expect(count(db, "captain_runtime_notice_deliveries")).toBe(0);
			expect(captainTurns(db)).toHaveLength(1);
			// The scan sees all three, of both kinds, oldest first: the two commands ended before the reminder fired.
			expect(readUndeliveredRuntimeNoticesForQueueSync(db, "captain").map((notice) => notice.source_kind)).toEqual(["shell_exit", "shell_exit", "reminder"]);
			const itemsBefore = count(db, "conversation_items");
			db.sqlite.exec("DROP TRIGGER fail_third_delivery");
			deliverCaptainRuntimeNoticesAndKick(context);
			expect(count(db, "conversation_items")).toBe(itemsBefore + 1);
			const rows = deliveries(db);
			expect(rows).toHaveLength(3);
			expect(new Set(rows.map((row) => row.item_id)).size).toBe(1);
			expect(readUndeliveredRuntimeNoticesForQueueSync(db, "captain")).toEqual([]);
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the one notice Turn");
			const noticeRequest = adapter.captainRequests.find((request) => text(request).includes("merged reminder") && text(request).includes("MERGED-SHELL-TWO") && text(request).includes("[Runtime notice"));
			expect(noticeRequest).toBeDefined();
			const body = text(noticeRequest!);
			// One Item with the three sections, the commands first.
			expect(body.indexOf("MERGED-SHELL-ONE")).toBeLessThan(body.indexOf("MERGED-SHELL-TWO"));
			expect(body.lastIndexOf("MERGED-SHELL-TWO")).toBeLessThan(body.lastIndexOf("[Runtime notice, not a user message] Reminder"));
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE client_command_id LIKE 'captain_runtime_notice_batch_%'").get()).toEqual({ n: 1 });
		} finally {
			open();
			jobs.release();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			jobs.cleanup();
		}
	});
});
