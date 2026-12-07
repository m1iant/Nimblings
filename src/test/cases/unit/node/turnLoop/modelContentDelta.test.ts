import { describe, expect, it } from "vitest";

import { createAINodeTurnRunner } from "../../../../../turnLoop";
import {
	type ModelContentDelta,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { turnInput } from "../../../../support/harnesses/conversationsHarness";

describe("conversations: model content_delta sink", () => {
	it("forwards AINode text deltas through the injected sink without persisting chunks", async () => {
		const modelPersistence = createInMemoryModelCallPersistence();
		const toolPersistence = createInMemoryToolInvocationPersistence();
		const sinkDeltas: ModelContentDelta[] = [];
		const runner = createAINodeTurnRunner({
			model: { provider_id: "fake", model_id: "deterministic" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "stream_then_complete",
						events: [
							{ kind: "text_delta", text: "Thinking out loud. " },
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "call_complete",
									tool_id: "tool:ai_node.complete",
									arguments_json: { text: "Durable handoff." },
								},
							},
						],
					},
				],
			}),
			persistence: modelPersistence,
			toolInvocationService: createToolInvocationService({
				registry: createToolRegistry(createFrameworkToolHandlers()),
				persistence: toolPersistence,
			}),
			modelStreamSink: {
				contentDelta: (delta) => {
					sinkDeltas.push(delta);
				},
			},
		});

		const result = await runner.runAINodeTurn(turnInput());

		expect(result).toMatchObject({
			kind: "completed",
			resultText: "Durable handoff.",
		});
		expect(
			sinkDeltas.map((delta) => ({
				stream_id: delta.stream_id,
				content_kind: delta.content_kind,
				sequence: delta.sequence,
				text_delta: delta.text_delta,
			})),
		).toEqual([
			{
				stream_id: "model:model_call_turn:text",
				content_kind: "model_text",
				sequence: 0,
				text_delta: "Thinking out loud. ",
			},
		]);
		expect(modelPersistence.artifacts).toEqual([]);
		expect(modelPersistence.events[0]?.request).toBeDefined();
		expect(
			modelPersistence.events.find(
				(event) => event.event_type === "model.model_call.completed",
			)?.response,
		).toBeDefined();
		expect(JSON.stringify(modelPersistence.events)).not.toContain(
			"content_delta",
		);
	});
});
