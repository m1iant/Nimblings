import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	createAppServerContextWithoutCaptain,
	ensureCaptainSessionFacts,
	readFlowRunPage,
	runGraphVersionCommand,
} from "../../../../../server";
import type { TeammateRegistry } from "../../../../../config";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createActorConversation,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	buildTeammateBoundDraftGraph,
	buildPromptAINodeDraftGraph,
	createInMemoryTeammateRegistry,
	drainAppServerRuntime,
	fakeTeammateDefinition,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server FlowRun page AINode runtime provenance", () => {
	it("exposes the dedicated AINode actor and conversation without reusing Captain", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(
			db,
			"FlowRun page runtime Captain",
			() => "2026-05-20T10:00:00.000Z",
		);
		await persistGraphVersion(
			db,
			"graph_version_flow_run_page_runtime_captain",
			buildPromptAINodeDraftGraph("Summarize the release gate."),
		);
		const context = createRuntimePageContext(db, {
			idSeed: "flow-run-page-runtime-captain",
			now: "2026-05-20T10:00:01.000Z",
			scriptText: "Summarize the release gate.",
			handoffText: "Release gate summary is ready.",
		});

		const flowRunId = await markFlowRunRunning(context, {
			graphVersionId: "graph_version_flow_run_page_runtime_captain",
			clientCommandId: "client_command_flow_run_page_runtime_captain",
			conversationId: "conversation_captain",
			turnId: "turn_flow_run_page_runtime_captain",
		});
		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"succeeded",
		);

		const page = await readFlowRunPage(context, flowRunId);
		if (page?.status !== "ok") throw new Error("Expected FlowRun page.");
		const aiNodeRun = page.nodes.find(
			(row) => row.graph_node_id === "ai_complete",
		);
		const runtime = aiNodeRun?.ai_node_runtime;
		if (!runtime?.conversation_id || !runtime.turn_id) {
			throw new Error("Expected AINode runtime refs.");
		}
		expect(aiNodeRun).toMatchObject({
			ai_node_runtime: {
				conversation_id: runtime.conversation_id,
				turn_id: expect.any(String),
			},
		});
		expect(runtime.actor_id).toEqual(expect.any(String));
		expect(runtime.actor_id).not.toBe("actor_captain");
		expect(
			page.graph.nodes.find((row) => row.graph_node_id === "ai_complete"),
		).toMatchObject({
			scope_refs: expect.arrayContaining([
				{
					kind: "conversation",
					session_id: "session_app_server",
					conversation_id: runtime.conversation_id,
				},
				{
					kind: "conversation_turn",
					session_id: "session_app_server",
					conversation_id: runtime.conversation_id,
					turn_id: runtime.turn_id,
				},
			]),
		});

		const serialized = JSON.stringify(page);
		expect(serialized).not.toContain("content_text");
		expect(serialized).not.toContain("request_json");
		expect(serialized).not.toContain("response_json");
		expect(serialized).not.toContain("error_ref_json");
		expect(serialized).not.toContain("target_context");
	});

	it("resolves teammate-bound AINodes without retired lease metadata", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(
			db,
			"FlowRun page runtime Captain and Teammate",
			() => "2026-05-20T10:20:00.000Z",
		);
		createActorConversation(db, {
			actor_id: "actor_developer",
			actor_kind: "teammate",
			conversation_id: "conversation_developer",
			teammate_id: "developer",
			created_at: "2026-05-20T10:20:00.001Z",
		});
		const teammate = fakeTeammateDefinition(db.session.project_root, {
			id: "developer",
			name: "Developer",
			description: "Implements code changes.",
			prompt: "You implement focused changes.",
		});
		const teammateRegistry = createInMemoryTeammateRegistry([teammate]);
		await persistGraphVersion(
			db,
			"graph_version_flow_run_page_runtime_teammate",
			buildTeammateBoundDraftGraph("developer"),
			{
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return {
							ok: true,
							ref: {
								teammateId: ref.teammateId,
								definitionHash: teammate.definitionHash,
								displayName: "Developer",
							},
						};
					},
				},
			},
		);
		const context = createRuntimePageContext(db, {
			idSeed: "flow-run-page-runtime-teammate",
			now: "2026-05-20T10:20:02.000Z",
			scriptText: "Run as the configured Teammate.",
			handoffText: "Teammate result is ready.",
			teammateRegistry: teammateRegistry.registry,
		});

		const flowRunId = await markFlowRunRunning(context, {
			graphVersionId: "graph_version_flow_run_page_runtime_teammate",
			clientCommandId: "client_command_flow_run_page_runtime_teammate",
			conversationId: "conversation_captain",
			turnId: "turn_flow_run_page_runtime_teammate_captain",
		});
		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"succeeded",
		);
		const page = await readFlowRunPage(context, flowRunId);
		if (page?.status !== "ok") throw new Error("Expected FlowRun page.");
		const teammateNodeRun = page.nodes.find(
			(row) => row.graph_node_id === "teammate_step",
		);
		const teammateConversationId =
			teammateNodeRun?.ai_node_runtime?.conversation_id;
		const executionActorId = teammateNodeRun?.ai_node_runtime?.actor_id;
		expect(teammateConversationId).toEqual(expect.any(String));
		expect(executionActorId).toEqual(expect.any(String));
		expect(teammateConversationId).toBe("conversation_developer");
		expect(executionActorId).toBe("actor_developer");
		const teammateRef = {
			kind: "teammate" as const,
			session_id: "session_app_server",
			teammate_id: "developer",
		};
		const actorRef = {
			kind: "actor" as const,
			session_id: "session_app_server",
			actor_id: executionActorId as string,
		};
		const conversationRef = {
			kind: "conversation" as const,
			session_id: "session_app_server",
			conversation_id: teammateConversationId,
		};
		expect(
			page.graph.nodes.find((row) => row.graph_node_id === "teammate_step"),
		).toMatchObject({
			scope_refs: expect.arrayContaining([
				teammateRef,
				actorRef,
				conversationRef,
			]),
		});
		expect(teammateNodeRun).toMatchObject({
			status: "succeeded",
			ai_node_runtime: {
				actor_id: executionActorId,
				conversation_id: teammateConversationId,
			},
		});
	});
});

function createRuntimePageContext(
	db: SessionDbHandle,
	input: {
		idSeed: string;
		now: string;
		scriptText: string;
		handoffText: string;
		teammateRegistry?: TeammateRegistry;
	},
): AppServerContext {
	const clock = createDeterministicClock({
		now: input.now,
		step_ms: 1,
	});
	return createAppServerContextWithoutCaptain({
		sessionId: "session_app_server",
		db,
		ids: createDeterministicIdSource(input.idSeed),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new FakeProviderAdapter({
			scripts: [
				{
					script_id: `${input.idSeed}_complete`,
					match: { contains_text: input.scriptText },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: `${input.idSeed}_complete_call`,
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: input.handoffText },
							},
						},
					],
				},
			],
		}),
		teammateRegistry: input.teammateRegistry,
	});
}

async function markFlowRunRunning(
	context: AppServerContext,
	input: {
		graphVersionId: string;
		clientCommandId: string;
		conversationId: string;
		turnId: string;
	},
): Promise<string> {
	const result = await runGraphVersionCommand(context, {
		graphId: testGraphIdForVersion(input.graphVersionId),
		graphVersionId: input.graphVersionId,
		clientCommandId: input.clientCommandId,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: input.conversationId,
			turnId: input.turnId,
		},
	});
	if (result.status !== "accepted" || result.target_ref?.kind !== "flow_run") {
		throw new Error("Expected FlowRun start command to be accepted.");
	}
	return result.target_ref.flow_run_id;
}
