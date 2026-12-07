import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createGraphRevisionService,
	restoreGraphPreviewCommand,
} from "../../../../../server";
import { createMemoryGraphPreviewStore } from "../../../../support/fakes/graphPreviewStoreMemory";
import { buildLinearDraftGraph } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Graph revision restore", () => {
	it("copies exact historical in-memory authority into a new latest revision", async () => {
		const fixture = await graphHistoryFixture();
		const sourceBefore = structuredClone(fixture.source);
		const mistakenBefore = structuredClone(fixture.mistaken);
		const restored = await restoreGraphPreviewCommand(
			fixture.context,
			restoreInput(fixture),
		);
		expect(restored).toMatchObject({
			status: "completed",
			result_ref: {
				kind: "graph_preview",
				graph_id: fixture.graphId,
			},
		});
		if (
			restored.status !== "completed" ||
			restored.result_ref?.kind !== "graph_preview"
		) {
			throw new Error("Graph restore did not return a Preview.");
		}
		const store = fixture.context.graphPreviewStore;
		if (!store) throw new Error("Graph Preview store is missing.");
		const restoredRecord = await store.read(
			restored.result_ref.graph_preview_id,
		);
		expect(restoredRecord).toMatchObject({
			graph_id: fixture.graphId,
			revision_ordinal: 3,
			parent_preview_id: fixture.mistaken.graph_preview_id,
			parent_preview_hash: fixture.mistaken.preview_hash,
			restored_from_preview_id: fixture.source.graph_preview_id,
			restored_from_preview_hash: fixture.source.preview_hash,
			name: fixture.source.name,
			graph_payload: fixture.source.graph_payload,
			eligible_for_confirmation: true,
		});
		expect(restoredRecord?.preview_hash).toBe(fixture.source.preview_hash);
		expect(await store.read(fixture.source.graph_preview_id)).toEqual(
			sourceBefore,
		);
		expect(await store.read(fixture.mistaken.graph_preview_id)).toEqual(
			mistakenBefore,
		);
		expect(await store.listByGraph(fixture.graphId)).toHaveLength(3);
		expect(tableCount(fixture.context, "graphs")).toBe(0);
		expect(tableCount(fixture.context, "graph_snapshots")).toBe(0);
	});

	it("is deterministic and effect-free for the same exact restore", async () => {
		const fixture = await graphHistoryFixture();
		const input = restoreInput(fixture);
		const first = await restoreGraphPreviewCommand(fixture.context, input);
		const second = await restoreGraphPreviewCommand(fixture.context, input);
		expect(first).toMatchObject({ status: "completed" });
		expect(second).toMatchObject({
			status: "failed",
			error: { code: "graph_preview_restore_rejected" },
		});
		const store = fixture.context.graphPreviewStore;
		if (!store) throw new Error("Graph Preview store is missing.");
		expect(await store.listByGraph(fixture.graphId)).toHaveLength(3);
	});

	it("rejects stale base, cross-Graph source and hash mismatch without a new Preview", async () => {
		const fixture = await graphHistoryFixture();
		const service = fixture.context.graphRevisionService;
		if (!service) throw new Error("Graph revision service is missing.");
		const other = await service.create({
			revision: revision("Other workflow", "Other result."),
			coordinate: {
				captain_turn_ordinal: 2,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: requester("turn_other", "tool_other"),
			actor: captainActor(),
		});
		for (const [suffix, changed, message] of [
			[
				"stale",
				{
					basePreviewId: fixture.source.graph_preview_id,
					basePreviewHash: fixture.source.preview_hash,
				},
				"stale or cross-Graph base",
			],
			[
				"cross_graph",
				{
					sourcePreviewId: other.preview.graph_preview_id,
					sourcePreviewHash: other.preview.preview_hash,
				},
				"missing or cross-Graph source",
			],
			[
				"hash",
				{ sourcePreviewHash: "wrong_hash" },
				"missing or cross-Graph source",
			],
		] as const) {
			await expect(
				restoreGraphPreviewCommand(fixture.context, {
					...restoreInput(fixture),
					...changed,
					clientCommandId: `client_restore_${suffix}`,
				}),
			).resolves.toMatchObject({
				status: "failed",
				error: {
					code: "graph_preview_restore_rejected",
					message: expect.stringContaining(message),
				},
			});
		}
		const store = fixture.context.graphPreviewStore;
		if (!store) throw new Error("Graph Preview store is missing.");
		expect(await store.listByGraph(fixture.graphId)).toHaveLength(2);
	});
});

async function graphHistoryFixture() {
	const db = await openTempSessionDb();
	const graphPreviewStore = createMemoryGraphPreviewStore();
	const graphRevisionService = createGraphRevisionService({
		db,
		projectRoot: db.session.project_root,
		graphPreviewStore,
		now: () => "2026-08-12T00:02:00.000Z",
	});
	const context: AppServerContext = {
		sessionId: db.session.session_id,
		db,
		flowRunService: {
			startGraphVersionRun() {
				throw new Error("Restore tests do not start a FlowRun.");
			},
		},
		graphPreviewStore,
		graphRevisionService,
	};
	const source = (
		await graphRevisionService.create({
			revision: revision("Correct workflow", "Correct result."),
			coordinate: {
				captain_turn_ordinal: 1,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: requester("turn_source", "tool_source"),
			actor: captainActor(),
		})
	).preview;
	const mistaken = (
		await graphRevisionService.update({
			graph_id: source.graph_id,
			base_preview_id: source.graph_preview_id,
			base_preview_hash: source.preview_hash,
			revision: revision("Mistaken workflow", "Mistaken result."),
			requester: requester("turn_mistake", "tool_mistake"),
			actor: captainActor(),
		})
	).preview;
	return { context, graphId: source.graph_id, source, mistaken };
}

function restoreInput(
	fixture: Awaited<ReturnType<typeof graphHistoryFixture>>,
) {
	return {
		clientCommandId: "client_restore_revision_one",
		graphId: fixture.graphId,
		basePreviewId: fixture.mistaken.graph_preview_id,
		basePreviewHash: fixture.mistaken.preview_hash,
		sourcePreviewId: fixture.source.graph_preview_id,
		sourcePreviewHash: fixture.source.preview_hash,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_restore",
		},
	};
}

function revision(name: string, prompt: string) {
	const draft = buildLinearDraftGraph();
	const ai = draft.nodes.find((node) => node.graph_node_id === "ai_complete");
	if (ai?.kind !== "AINode") throw new Error("AINode fixture missing.");
	ai.config.initial_prompt = prompt;
	return {
		name,
		execution_profile: {
			rerun: "safe" as const,
			recovery: "restart" as const,
			reason: "The fixture is deterministic.",
		},
		draft_graph: draft,
	};
}

function requester(turnId: string, toolInvocationId: string) {
	return {
		kind: "captain_tool" as const,
		captain_conversation_id: "conversation_captain",
		captain_turn_id: turnId,
		tool_invocation_id: toolInvocationId,
	};
}

function captainActor() {
	return {
		actor_id: "actor_captain",
		actor_kind: "captain" as const,
		captain_capability: true,
	};
}

function tableCount(context: AppServerContext, table: string): number {
	return (
		context.db.sqlite
			.prepare(`SELECT COUNT(*) AS count FROM ${table}`)
			.get() as {
			count: number;
		}
	).count;
}
