import type { StorageTransaction, StorageReader } from "../types";

/** A Graph AINode Actor owns a NodeRun; spawned ordinary Agents do not. */
export function isGraphAINodeActorConversationInTx(tx: StorageReader, conversationId: string): boolean {
	return Boolean(tx.sqlite.prepare(`SELECT 1 FROM conversations conversation
		JOIN actors actor ON actor.actor_id=conversation.owner_actor_id AND actor.actor_kind='ordinary'
		JOIN turns turn_row ON turn_row.conversation_id=conversation.conversation_id
		JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
		JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
		JOIN json_each(snapshot.graph_json, '$.graph.nodes') graph_node
		  ON json_extract(graph_node.value, '$.graph_node_id')=node.graph_node_id
		WHERE conversation.conversation_id=? AND json_extract(graph_node.value, '$.kind')='AINode'
		LIMIT 1`).get(conversationId));
}
