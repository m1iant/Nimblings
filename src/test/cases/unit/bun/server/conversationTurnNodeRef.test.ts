import { describe, expect, it } from "vitest";

import { getConversationTurnPageRoute } from "../../../../../server";
import { createAINodeTurn, createNodeRun, startNodeRun } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { freshConversationContext } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { createRunningGraphNodeFixture } from "../../../../support/harnesses/appServerHarness";

describe("Graph node shown on a node-owned Turn", () => {
	it("names the node by its authored label, falls back to the node ID when unlabeled, and still names a node missing from the graph", async () => {
		const { db, context } = await freshConversationContext();
		const draft = createGraphFixtureBuilder()
			.start("start")
			.aiNode("labeled_step", { context_mode: "fresh", label: "Ledger reviewer", initial_prompt: "Review the ledger." })
			.aiNode("unlabeled_step", { context_mode: "fresh", initial_prompt: "Summarize the ledger." })
			.end("end")
			.edge("e_start_labeled", "start", "labeled_step")
			.edge("e_labeled_unlabeled", "labeled_step", "unlabeled_step")
			.edge("e_unlabeled_end", "unlabeled_step", "end")
			.build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot_node_ref", flowRunId: "flow_node_ref",
			nodeRunId: "node_run_labeled", graphNodeId: "labeled_step", draft,
		});
		// Storage refuses a NodeRun for a node the snapshot lacks; node_run_missing is created on the
		// unused End node and its graph_node_id is rewritten below, after its Turn exists.
		for (const [nodeRunId, graphNodeId] of [["node_run_unlabeled", "unlabeled_step"], ["node_run_missing", "end"]] as const) {
			createNodeRun(db, { node_run_id: nodeRunId, flow_run_id: "flow_node_ref", graph_node_id: graphNodeId, status: "ready", created_at: "2026-09-03T00:00:01.000Z" });
			startNodeRun(db, nodeRunId, "2026-09-03T00:00:01.000Z");
		}
		const cases = [
			{ nodeRunId: "node_run_labeled", expected: { flow_run_id: "flow_node_ref", graph_name: "Fixture snapshot_node_ref", graph_node_id: "labeled_step", node_label: "Ledger reviewer" } },
			{ nodeRunId: "node_run_unlabeled", expected: { flow_run_id: "flow_node_ref", graph_name: "Fixture snapshot_node_ref", graph_node_id: "unlabeled_step", node_label: "unlabeled_step" } },
			// The node is missing, but its Flow still identifies the owning Graph snapshot.
			{ nodeRunId: "node_run_missing", expected: { flow_run_id: "flow_node_ref", graph_name: "Fixture snapshot_node_ref", graph_node_id: "missing_step", node_label: "missing_step" } },
		];
		for (const [index, { nodeRunId, expected }] of cases.entries()) {
			createAINodeTurn(db, {
				node_run_id: nodeRunId, prompt: "Do the step.",
				conversation_id: `conversation_${nodeRunId}`, input_item_id: `input_${nodeRunId}`,
				turn_id: `turn_${nodeRunId}`, created_at: `2026-09-03T00:00:0${index + 2}.000Z`,
			});
			if (nodeRunId === "node_run_missing") rewriteGraphNodeId(db, nodeRunId, "missing_step");
			const response = await getConversationTurnPageRoute(context, {
				sessionId: context.sessionId, conversationId: `conversation_${nodeRunId}`, turnId: `turn_${nodeRunId}`,
			});
			if (response.body.status !== "ok") throw new Error(`expected the Turn page of ${nodeRunId}`);
			expect(response.body.turn.node_ref, nodeRunId).toEqual(expected);
		}
	});
});

function rewriteGraphNodeId(db: Awaited<ReturnType<typeof freshConversationContext>>["db"], nodeRunId: string, graphNodeId: string): void {
	const triggers = db.sqlite
		.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='node_runs' AND sql LIKE '%UPDATE%'")
		.all() as Array<{ name: string; sql: string }>;
	for (const trigger of triggers) db.sqlite.exec(`DROP TRIGGER ${trigger.name}`);
	db.sqlite.prepare("UPDATE node_runs SET graph_node_id=? WHERE node_run_id=?").run(graphNodeId, nodeRunId);
	for (const trigger of triggers) db.sqlite.exec(trigger.sql);
}
