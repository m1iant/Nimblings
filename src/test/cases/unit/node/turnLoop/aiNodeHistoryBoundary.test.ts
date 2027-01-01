import { describe, expect, it } from "vitest";

import { createAINodeTurnRunner } from "../../../../../turnLoop";
import { markRequiredContextItem, markModelRequestForRecordingNormalization, type ModelInputItem } from "../../../../../modelContext";
import { setTurnSteerSelection } from "../../../../../core";
import {
	type ModelRequest,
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

describe("AINode owning-actor history boundary", () => {
	it("never drops prepared history to fit: without a checkpoint the Turn fails before any model call", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const complete = { tool_call_id: "complete_guided", tool_id: "tool:ai_node.complete", arguments_json: { text: "Done." } };
		const runner = createAINodeTurnRunner({ model: { provider_id: "fake", model_id: "context" },
			adapter: new FakeProviderAdapter({ scripts: [{ script_id: "guided", events: [{ kind: "tool_call_completed", tool_call: complete }] }] }), persistence,
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: createInMemoryToolInvocationPersistence() }),
		});
		const item = (text: string, ref: string, role: "assistant" | "user" = "assistant"): ModelInputItem => ({ kind: "history", role_hint: role, layer: "owning_actor_history", text, priority: 7,
			provenance: { component: "messages", ref } });
		const guideA = markRequiredContextItem(item("Selected Guide A: retain exact source.", "guide_a", "user"));
		const guideB = markRequiredContextItem(item("Selected Guide B: finish the corrected task.", "guide_b", "user"));
		const input = turnInput({}, {
			owningActorHistory: [{ role: "assistant", text: "Earlier work in this Conversation.", itemId: "earlier_work", turnId: "earlier_turn" }],
			prepareModelRequest(request) {
				const prepared = markModelRequestForRecordingNormalization({ ...request, input: [...request.input, item("post-prepare history ".repeat(25_000), "prepared_old"), item("Latest Conversation fact: preserve this result.", "recent"), guideA, guideB] }, { source: "llm_context_builder" });
				setTurnSteerSelection(prepared, { turn_id: "turn_1", command_ids: ["guide_command_a", "guide_command_b"] });
				return prepared;
			},
		});
		const result = await runner.runAINodeTurn(input);
		expect(result).toMatchObject({ kind: "failed", diagnostics: [{ code: "AI_NODE_CONTEXT_COMPACTION_INSUFFICIENT" }] });
		expect(JSON.stringify(result)).toContain("this conversation cannot store a checkpoint");
		expect(persistence.events.some((event) => event.event_type === "model.model_call.started")).toBe(false);
	});

	it("never spends a model call beyond the Turn's limit on compaction after a provider refusal", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const refusal = { kind: "failed" as const, error: { code: "provider_context_length" as const, message: "Input exceeds the context window.", retryable: false } };
		const runner = createAINodeTurnRunner({ model: { provider_id: "fake", model_id: "context" },
			adapter: new FakeProviderAdapter({ scripts: [{ script_id: "refused", events: [refusal] }, { script_id: "summary", events: [{ kind: "text_delta", text: "CHECKPOINT" }] }] }), persistence,
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: createInMemoryToolInvocationPersistence() }),
		});
		// Something to summarise (the older reply) and a newest step to leave out after the refusal.
		const result = await runner.runAINodeTurn(turnInput({}, {
			owningActorHistory: [
				{ role: "assistant", text: "Older work in this Conversation.", itemId: "older_work", turnId: "earlier_turn" },
				{ role: "assistant", text: "Newest reply in this Conversation.", itemId: "newest_reply", turnId: "earlier_turn" },
			],
			readLatestResponseIds: () => new Set(["newest_reply"]),
			persistContextCheckpoint: () => { throw new Error("no checkpoint may be written without a model call to write it"); },
			runtimeLimits: { maxModelCallsPerTurn: 1 },
		}));
		expect(result).toMatchObject({ kind: "failed", diagnostics: [{ code: "AI_NODE_CONTEXT_LIMIT_EXCEEDED" }] });
		expect(persistence.events.filter((event) => event.event_type === "model.model_call.started")).toHaveLength(1);
	});

	it("checks the model-call limit again after a threshold compaction that failed", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const refusal = { kind: "failed" as const, error: { code: "provider_context_length" as const, message: "Input exceeds the context window.", retryable: false } };
		const complete = { tool_call_id: "complete_after", tool_id: "tool:ai_node.complete", arguments_json: { text: "Done." } };
		const runner = createAINodeTurnRunner({ model: { provider_id: "fake", model_id: "context" },
			adapter: new FakeProviderAdapter({ scripts: [{ script_id: "compaction_refused", events: [refusal] }, { script_id: "work", events: [{ kind: "tool_call_completed", tool_call: complete }] }] }), persistence,
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: createInMemoryToolInvocationPersistence() }),
		});
		// The last real usage says the context is full, and there is plenty of history to summarise.
		const owningActorHistory = Array.from({ length: 12 }, (_, index) => ({ role: "assistant" as const, text: `Earlier result ${index}: ${"r".repeat(8_000)}`, itemId: `earlier_${index}`, turnId: "earlier_turn" }));
		const result = await runner.runAINodeTurn(turnInput({}, {
			owningActorHistory,
			readContextLedger: () => ({ model_call_id: "earlier_call", turn_id: "earlier_turn", provider_id: "fake", model_id: "context", total_tokens: 1_000_000 }),
			persistContextCheckpoint: () => { throw new Error("the refused compaction must not store a checkpoint"); },
			runtimeLimits: { maxModelCallsPerTurn: 1 },
		}));
		// The compaction call was the Turn's one call: no work call follows it.
		expect(persistence.events.filter((event) => event.event_type === "model.model_call.started")).toHaveLength(1);
		expect(result).toMatchObject({ kind: "failed", diagnostics: [{ code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED" }] });
	});

	it("settles a recovered pending completion before considering an oversized new request", async () => {
		const persistence = createInMemoryModelCallPersistence();
		const complete = { tool_call_id: "pending_completion", tool_id: "tool:ai_node.complete", arguments_json: { text: "Recovered without another model call." } };
		const runner = createAINodeTurnRunner({ model: { provider_id: "fake", model_id: "context" }, adapter: new FakeProviderAdapter(), persistence,
			toolInvocationService: createToolInvocationService({ registry: createToolRegistry(createFrameworkToolHandlers()), persistence: createInMemoryToolInvocationPersistence() }),
		});
		const input = turnInput({ initial_prompt: "required task ".repeat(30_000) }, { recoveredModelResponse: { modelCallId: "stored_successful_call",
			response: { status: "completed", tool_calls: [complete] }, pendingToolCalls: [complete] } });
		expect(await runner.runAINodeTurn(input)).toMatchObject({ kind: "completed", resultText: "Recovered without another model call." });
		expect(persistence.events).toHaveLength(0);
	});
	it.each([
		{ name: "ordinary", teammate: false, text: undefined },
		{
			name: "configured ordinary",
			teammate: false,
			text: "Keep exact scope.",
		},
		{ name: "Teammate fallback", teammate: true, text: undefined },
		{
			name: "Teammate string",
			teammate: true,
			text: "  Review carefully.\nKeep this spacing.  ",
		},
		{
			name: "Teammate fragments",
			teammate: true,
			text: ["First fragment.\n", "  Second fragment.  "],
		},
	])(
		"puts AINode work in the shared base and keeps $name role text short",
		async ({ teammate, text }) => {
			const persistence = createInMemoryModelCallPersistence();
			const runner = createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "role-boundary" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "complete_role_boundary",
							events: [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: "complete_role_boundary",
										tool_id: "tool:ai_node.complete",
										arguments_json: { text: "Completed." },
									},
								},
							],
						},
					],
				}),
				persistence,
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry(createFrameworkToolHandlers()),
					persistence: createInMemoryToolInvocationPersistence(),
				}),
			});
			const input = turnInput(
				{},
				{
					...(text === undefined
						? {}
						: {
								actorDefinition: {
									actorKind: teammate
										? ("teammate" as const)
										: ("ordinary_agent" as const),
									displayName: "Exact configured name",
									text,
								},
							}),
				},
			);
			if (teammate) input.node.teammate_ref = { teammateId: "reviewer" };
			const originalDefinition = structuredClone(input.context.actorDefinition);

			expect(await runner.runAINodeTurn(input)).toMatchObject({
				kind: "completed",
			});
			const request = persistence.events.find(
				(event) => event.event_type === "model.model_call.started",
			)?.request as ModelRequest;
			const actorItems = request.input.filter(
				(item) => item.layer === "actor_definition",
			);
			expect(actorItems).toHaveLength(1);
			const actorText = actorItems[0]?.text ?? "";
			const base = request.input.find((item) => item.layer === "base_instructions")?.text ?? "";
			// How AINode visits work is in the shared base; the role only says who this is.
			expect(base).toContain("# Working on an AINode task");
			// Agents that run AINodes never see the Graph vocabulary; it is Captain's.
			expect(base).not.toContain("DecisionNode");
			expect(base).toContain(
				"Use what is already in your context (history, summaries, tool results, delegated agent results) before reading or running anything again",
			);
			if (teammate) {
				const name = text === undefined ? "reviewer" : "Exact configured name";
				expect(actorText.startsWith(`You are the Teammate "${name}".`)).toBe(true);
				expect(actorText).toContain("When work comes to you as an AINode task, follow the AINode rules and do that task.");
				if (text !== undefined) {
					const configuredText = (typeof text === "string" ? text : text.join("\n")).trim();
					expect(actorText).toContain(configuredText);
					expect(actorText.indexOf(configuredText)).toBeGreaterThan(actorText.indexOf("You are the Teammate"));
				}
			} else {
				expect(actorText).toBe(`You do the AINode task ${input.context.graphNodeId}${input.node.label ? ` (${input.node.label})` : ""}. Follow the AINode rules.`);
			}
			expect(input.context.actorDefinition).toEqual(originalDefinition);
			expect(request.tools?.map((tool) => tool.id)).not.toContain(
				"tool:graph.create",
			);
		},
	);
});
