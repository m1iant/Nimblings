import { resolveWorkCountLimit } from "../../core";
import { createNodeRunInTx } from "./nodeRunWriter";
import { linkFlowRunAttemptInTx } from "./flowAttemptLinks";
import { checkNodeWorkAdmissionSync, readNodeWorkCountSync } from "./nodeWorkCountPolicy";
import { nodeUserInterruptBoundarySql } from "./flowReopenPolicy";
import type { StorageTransaction } from "../types";

type Source = Pick<StorageTransaction, "sqlite">;
export type FlowRunReopenRetryFact = {
	old_node_run_id: string; graph_node_id: string; attempt: number;
	epoch_id: string; pause_event_seq: number; reason: "host_reopen"
};

/** Pending members in original pause/member order. Consumed links and terminal Flows are history only. */
export function readFlowRunReopenRetryFactsSync(source: Source, flowRunId: string): FlowRunReopenRetryFact[] {
	return source.sqlite.prepare(`SELECT n.node_run_id AS old_node_run_id,n.graph_node_id,n.attempt,
 json_extract(e.payload_json,'$.epoch_id') AS epoch_id,e.event_seq AS pause_event_seq,'host_reopen' AS reason
 FROM events e JOIN flow_runs f ON f.flow_run_id=e.subject_id,json_each(e.payload_json,'$.retry_node_run_ids') member
 JOIN node_runs n ON n.node_run_id=member.value AND n.flow_run_id=f.flow_run_id
 WHERE f.flow_run_id=? AND f.status IN ('pausing','paused') AND e.event_type='flow_run.paused'
 AND json_extract(e.payload_json,'$.reason')='host_reopen'
 AND NOT EXISTS(SELECT 1 FROM events consumed WHERE consumed.event_type='node_run.attempt_linked'
 AND json_extract(consumed.payload_json,'$.kind')='host_reopen' AND json_extract(consumed.payload_json,'$.previous_node_run_id')=n.node_run_id)
 ORDER BY e.event_seq,CAST(member.key AS INTEGER)`).all(flowRunId) as FlowRunReopenRetryFact[];
}

/** All admission checks precede every successor/confirmation write in the command's transaction. */
export function claimFlowRunReopenRetriesInTx(tx: StorageTransaction, flowRunId: string, at: string, maxFlowRunEntries?: number | null) {
	const members = readFlowRunReopenRetryFactsSync(tx, flowRunId);
	if (members.length === 0) return undefined;
	const limit = resolveWorkCountLimit(maxFlowRunEntries);
	if (limit !== null && readNodeWorkCountSync(tx, flowRunId).execution_count + members.length > limit)
		return { code: "flow_execution_limit", message: "Continue requires enough execution budget for every interrupted attempt." };
	for (const member of members) {
		const valid = tx.sqlite.prepare(`SELECT 1 FROM node_runs n WHERE n.node_run_id=? AND n.status='interrupted'
 AND NOT ${nodeUserInterruptBoundarySql("n.node_run_id")}
 AND NOT EXISTS(SELECT 1 FROM node_runs newer WHERE newer.flow_run_id=n.flow_run_id AND newer.graph_node_id=n.graph_node_id AND newer.attempt>n.attempt)`).get(member.old_node_run_id);
		if (!valid) return { code: "flow_host_reopen_member_stale", message: `Interrupted attempt ${member.old_node_run_id} is no longer available for Continue.` };
		const blocked = checkNodeWorkAdmissionSync(tx, { flow_run_id: flowRunId, graph_node_id: member.graph_node_id, max_flow_entries: maxFlowRunEntries });
		if (blocked) return { code: blocked.reason, message: `Continue is blocked by ${blocked.reason}.` };
	}
	for (const member of members) {
		const fresh = createNodeRunInTx(tx, { flow_run_id: flowRunId, graph_node_id: member.graph_node_id, attempt: member.attempt + 1, status: "ready", created_at: at });
		linkFlowRunAttemptInTx(tx, { node_run_id: fresh.node_run_id, previous_node_run_id: member.old_node_run_id, kind: "host_reopen", cause_event_seq: member.pause_event_seq, created_at: at });
	}
	return undefined;
}

/** Request-only provenance, stable through model retries and checkpoints; never copied into durable conversation history. */
export function readFlowRunHostReopenOpeningSync(source: Source, nodeRunId: string) {
	const row = source.sqlite.prepare(`SELECT e.event_seq,e.payload_json,pause.event_seq AS pause_event_seq,
 json_extract(pause.payload_json,'$.epoch_id') AS epoch_id,s.graph_json,n.graph_node_id
 FROM events e JOIN node_runs n ON n.node_run_id=e.subject_id JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
 JOIN graph_snapshots s ON s.graph_snapshot_id=f.graph_snapshot_id JOIN events pause ON pause.event_seq=e.caused_by_event_seq
 WHERE e.subject_id=? AND e.event_type='node_run.attempt_linked' AND json_extract(e.payload_json,'$.kind')='host_reopen'`).get(nodeRunId) as
		{ event_seq: number; payload_json: string; pause_event_seq: number; epoch_id: string; graph_json: string; graph_node_id: string } | undefined;
	if (!row) return undefined;
	const node = JSON.parse(row.graph_json).graph.nodes.find((n: { graph_node_id: string }) => n.graph_node_id === row.graph_node_id);
	if (node?.kind !== "AINode") return undefined;
	return {
		previous_node_run_id: JSON.parse(row.payload_json).previous_node_run_id as string,
		epoch_id: row.epoch_id, pause_event_seq: row.pause_event_seq, conversation_scope: node.config.conversation_scope === "visit" ? "visit" as const : "run" as const
	};
}
