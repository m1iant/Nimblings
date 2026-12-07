import { describe, expect, it } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import { toolCatalogSpecsFromInvocationService } from "../../../../../turnLoop/aiNodeTurnRunner";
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
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { countNoticeSources } from "../../../../support/fixtures/storage/noticeSourceCount";
import { testTime } from "../../../../support/common/testTime";

// Every executor lists the same tool:captain.reminder_set. A call from a Teammate
// outside a graph node sets a reminder like Captain's; a call from a Nimbling is refused when it is made, without creating a reminder, a
// notice source or a timer.

const REMINDER = "tool:captain.reminder_set";
type Round = { text: string } | { toolCalls: ModelToolCall[] };
type Seen = { who: "captain" | "teammate" | "nimbling"; request: ModelRequest };

class RoutingAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly delegate = new FakeProviderAdapter();
	readonly seen: Seen[] = [];
	capabilities(selection: ModelProviderRef): ModelCapabilities { return this.delegate.capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const seen = input.request.input.map((item) => item.text ?? "").join("\n");
		const who = input.request.provenance?.actor_id === "actor_captain" ? "captain" : seen.includes("NIMBLING-TASK") ? "nimbling" : "teammate";
		this.seen.push({ who, request: structuredClone(input.request) });
		const round = this.respond(who, seen);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
	private respond(who: Seen["who"], seen: string): Round {
		if (who === "captain") {
			if (seen.includes("Child result")) return { text: "Both done." };
			if (this.seen.filter((entry) => entry.who === "captain").length === 1) return { toolCalls: [
				{ tool_call_id: "spawn_teammate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "TEAMMATE-TASK", target: { kind: "teammate", teammate_id: "reviewer" } } },
				{ tool_call_id: "spawn_nimbling", tool_id: "tool:agent.spawn", arguments_json: { prompt: "NIMBLING-TASK", target: { kind: "new" } } },
			] };
			return { text: "Both done." };
		}
		const mine = this.seen.filter((entry) => entry.who === who).length;
		if (mine === 1) return { toolCalls: [{ tool_call_id: `wake_${who}`, tool_id: REMINDER, arguments_json: { delay_seconds: 60, note: `from ${who}` } }] };
		return { text: `Child result of ${who}.` };
	}
}

describe("tool:captain.reminder_set for every executor", () => {
	it("is listed identically to Captain, a Teammate and a Nimbling; a Teammate's call sets a reminder of its own conversation and a Nimbling's call is refused without side effects", async () => {
		const db = await openTempSessionDb();
		const clock = createDeterministicClock({ now: "2026-11-07T00:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const adapter = new RoutingAdapter();
		const context = await createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id, projectRoot: db.session.project_root, db,
			ids: createDeterministicIdSource("captain-reminder-executors"), now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "reminder-executors" }, graphGeneratorModel: { provider_id: "fake", model_id: "reminder-executors" },
			modelAdapters: [adapter], shellRuntime: "disabled",
			teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
		});
		try {
			const result = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
				client_command_id: "client_executors",
				payload: { message_text: "Start both.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			expect(result.body).toMatchObject({ status: "completed" });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const nimblingRefusal = adapter.seen.filter(entry => entry.who === "nimbling").flatMap(entry => entry.request.input).find(item => item.tool_result?.toolCallId === "wake_nimbling")!.tool_result!;
		expect(nimblingRefusal.modelText).toContain("reminder_named_agent_only");
		expect(nimblingRefusal.modelText).toContain("Only a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node) can set a reminder. A graph node or a Nimbling cannot: finish your work and report; whoever started you reads your result.");
		const listed = (who: Seen["who"]) => adapter.seen.filter((entry) => entry.who === who).map((entry) => entry.request.tools?.find((tool) => tool.id === REMINDER));
		const captain = listed("captain")[0];
		expect(captain).toBeDefined();
		for (const who of ["teammate", "nimbling"] as const) {
			expect(adapter.seen.some((entry) => entry.who === who)).toBe(true);
			for (const entry of listed(who)) expect(entry).toEqual(captain);
		}
		// The AINode catalog is built from the same invocation service specs: the same entry.
		const catalog = toolCatalogSpecsFromInvocationService(context.toolInvocationService!.listSpecs());
		const inCatalog = catalog.find((tool) => tool.id === REMINDER)!;
		expect(inCatalog).toBeDefined();
		expect(inCatalog.description).toBe(captain!.description);
		expect(JSON.stringify(inCatalog.input_schema)).toBe(JSON.stringify((captain as { input_schema?: unknown }).input_schema ?? inCatalog.input_schema));
		// Both children really called it: the Teammate's call was accepted for its own conversation, the Nimbling's was refused correctably.
		const results = db.sqlite.prepare(`SELECT item.json_body, caller_actor.actor_kind AS actor_kind FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns caller ON caller.turn_id=call.turn_id JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
			WHERE tool.tool_id=?`).all(REMINDER) as Array<{ json_body: string; actor_kind: string }>;
		expect(results.map((row) => row.actor_kind).sort()).toEqual(["nimbling", "teammate"]);
		for (const row of results) {
			if (row.actor_kind === "teammate") expect(JSON.parse(row.json_body)).toMatchObject({ ok: true });
			else expect(JSON.parse(row.json_body)).toMatchObject({ ok: false, error: { code: "reminder_named_agent_only", message: "Only a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node) can set a reminder. A graph node or a Nimbling cannot: finish your work and report; whoever started you reads your result.", retryable: false } });
		}
		const owner = db.sqlite.prepare(`SELECT conversation.owner_actor_id, actor.actor_kind FROM reminders reminder JOIN conversations conversation ON conversation.conversation_id=reminder.conversation_id
			JOIN actors actor ON actor.actor_id=conversation.owner_actor_id`).all() as Array<{ owner_actor_id: string; actor_kind: string }>;
		expect(owner.map((row) => row.actor_kind)).toEqual(["teammate"]);
		expect(countNoticeSources(db)).toBe(1);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders WHERE outcome IS NOT NULL").get()).toEqual({ n: 0 });
	}, testTime(30_000));
});
