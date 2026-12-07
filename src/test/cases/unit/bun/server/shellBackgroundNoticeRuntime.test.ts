import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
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
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import type { SessionDbHandle } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// A call that writes the background mode as "background" is a background call end to end: the real tool accepts it, the recorded
// call says "background" with nothing added, and the exit notice reaches Captain. Real Captain, real Shell, fake model. The context clock is in the past, as in the
// sibling tests, because the runtime stamps some rows with the real clock.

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

const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:shell.exec",
	arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});
const text = (request: ModelRequest) => request.input.map((item) => item.text ?? "").join("\n");

async function until(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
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
		ids: createDeterministicIdSource(`captain-shell-bg-notice-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: `captain-shell-bg-notice-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `captain-shell-bg-notice-${suffix}` },
		modelAdapters: [adapter],
	});
}

const count = (db: SessionDbHandle, table: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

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


describe("shell.exec with mode background", () => {
	it("starts a real background command, records it as written, and notifies Captain once", async () => {
		const db = await openTempSessionDb();
		const adapter = new CaptainAdapter(async (ignoredRequest, captainCall) => {
			if (captainCall === 1) return { toolCalls: [shell("start_job", "sh -c 'sleep 0.3; echo ALIAS-RESULT-$((40+2))'", { mode: "background" })] };
			if (captainCall === 2) return { text: "The job runs on its own." };
			return { text: "Noted the job." };
		});
		const context = await captainContext(db, adapter, "notice");
		try {
			expect((await submit(context, "alias", "CAPTAIN-ALIAS")).body).toMatchObject({ status: "completed" });
			// The call returned at once with a process, not a foreground result, and was accepted as a background call.
			expect(captainTurns(db)[0]!.status).toBe("completed");
			expect(count(db, "shell_processes")).toBe(1);
			const recorded = db.sqlite.prepare("SELECT json_extract(json_body, '$.arguments_json') AS args FROM conversation_items WHERE item_kind='tool_call'").get() as { args: string };
			expect(JSON.parse(recorded.args)).toEqual({ command: "sh -c 'sleep 0.3; echo ALIAS-RESULT-$((40+2))'", mode: "background" });
			const process = db.sqlite.prepare("SELECT process_ref, origin_tool_invocation_id FROM shell_processes").get() as {process_ref:string;origin_tool_invocation_id:string};
			const projected = async () => {
				const page = await readConversationPage(context,"conversation_captain");
				return page?.status === "ok" ? page.recent_turns.flatMap(turn=>turn.items).find(item=>item.item_kind==="tool_result" && item.tool?.tool_id==="tool:shell.exec")?.tool : undefined;
			};
			expect(await projected()).toMatchObject({background_process:{process_ref:process.process_ref,operation_id:process.origin_tool_invocation_id}});
			await until(() => captainTurns(db).length === 2 && captainTurns(db)[1]!.status === "completed", "the notice Turn");
			expect(await projected()).toMatchObject({background_process:{process_ref:process.process_ref,operation_id:process.origin_tool_invocation_id}});
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		expect(adapter.captainRequests.some((request) => text(request).includes("ALIAS-RESULT-42"))).toBe(true);
		expect(count(db, "captain_runtime_notice_deliveries")).toBe(1);
	});
});
