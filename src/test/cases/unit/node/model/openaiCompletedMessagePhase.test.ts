import { describe, expect, it } from "vitest";
import { HttpModelProviderAdapter, type ModelRequest, type ModelStreamEvent } from "../../../../../model";

async function completedMessageEvents(phase?: "final_answer"): Promise<ModelStreamEvent[]> {
	const message = { id: "message_phase", type: "message", role: "assistant" };
	const wireEvents = [
		{ type: "response.output_item.added", item: { ...message, phase: "commentary", content: [] } },
		{ type: "response.output_text.delta", item_id: message.id, delta: "Streamed answer." },
		// Deliberately no output_item.done: only the completed response can finish this message.
		{ type: "response.completed", response: { id: "response_phase", status: "completed", output: [
			{ ...message, ...(phase ? { phase } : {}), content: [{ type: "output_text", text: "Streamed answer." }] },
		] } },
	];
	const adapter = new HttpModelProviderAdapter({
		provider_id: "openai", api_key_env: "PHASE_FIXTURE_KEY", liveProviderCalls: true,
		readEnv: () => "fixture-key", now: () => Date.UTC(2026, 10, 13),
		fetch: async () => new Response(wireEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			status: 200, statusText: "OK", headers: { "content-type": "text/event-stream" },
		}),
	});
	const request: ModelRequest = {
		model: { provider_id: "openai", model_id: "gpt-5.5" },
		input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", text: "Fixed phase task.", priority: 5 }],
		provenance: { conversation_id: "conversation_phase", turn_id: "turn_phase" },
	};
	const events: ModelStreamEvent[] = [];
	for await (const event of adapter.stream({ request })) events.push(event);
	return events;
}

describe("OpenAI completed-only message phase", () => {
	// Guards responses-stream.ts completed-output fallback: added phase survives when completed omits phase.
	it("inherits commentary from output_item.added when completed omits phase", async () => {
		const events = await completedMessageEvents();
		expect(events.filter(event => event.kind === "message_completed")).toEqual([
			{ kind: "message_completed", message_id: "message_phase", output_index: 0, message_phase: "commentary", text: "Streamed answer." },
		]);
	});

	// Guards responses-stream.ts completed-output fallback: the explicit completed phase takes precedence.
	it("prefers an explicit final_answer from completed over the earlier commentary", async () => {
		const events = await completedMessageEvents("final_answer");
		expect(events.filter(event => event.kind === "message_completed")).toEqual([
			{ kind: "message_completed", message_id: "message_phase", output_index: 0, message_phase: "final_answer", text: "Streamed answer." },
		]);
	});
});
