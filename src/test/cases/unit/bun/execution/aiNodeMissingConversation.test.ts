import { describe, expect, it, vi } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	listConversationTurns,
	listConversations,
	listNodeRunsSync,
	readFlowRun,
	readStoredEventsSync,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("flow AINode Conversation ownership", () => {
	it("creates a default-AINode Conversation before its first real model Turn", async () => {
		const db = await openTempSessionDb();
		const graphVersionId = "graph_version_missing_conversation_interaction";
		await persistCompiledGraph(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("ai_interact", {
					initial_prompt:
						"This runner must never start without a Conversation.",
					context_mode: "fresh",
				})
				.end("end")
				.edge("e_start_ai", "start", "ai_interact")
				.edge("e_ai_end", "ai_interact", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-07-01T03:00:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("missing-conversation-interaction"),
			now: () => clock.tick(),
			modelCompletion: () =>
				"The default AINode is ready for the next user message.",
		});
		const runAINodeTurn = vi.spyOn(
			services.aiNodeTurnRunner,
			"runAINodeTurn",
		);

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId,
			clientCommandId: "client_start_missing_conversation_interaction",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(started.status).toBe("accepted");
		expect(runAINodeTurn).toHaveBeenCalledTimes(1);
		expect(drained.terminalStatus).toBe("succeeded");
		expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
			status: "succeeded",
			active: false,
		});
		const aiNodeRun = (await listNodeRunsSync(db, started.flowRunId)).find(
			(row) => row.graph_node_id === "ai_interact",
		);
		if (!aiNodeRun?.conversation_id || !aiNodeRun.turn_id) {
			throw new Error("Expected a default AINode Conversation and Turn.");
		}
		expect(aiNodeRun).toMatchObject({
			status: "succeeded",
			conversation_id: aiNodeRun.conversation_id,
			turn_id: aiNodeRun.turn_id,
		});
		const runInput = runAINodeTurn.mock.calls[0]?.[0];
		expect(runInput?.context).toMatchObject({
			actorId: undefined,
			conversationId: aiNodeRun.conversation_id,
			turnId: aiNodeRun.turn_id,
		});
		expect(await listConversations(db)).toEqual([
			expect.objectContaining({
				conversation_id: aiNodeRun.conversation_id,
				owner_discriminator: "actor_default_ai_node",
				owner: {
					kind: "default_ai_node",
					discriminator: "actor_default_ai_node",
				},
			}),
		]);
		expect(
			await listConversationTurns(db, { flow_run_id: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				conversation_id: aiNodeRun.conversation_id,
				turn_id: aiNodeRun.turn_id,
				status: "completed",
			}),
		]);
		expect(
			readStoredEventsSync(db).find(
				(event) =>
					event.event_type === "conversation.created" &&
					event.subject_kind === "conversation" &&
					event.subject_id === aiNodeRun.conversation_id,
			),
		).toMatchObject({ subject_id: aiNodeRun.conversation_id });

		await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		expect(runAINodeTurn).toHaveBeenCalledTimes(1);
		expect(await listConversations(db)).toHaveLength(1);
	});

	it("creates one Actor-owned Conversation for a Teammate AINode", async () => {
		const db = await openTempSessionDb();
		await persistTeammateAINodeGraph(
			db,
			"graph_version_teammate_conversation",
		);
		const { services, runAINodeTurn: runAINodeTurn } = createTeammateConversationServices(
			db,
			"teammate-conversation",
		);

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_teammate_conversation",
			clientCommandId: "client_start_teammate_conversation",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(drained.terminalStatus).toBe("succeeded");
		expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
			status: "succeeded",
			active: false,
		});
		const aiNodeRun = (await listNodeRunsSync(db, started.flowRunId)).find(
			(row) => row.graph_node_id === "developer_step",
		);
		if (!aiNodeRun?.conversation_id) {
			throw new Error("Expected a Teammate AINode Conversation.");
		}
		const conversations = await listConversations(db);
		expect(conversations).toHaveLength(1);
		const conversation = conversations[0];
		expect(conversation).toMatchObject({
			conversation_id: aiNodeRun.conversation_id,
			owner: {
				kind: "actor",
				actor_kind: "teammate",
				teammate_id: "developer",
				lifecycle: "active",
			},
		});
		if (conversation?.owner.kind !== "actor") {
			throw new Error("Expected a Teammate Actor owner.");
		}
		expect(runAINodeTurn).toHaveBeenCalledTimes(1);
		expect(runAINodeTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				context: expect.objectContaining({
					actorId: conversation.owner.actor_id,
					conversationId: aiNodeRun.conversation_id,
				}),
			}),
		);
		expect(
			await listConversationTurns(db, { flow_run_id: started.flowRunId }),
		).toEqual([
			expect.objectContaining({
				conversation_id: aiNodeRun.conversation_id,
				node_run_id: aiNodeRun.node_run_id,
				status: "completed",
				actor: expect.objectContaining({
					actor_id: conversation.owner.actor_id,
					actor_kind: "teammate",
					teammate_id: "developer",
				}),
			}),
		]);
	});

	it("keeps a graph without an AINode independent of Conversation ownership", async () => {
		const db = await openTempSessionDb();
		await persistCompiledGraph(
			db,
			"graph_version_actor_only_without_ai_node",
			createGraphFixtureBuilder()
				.start("start")
				.end("end")
				.edge("e_start_end", "start", "end")
				.build(),
		);
		const clock = createDeterministicClock({
			now: "2026-07-01T03:10:00.000Z",
			step_ms: 1,
		});
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("actor-only-without-ai-node"),
			now: () => clock.tick(),
			modelCompletion: () => "unused",
		});
		const runAINodeTurn = vi.spyOn(
			services.aiNodeTurnRunner,
			"runAINodeTurn",
		);

		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: "graph_version_actor_only_without_ai_node",
			clientCommandId: "client_start_actor_only_without_ai_node",
			requestedBy: { actorId: "actor_captain" },
		});
		const drained = await services.drainSchedulerUntilIdle({
			flowRunId: started.flowRunId,
		});

		expect(started.status).toBe("accepted");
		expect(drained.terminalStatus).toBe("succeeded");
		expect(await readFlowRun(db, started.flowRunId)).toMatchObject({
			status: "succeeded",
			active: false,
		});
		expect(runAINodeTurn).not.toHaveBeenCalled();
		expect(await listConversations(db)).toEqual([]);
	});
});

async function persistTeammateAINodeGraph(
	db: SessionDbHandle,
	graphVersionId: string,
): Promise<void> {
	await persistCompiledGraph(
		db,
		graphVersionId,
		createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "developer" }] },
		})
			.start("start")
			.aiNode("developer_step", {
				context_mode: "fresh",
				initial_prompt: "Complete under the declared Teammate actor.",
				teammate_ref: { teammateId: "developer" },
			})
			.end("end")
			.edge("e_start_developer", "start", "developer_step")
			.edge("e_developer_end", "developer_step", "end")
			.build(),
		{
			teammateResolver: {
				async resolveTeammateRef(ref) {
					return {
						ok: true,
						ref: {
							teammateId: ref.teammateId,
							definitionHash: "hash_developer_v1",
							displayName: "Developer",
						},
					};
				},
			},
		},
	);
}

function createTeammateConversationServices(
	db: SessionDbHandle,
	label: string,
) {
	const clock = createDeterministicClock({
		now: "2026-07-01T03:21:00.000Z",
		step_ms: 1,
	});
	const teammate = fakeTeammateDefinition(db.session.project_root, {
		id: "developer",
		name: "Developer",
		description: "Execute the Teammate AINode fixture.",
		prompt: "Complete under the declared Teammate actor.",
	});
	const services = createCurrentTestFlowServices({
		db,
		ids: createDeterministicIdSource(label),
		now: () => clock.tick(),
		modelScripts: [
			{
				script_id: `${label}-complete`,
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: `${label}-complete-call`,
							tool_id: "tool:ai_node.complete",
							arguments_json: { text: `Completed ${label}.` },
						},
					},
				],
			},
		],
		teammateRegistry: createInMemoryTeammateRegistry([
			{ ...teammate, definitionHash: "hash_developer_v1" },
		]).registry,
	});
	return {
		services,
		runAINodeTurn: vi.spyOn(
			services.aiNodeTurnRunner,
			"runAINodeTurn",
		),
	};
}
