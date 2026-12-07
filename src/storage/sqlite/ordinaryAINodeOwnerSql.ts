/** Correlates an ordinary Actor Conversation to a real Graph AINode NodeRun. */
export const ORDINARY_AI_NODE_OWNER_SQL = `(actor.actor_kind = 'ordinary' AND EXISTS (
          SELECT 1 FROM turns ai_turn
          JOIN node_runs ai_node ON ai_node.node_run_id = ai_turn.node_run_id
          JOIN flow_runs ai_flow ON ai_flow.flow_run_id = ai_node.flow_run_id
          JOIN graph_snapshots ai_snapshot ON ai_snapshot.graph_snapshot_id = ai_flow.graph_snapshot_id
          JOIN json_each(ai_snapshot.graph_json, '$.graph.nodes') ai_graph_node
            ON json_extract(ai_graph_node.value, '$.graph_node_id') = ai_node.graph_node_id
          WHERE ai_turn.conversation_id = conversation.conversation_id
            AND ai_turn.actor_id = actor.actor_id
            AND json_extract(ai_graph_node.value, '$.kind') = 'AINode'
        ))`;
