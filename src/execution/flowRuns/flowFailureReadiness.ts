import { readAttemptAncestorIds,readFlowRunAttemptLinksSync, type StorageReader } from "../../storage";
import type { SessionDbHandle } from "../../storage";

/**
 * Reads whether the latest attempt of any node is a terminal contradiction.
 * A failed Guard target remains transient while its selected predecessor
 * repair has already created a newer ready/running/succeeded source attempt.
 */
export function readDescendantFailure(
	db: StorageReader,
	flowRunId: string,
	/** Nodes inside parallel branches: a failure there ends only its branch, and the join reads it. */
	branchNodeIds: ReadonlySet<string> = new Set(),
): { node_run_id: string; graph_node_id: string; status: string } | undefined {
	const contradictory = (db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, node.status FROM node_runs node WHERE node.flow_run_id=?
			  AND node.status IN ('failed','cancelled','interrupted')
			  AND node.attempt=(
			    SELECT MAX(candidate.attempt) FROM node_runs candidate
			    WHERE candidate.flow_run_id=node.flow_run_id
			      AND candidate.graph_node_id=node.graph_node_id
			  )
			  AND NOT EXISTS (
			    SELECT 1 FROM guard_checks guard
			    JOIN events recorded
			      ON recorded.event_type='guard_check.recorded'
			     AND recorded.subject_kind='guard_check'
			     AND recorded.subject_id=guard.guard_check_id
			    JOIN node_runs source ON source.flow_run_id=node.flow_run_id
			     AND source.graph_node_id=json_extract(
			       guard.result_json, '$.repair.source_graph_node_id'
			     )
			    WHERE guard.node_run_id=node.node_run_id
			      AND json_extract(guard.result_json, '$.repair.selected')=1
			      AND source.ready_event_seq>recorded.event_seq
			      AND source.attempt=(
			        SELECT MAX(candidate.attempt) FROM node_runs candidate
			        WHERE candidate.flow_run_id=source.flow_run_id
			          AND candidate.graph_node_id=source.graph_node_id
			      )
			      AND source.status IN ('ready','running','succeeded')
			  )
		`)
		.all(flowRunId) as { node_run_id: string; graph_node_id: string; status: string }[]).filter((node) => !branchNodeIds.has(node.graph_node_id));
	const links=readFlowRunAttemptLinksSync(db,flowRunId);
	const active=db.sqlite.prepare(`SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND status IN ('pending','ready','running','waiting_input','waiting_agent','waiting_tool')`).all(flowRunId) as {node_run_id:string}[];
	const ancestors=new Set(active.flatMap(node=>readAttemptAncestorIds(links,node.node_run_id)));
	return contradictory.find(node=>!links.some(link=>link.triggering_node_run_id===node.node_run_id && ancestors.has(link.node_run_id)));
}

export function selectedGuardRepairTargetsNode(
	db: StorageReader,
	failedNodeRunId: string,
): boolean {
	return Boolean(
		db.sqlite
			.prepare(`
				SELECT 1 FROM guard_checks
				WHERE node_run_id=?
				  AND json_extract(result_json, '$.repair.selected')=1
				  AND json_extract(result_json, '$.repair.kind')='repair_predecessor'
				LIMIT 1
			`)
			.get(failedNodeRunId),
	);
}
