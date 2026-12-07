import type { StorageTransaction } from "../types";

/** Exact latest user Interrupt, including the foreground cleanup's captured descendant Turns.
 * Shared by the sample, recovery, Continue and immutable-event validators. An older Interrupt
 * never exempts a subsequent real user-reply Turn on the same attempt. */
export function nodeUserInterruptBoundarySql(nodeExpr: string): string {
	return `EXISTS (
 SELECT 1 FROM commands interrupt_i JOIN turns interrupt_old ON interrupt_old.turn_id=interrupt_i.target_turn_id
 JOIN node_runs interrupt_owner ON interrupt_owner.node_run_id=interrupt_old.node_run_id
 JOIN events interrupt_fence ON interrupt_fence.event_type='turn.terminal' AND interrupt_fence.subject_kind='turn' AND interrupt_fence.subject_id=interrupt_old.turn_id
 JOIN events interrupt_observed ON interrupt_observed.event_type='conversation.interrupt_cleanup_observed' AND interrupt_observed.subject_kind='command' AND interrupt_observed.subject_id=interrupt_i.command_id
 WHERE interrupt_i.command_type='conversation.interrupt' AND interrupt_i.status='applied'
 AND interrupt_i.target_conversation_id=interrupt_old.conversation_id AND interrupt_old.status='interrupted'
 AND json_extract(interrupt_fence.payload_json,'$.stopped_by.kind')='user'
 AND json_extract(interrupt_fence.payload_json,'$.status')='interrupted'
 AND interrupt_old.turn_id=(SELECT interrupt_latest.turn_id FROM turns interrupt_latest WHERE interrupt_latest.node_run_id=interrupt_owner.node_run_id ORDER BY interrupt_latest.turn_ordinal DESC LIMIT 1)
 AND json_extract(interrupt_observed.payload_json,'$.old_turn_id')=interrupt_old.turn_id
 AND json_extract(interrupt_observed.payload_json,'$.fence_event_seq')=interrupt_fence.event_seq
 AND json_extract(interrupt_observed.payload_json,'$.conversation_id')=interrupt_old.conversation_id
 AND json_extract(interrupt_observed.payload_json,'$.node_run_id')=interrupt_owner.node_run_id
 AND json_extract(interrupt_observed.payload_json,'$.flow_run_id')=interrupt_owner.flow_run_id
 AND json_extract(interrupt_observed.payload_json,'$.attempt')=interrupt_owner.attempt
 AND (interrupt_owner.node_run_id=${nodeExpr} OR EXISTS (SELECT 1 FROM json_each(interrupt_observed.payload_json,'$.turn_ids') interrupt_child
 JOIN turns interrupt_descendant ON interrupt_descendant.turn_id=interrupt_child.value WHERE interrupt_descendant.node_run_id=${nodeExpr})))`;
}

/** Snapshot before cleanup. Only genuinely unfinished execution is a retry member;
 * a ready node, answered Turn waiting for a reply or durable questionnaire is not execution lost. */
export function readHostCutNodeRunIdsSync(source: Pick<StorageTransaction, "sqlite">): string[] {
	const rows = source.sqlite.prepare(`SELECT n.node_run_id,n.graph_node_id,s.graph_json,
 (SELECT t.status FROM turns t WHERE t.node_run_id=n.node_run_id ORDER BY t.turn_ordinal DESC LIMIT 1) AS turn_status,
 EXISTS(SELECT 1 FROM tool_invocations tool JOIN operations op ON op.operation_id=tool.tool_invocation_id
 WHERE tool.direct_node_run_id=n.node_run_id AND op.operation_status='finished' AND op.outcome='success') AS trusted_tool
 FROM node_runs n JOIN flow_runs f ON f.flow_run_id=n.flow_run_id JOIN graph_snapshots s ON s.graph_snapshot_id=f.graph_snapshot_id
 WHERE f.status NOT IN ('succeeded','failed','cancelled','interrupted')
 AND n.status IN ('running','waiting_input','waiting_agent','waiting_tool','paused')
 AND NOT EXISTS (SELECT 1 FROM node_results r WHERE r.node_run_id=n.node_run_id)
 AND NOT ${nodeUserInterruptBoundarySql("n.node_run_id")}
 ORDER BY n.rowid`).all() as Array<{ node_run_id: string; graph_node_id: string; graph_json: string; turn_status: string | null; trusted_tool: number }>;
	return rows.flatMap(row => {
		const graph = JSON.parse(row.graph_json).graph;
		const node = graph.nodes.find((n: { graph_node_id: string }) => n.graph_node_id === row.graph_node_id);
		if (!node || node.kind === "InputNode") return [];
		if (node.kind === "AINode") return row.turn_status && ["queued", "running", "waiting_agent", "waiting_tool", "pausing"].includes(row.turn_status) ? [row.node_run_id] : [];
		if ((node.kind === "ShellNode" || node.kind === "ToolNode") && row.trusted_tool && !node.output_guard) return [];
		return [row.node_run_id];
	});
}
