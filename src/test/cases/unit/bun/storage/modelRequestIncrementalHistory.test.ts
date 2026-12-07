import { describe, expect, it } from "vitest";

import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import type { ModelRequest, OwningActorHistoryItem } from "../../../../../modelContext";
import {
	buildStaticAINodeModelRequest,
	renderToolResultFollowups,
} from "../../../../../modelContext/builder";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("current ModelRequest composition without durable manifests", () => {
	it("composes eligible ordered Conversation history at the current request boundary", () => {
		const history = [
			historyEntry(1, "user", "Earlier user evidence."),
			historyEntry(2, "assistant", "Earlier assistant evidence."),
		];
		const request = productionRequest(history);
		const rendered = JSON.stringify(request);

		expect(rendered.indexOf("Earlier user evidence.")).toBeLessThan(
			rendered.indexOf("Earlier assistant evidence."),
		);
		expect(request.provenance).toMatchObject({
			conversation_id: "conversation_incremental",
			actor_id: "actor_captain",
		});
	});

	it("preserves an exact empty modelText ToolResult in the next current request", () => {
		const [followup] = renderToolResultFollowups([
			{
				toolCallId: "call_zero_match_search",
				toolId: "tool:search.grep",
				ok: true,
				summary: "Found 0 matches.",
				modelText: "",
				structured: { matches: 0, returned_matches: [] },
				toolArguments: { query: "variableWrites" },
			},
		]);
		expect(followup).toMatchObject({
			kind: "tool_result",
			tool_result: {
				toolCallId: "call_zero_match_search",
				modelText: "",
				structured: { matches: 0, returned_matches: [] },
			},
		});
	});

	it("keeps request/config reconstruction outside SQLite across physical reopen", async () => {
		let db = await openTempSessionDb();
		const before = sqliteObjectNames(db);
		expect(before).not.toEqual(
			expect.arrayContaining([
				"model_request_manifests",
				"model_request_segments",
				"prompt_bundles",
				"prompt_item_versions",
				"tool_spec_versions",
			]),
		);
		const request = productionRequest([
			historyEntry(1, "user", "Recompose this current request."),
		]);

		db = await reopenTempSessionDb(db);
		expect(sqliteObjectNames(db)).toEqual(before);
		expect(
			productionRequest([
				historyEntry(1, "user", "Recompose this current request."),
			]),
		).toEqual(request);
	});
});

function productionRequest(
	history: readonly OwningActorHistoryItem[],
): ModelRequest {
	const policy = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "graph_node_incremental",
		now: () => "2026-08-17T02:00:00.000Z",
	}).effectivePolicy;
	return buildStaticAINodeModelRequest({
		model: { provider_id: "fake", model_id: "current-history" },
		requestProvenance: {
			session_id: "session_test",
			conversation_id: "conversation_incremental",
			flow_run_id: "flow_run_incremental",
			node_run_id: "node_run_incremental",
			graph_node_id: "graph_node_incremental",
			actor_id: "actor_captain",
		},
		baseInstructions: "Stable base instructions.",
		actorDefinition: { actorKind: "captain_agent", text: "Stable actor." },
		sessionProjectContext: "Stable project context.",
		visit: { graphNodeId: "graph_node_incremental" },
		nodeTasks: { title: "Node tasks", text: "Continue the stable task." },
		owningActorHistory: history,
		abilities: {
			effectivePolicy: policy,
			nodeKind: "AINode",
			actorKind: "captain_agent",
			toolCatalog: { specs: [] },
		},
		output: {},
	}).request;
}

function historyEntry(
	ordinal: number,
	role: "user" | "assistant",
	text: string,
): OwningActorHistoryItem {
	return {
		turnId: `turn_history_${ordinal}`,
		role,
		text,
		completedAt: `2026-08-17T01:00:0${ordinal}.000Z`,
		flowRunId: "flow_run_incremental",
		nodeRunId: `node_run_history_${ordinal}`,
	};
}

function sqliteObjectNames(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type IN ('table','view') ORDER BY name",
			)
			.all() as { name: string }[]
	).map((row) => row.name);
}
