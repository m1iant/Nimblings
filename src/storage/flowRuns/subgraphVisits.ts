import type { GraphDefinition } from "../../graph";
import type { StorageReader } from "../types";

export type SubgraphVisitRecord = {
	call_site_id: string;
	call_path: string[];
	source_graph_id: string;
	source_graph_name: string;
	source_preview_id: string;
	source_snapshot_id: string;
	visit_ordinal: number;
	enter_node_id: string;
	enter_node_run_id: string;
	exit_node_id?: string;
	exit_node_run_id?: string;
	status: "running" | "succeeded" | "failed" | "interrupted";
	started_event_seq: number;
	ended_event_seq?: number;
	node_run_ids: string[];
};

type NodeRunRow = {
	node_run_id: string;
	graph_node_id: string;
	attempt: number;
	status: string;
	ready_event_seq: number | null;
	terminal_at: string | null;
};

/**
 * Derive durable SubgraphVisit intervals for a FlowRun directly from persisted
 * `node_runs` of compiler-generated SubgraphEnter / SubgraphExit boundary nodes.
 */
export function readFlowRunSubgraphVisits(
	db: StorageReader,
	flowRunId: string,
	graph: GraphDefinition,
): SubgraphVisitRecord[] {
	const enterByNodeId = new Map<string, NonNullable<(typeof graph.nodes)[number]["subgraph_boundary"]>>();
	const exitByNodeId = new Map<string, NonNullable<(typeof graph.nodes)[number]["subgraph_boundary"]>>();
	const originByNodeId = new Map<string, NonNullable<(typeof graph.nodes)[number]["subgraph_origin"]>>();
	for (const node of graph.nodes) {
		if (node.subgraph_boundary?.role === "enter") enterByNodeId.set(node.graph_node_id, node.subgraph_boundary);
		if (node.subgraph_boundary?.role === "exit") exitByNodeId.set(node.graph_node_id, node.subgraph_boundary);
		if (node.subgraph_origin) originByNodeId.set(node.graph_node_id, node.subgraph_origin);
	}
	if (enterByNodeId.size === 0) return [];
	const rows = db.sqlite.prepare(`
		SELECT node_run_id, graph_node_id, attempt, status, ready_event_seq, terminal_at
		FROM node_runs
		WHERE flow_run_id=?
		ORDER BY COALESCE(ready_event_seq, 2147483647), attempt, node_run_id
	`).all(flowRunId) as NodeRunRow[];
	const visits: SubgraphVisitRecord[] = [];
	const openByCallPath = new Map<string, SubgraphVisitRecord>();
	const countByCallPath = new Map<string, number>();
	for (const row of rows) {
		const enter = enterByNodeId.get(row.graph_node_id);
		if (enter) {
			const key = enter.call_path.join("/");
			const ordinal = (countByCallPath.get(key) ?? 0) + 1;
			countByCallPath.set(key, ordinal);
			const visit: SubgraphVisitRecord = {
				call_site_id: enter.call_site_id,
				call_path: [...enter.call_path],
				source_graph_id: enter.target_graph_id,
				source_graph_name: enter.target_graph_name,
				source_preview_id: enter.target_preview_id,
				source_snapshot_id: enter.target_snapshot_id,
				visit_ordinal: ordinal,
				enter_node_id: row.graph_node_id,
				enter_node_run_id: row.node_run_id,
				status: row.status === "failed" ? "failed" : row.status === "cancelled" || row.status === "interrupted" ? "interrupted" : "running",
				started_event_seq: row.ready_event_seq ?? 0,
				...(row.status === "failed" || row.status === "cancelled" || row.status === "interrupted"
					? { ended_event_seq: row.ready_event_seq ?? undefined }
					: {}),
				node_run_ids: [row.node_run_id],
			};
			visits.push(visit);
			if (visit.status === "running") openByCallPath.set(key, visit);
			for (let depth = 1; depth < enter.call_path.length; depth += 1) {
				const ancestor = openByCallPath.get(enter.call_path.slice(0, depth).join("/"));
				if (ancestor) ancestor.node_run_ids.push(row.node_run_id);
			}
			continue;
		}
		const exit = exitByNodeId.get(row.graph_node_id);
		if (exit) {
			const key = exit.call_path.join("/");
			const open = openByCallPath.get(key);
			if (open) {
				open.exit_node_id = row.graph_node_id;
				open.exit_node_run_id = row.node_run_id;
				open.node_run_ids.push(row.node_run_id);
				if (row.status === "succeeded") {
					open.status = "succeeded";
					open.ended_event_seq = row.ready_event_seq ?? undefined;
					openByCallPath.delete(key);
				} else if (row.status === "failed") {
					open.status = "failed";
					open.ended_event_seq = row.ready_event_seq ?? undefined;
					openByCallPath.delete(key);
				} else if (row.status === "cancelled" || row.status === "interrupted") {
					open.status = "interrupted";
					open.ended_event_seq = row.ready_event_seq ?? undefined;
					openByCallPath.delete(key);
				}
			}
			for (let depth = 1; depth < exit.call_path.length; depth += 1) {
				const ancestor = openByCallPath.get(exit.call_path.slice(0, depth).join("/"));
				if (ancestor) ancestor.node_run_ids.push(row.node_run_id);
			}
			continue;
		}
		const origin = originByNodeId.get(row.graph_node_id);
		if (origin) {
			// Attach to every open enclosing visit along the call_path prefix.
			for (let depth = 1; depth <= origin.call_path.length; depth += 1) {
				const prefixKey = origin.call_path.slice(0, depth).join("/");
				const open = openByCallPath.get(prefixKey);
				if (!open) continue;
				open.node_run_ids.push(row.node_run_id);
				if (row.status === "failed" && open.status === "running") {
					open.status = "failed";
					open.ended_event_seq = row.ready_event_seq ?? undefined;
				} else if ((row.status === "cancelled" || row.status === "interrupted") && open.status === "running") {
					open.status = "interrupted";
					open.ended_event_seq = row.ready_event_seq ?? undefined;
				}
			}
		}
	}
	return visits;
}

/**
 * Find the enclosing SubgraphEnter `node_run_id` that started the active visit
 * containing `graphNodeId` at or before `cutEventSeq`.
 */
export function findEnclosingSubgraphEnterNodeRun(
	db: StorageReader,
	flowRunId: string,
	graph: GraphDefinition,
	graphNodeId: string,
	cutEventSeq?: number,
): { node_run_id: string; graph_node_id: string; call_site_id: string; call_path: string[]; terminal_event_seq: number | null } | undefined {
	const node = graph.nodes.find((candidate) => candidate.graph_node_id === graphNodeId);
	const origin = node?.subgraph_origin;
	if (!origin) return undefined;
	const callPathKey = origin.call_path.join("/");
	const enterNode = graph.nodes.find(
		(candidate) =>
			candidate.subgraph_boundary?.role === "enter" &&
			candidate.subgraph_boundary.call_site_id === origin.call_site_id &&
			candidate.subgraph_boundary.call_path.join("/") === callPathKey,
	);
	if (!enterNode) return undefined;
	const row = (
		cutEventSeq !== undefined
			? db.sqlite.prepare(`
				SELECT node_run_id, graph_node_id, ready_event_seq
				FROM node_runs
				WHERE flow_run_id=? AND graph_node_id=? AND status='succeeded'
				  AND ready_event_seq IS NOT NULL AND ready_event_seq < ?
				ORDER BY ready_event_seq DESC, attempt DESC
				LIMIT 1
			`).get(flowRunId, enterNode.graph_node_id, cutEventSeq)
			: db.sqlite.prepare(`
				SELECT node_run_id, graph_node_id, ready_event_seq
				FROM node_runs
				WHERE flow_run_id=? AND graph_node_id=? AND status='succeeded'
				ORDER BY COALESCE(ready_event_seq, 0) DESC, attempt DESC
				LIMIT 1
			`).get(flowRunId, enterNode.graph_node_id)
	) as { node_run_id: string; graph_node_id: string; ready_event_seq: number | null } | undefined;
	if (!row) return undefined;
	return {
		node_run_id: row.node_run_id,
		graph_node_id: row.graph_node_id,
		call_site_id: origin.call_site_id,
		call_path: [...origin.call_path],
		terminal_event_seq: row.ready_event_seq,
	};
}
