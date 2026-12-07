import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
} from "../../../../storage";
import { appendAcceptedItemInTx } from "../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../storage/conversations/turnWriter";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../index";
import { addTeammate, type TeammateHandle, type IdleWorld } from "./teammateIdleFixture";

/** A Turn of a named Teammate that belongs to a graph node visit (a running Flow), as a node's AINode runs it. */
export function addNodeTurn(world: IdleWorld, teammateId = "noder"): { turnId: string; teammate: TeammateHandle } {
	const teammate = addTeammate(world, teammateId);
	const graph = createGraphFixtureBuilder().start("start").shellNode("shell_node", { command: "echo node" }).end("end")
		.edge("edge_start", "start", "shell_node").edge("edge_end", "shell_node", "end").build();
	createGraphWithSnapshot(world.db, { graph_id: "graph_nt", graph_snapshot_id: "snapshot_nt", graph_json: graphSnapshotDocument(graph) });
	createFlowRun(world.db, { flow_run_id: "flow_nt", graph_snapshot_id: "snapshot_nt", created_at: world.tick() });
	markFlowRunRunning(world.db, "flow_nt", world.tick());
	createNodeRun(world.db, { node_run_id: "node_run_nt", flow_run_id: "flow_nt", graph_node_id: "shell_node", status: "ready", created_at: world.tick() });
	startNodeRun(world.db, "node_run_nt", world.tick());
	world.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, { item_id: "item_in_node_nt", conversation_id: teammate.conversationId, item_kind: "user_input", text_body: "Node work.", created_at: world.tick() });
		createTurnInTx(tx, { turn_id: "turn_in_node_nt", conversation_id: teammate.conversationId, input_item_id: item.item_id, actor_id: teammate.actorId, execution_teammate_id: teammate.teammateId, node_run_id: "node_run_nt", created_at: world.tick() });
	});
	startTurn(world.db, "turn_in_node_nt", world.tick());
	return { turnId: "turn_in_node_nt", teammate: teammate };
}
