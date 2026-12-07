import { parseGraphSnapshot } from "../graphs/graphSnapshotCodec";
import type { SessionDbHandle } from "../types";

type Source = { sqlite: SessionDbHandle["sqlite"] };

/** What a graph binds: its Teammates' contract refs and the Teammate each AINode executes as. An anonymous AINode binds none. */
export type TeammateBindingGraph = {
	contract: { teammate_refs: ReadonlyArray<{ teammateId: string }> };
	nodes: ReadonlyArray<{ kind: string; teammate_ref?: { teammateId: string } | null }>;
};

/** The Teammates a graph binds, each once, in the order they first appear. The contract's refs count even if no node uses them yet. */
export function graphBoundTeammateIds(graph: TeammateBindingGraph): string[] {
	const ids = new Set<string>();
	for (const node of graph.nodes) {
		if (node.kind === "AINode" && node.teammate_ref) ids.add(node.teammate_ref.teammateId);
	}
	for (const ref of graph.contract.teammate_refs) ids.add(ref.teammateId);
	return [...ids];
}

/** The Teammates a stored Snapshot's graph binds (empty when the Snapshot does not exist). */
export function readSnapshotBoundTeammateIds(source: Source, graphSnapshotId: string): string[] {
	const row = source.sqlite
		.prepare("SELECT graph_json FROM graph_snapshots WHERE graph_snapshot_id=?")
		.get(graphSnapshotId) as { graph_json: string } | undefined | null;
	if (!row) return [];
	return graphBoundTeammateIds(parseGraphSnapshot(JSON.parse(row.graph_json)).graph);
}

/** FlowRuns that have not reached a terminal status (paused, waiting and recovering ones included), with their Snapshot. */
export function readOpenFlowRuns(source: Source): Array<{ flow_run_id: string; graph_snapshot_id: string; status: string }> {
	return source.sqlite
		.prepare("SELECT flow_run_id, graph_snapshot_id, status FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted') ORDER BY created_at, flow_run_id")
		.all() as Array<{ flow_run_id: string; graph_snapshot_id: string; status: string }>;
}
