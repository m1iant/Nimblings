import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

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
import { deliverCaptainRuntimeNotices } from "../../../../../execution";
import { cleanupSessionShellProcesses, postShellProcessStopRoute } from "../../../../../server/operations/operationShell";
import { deliverCaptainRuntimeNoticeAsCaptainInput, type SessionDbHandle } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// The ids of runtime notices are reserved. (Waking a foreground graph.run is covered by
// captain-graph-wait-wake.test.ts.)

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

async function captainContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string) {
	const clock = createDeterministicClock({ now: "2026-10-29T00:00:00.000Z", step_ms: 1 });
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

function barrierJob(label: string): { dir: string; barrier: string; command: string; release: () => void; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "wait-wake-"));
	const script = join(dir, "job.cjs");
	const barrier = join(dir, "go");
	writeFileSync(script, "const fs=require('fs');const [,, barrier, label]=process.argv;const t=setInterval(()=>{if(fs.existsSync(barrier)){clearInterval(t);console.log(label);}else if(!fs.existsSync(require('path').dirname(barrier)))process.exit(0);},20);\n");
	return { dir, barrier, command: `node ${script} ${barrier} ${label}`, release: () => writeFileSync(barrier, "go"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("runtime notice ids are reserved", () => {
	// Codex C23-P2-1: the runtime's notice ids are reserved, so a user message can never be taken for a notice.
	it("refuses a user message that uses an id reserved for runtime notices", async () => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async () => ({ text: "Noted." }));
		const context = await captainContext(db, adapter, "reserved-id");
		try {
			for (const prefix of ["agent_spawn_notice_", "captain_runtime_notice_", "captain_flow_terminal_"]) {
				const reply = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
					client_command_id: `${prefix}from_a_user`,
					payload: { message_text: "I am not a notice", conversation_id: "conversation_captain",
						requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
				});
				expect(reply.http_status).toBe(400);
				expect(JSON.stringify(reply.body)).toContain("reserved_client_command_id");
			}
			expect(count(db, "commands")).toBe(0);
			// The ids of the earlier Flow attention and failure notices are not reserved any more: nothing writes them.
			for (const prefix of ["captain_flow_attention_", "captain_flow_failure_"]) {
				const reply = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
					client_command_id: `${prefix}from_a_user`,
					payload: { message_text: "an ordinary message", conversation_id: "conversation_captain",
						requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
				});
				expect(reply.http_status).not.toBe(400);
			}
			expect((await submit(context, "ordinary", "an ordinary message")).body).toMatchObject({ status: "completed" });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});
});
