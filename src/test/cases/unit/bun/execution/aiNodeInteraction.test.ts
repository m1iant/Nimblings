import { afterEach, describe, expect, it, vi } from "vitest";
import * as storage from "../../../../../storage";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { createAINodeTurnRunner } from "../../../../../turnLoop";
import { createExecutionServices } from "../../../../../execution";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	listNodeResultsSync,
	listNodeRunsSync,
	readConversation,
	readConversationTurn,
	readFlowRun,
	readStoredEventsSync,
} from "../../../../../storage";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { listConversationItems } from "../../../../support/harnesses/storageHarness";

describe("flow AINode interaction wait", () => {
	afterEach(() => vi.restoreAllMocks());
	it.each(["I would like to confirm the deployment target first.", " \tI would like to confirm the deployment target first.\r\n"])("persists the unchanged interaction boundary %j", async text => {
		const complete = vi.spyOn(storage, "completeTurnWithAssistantOutput");
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_interaction",
			created_at: "2026-05-16T00:00:19.000Z",
		});
		await persistCompiledGraph(
			db,
			"graph_version_interaction_wait",
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("ai_interact", {
					label: "Interactive AI",
					initial_prompt: "Discuss the deployment plan.",
					context_mode: "fresh",
				})
				.end("end")
				.edge("e_start_ai", "start", "ai_interact")
				.edge("e_ai_end", "ai_interact", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-05-16T00:00:30.000Z",
			step_ms: 1,
		});
		const ids = createDeterministicIdSource("interaction-flow");
		const toolInvocationService = createToolInvocationService({
			registry: createToolRegistry(createFrameworkToolHandlers()),
			persistence: createStorageToolInvocationPersistence({
				db,
				ids,
				now: () => clock.tick(),
			}),
		});
		const services = createExecutionServices({
			db,
			ids,
			now: () => clock.tick(),
			toolInvocationService,
			aiNodeTurnRunner: createAINodeTurnRunner({
				model: { provider_id: "fake", model_id: "deterministic" },
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "assistant_discussion",
							match: { contains_text: "Discuss the deployment plan." },
							events: [
								{
									kind: "text_delta",
									text,
								},
							],
						},
					],
				}),
				persistence: createStorageModelCallPersistence({
					db,
					ids,
					now: () => clock.tick(),
				}),
				toolInvocationService,
			}),
		});

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_interaction_wait",
			clientCommandId: "client_command_interaction_wait",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_interaction",
				turnId: "turn_captain",
			},
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBeUndefined();
		// The node waits for the user's reply, and the Flow says so.
		expect(drained.steps.at(-1)).toMatchObject({ kind: "blocked", reason: "waiting_input" });
		expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
			status: "waiting_input",
			active: true,
		});
		const aiNodeRun = (await listNodeRunsSync(db, started.flowRunId)).find(
			(row) => row.graph_node_id === "ai_interact",
		);
		if (!aiNodeRun?.conversation_id) {
			throw new Error("Expected a dedicated AINode Conversation.");
		}
		const aiNodeConversationId = aiNodeRun.conversation_id;
		expect(aiNodeConversationId).not.toBe("conversation_interaction");
		expect(aiNodeRun).toMatchObject({
			status: "running",
			conversation_id: aiNodeConversationId,
			turn_id: expect.any(String),
		});
		expect(await listNodeResultsSync(db, started.flowRunId)).toEqual([]);

		const assistantOutput = listConversationItems(db, {
			flow_run_id: started.flowRunId,
		}).find((item) => item.item_kind === "assistant_output");
		expect(assistantOutput).toMatchObject({
			conversation_id: aiNodeConversationId,
			text_body: text,
			flow_run_id: started.flowRunId,
			node_run_id: aiNodeRun?.node_run_id,
		});
		expect(complete).toHaveBeenCalledWith(db, expect.objectContaining({
			status: "completed",
			assistant: expect.objectContaining({ text }),
		}));

		const turn = await readConversationTurn(db, aiNodeRun?.turn_id ?? "");
		expect(turn).toMatchObject({
			status: "completed",
			conversation_id: aiNodeConversationId,
			node_run_id: aiNodeRun?.node_run_id,
		});
		expect(turn).not.toHaveProperty("assistant_output_message_id");
		expect(
			await readConversation(db, aiNodeConversationId),
		).not.toHaveProperty("active_turn_id");
		expect(
			readStoredEventsSync(db).find(
				(event) => event.event_type === "turn.terminal",
			),
		).toMatchObject({ payload: { status: "completed" } });
	});
});
