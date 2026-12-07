import type {
	SessionDbHandle,
	StorageTransaction,
	GraphSnapshotRecord,
	StorageReader,
} from "../types";
import type {
	GraphExecutionProfile,
	GraphDefinition,
} from "../../graph";
import {
	validatedGraphSnapshotFromRow,
	type GraphSnapshotSqlRow,
} from "./validatedGraphSnapshotCache";

/** A Flow of any revision of this Graph that has not reached a terminal status (paused and waiting states count as active). */
export function readGraphActiveFlowRun(
	source: { sqlite: SessionDbHandle["sqlite"] },
	graphId: string,
): { flow_run_id: string; status: string } | undefined {
	return (source.sqlite
		.prepare(`
			SELECT run.flow_run_id, run.status FROM flow_runs run
			JOIN graph_snapshots snap ON snap.graph_snapshot_id = run.graph_snapshot_id
			WHERE snap.graph_id = ?
			  AND run.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
			ORDER BY run.created_at LIMIT 1
		`)
		.get(graphId) as { flow_run_id: string; status: string } | null | undefined) ?? undefined;
}

/**
 * Read model for one immutable GraphSnapshot. Pages may call it a
 * GraphVersion; that is this same object, not a second identity or a durable
 * Preview/Version record.
 */
export type MaterializedGraphSnapshot = GraphSnapshotRecord & {
	name: string;
	execution_profile: GraphExecutionProfile;
	graph: GraphDefinition;
};

export function readGraphSnapshotSync(
	tx: StorageReader,
	graphSnapshotId: string,
): GraphSnapshotRecord | null {
	const row = tx.sqlite
		.prepare(`
			SELECT graph_snapshot_id, graph_id, revision_no,
			       graph_json, created_at
			FROM graph_snapshots
			WHERE graph_snapshot_id = ?
		`)
		.get(graphSnapshotId) as GraphSnapshotSqlRow | undefined;
	return row ? validatedGraphSnapshotFromRow(tx.sqlite, row) : null;
}

export function listGraphSnapshotsSync(
	tx: StorageReader,
	graphId: string,
): GraphSnapshotRecord[] {
	return (
		tx.sqlite
			.prepare(`
				SELECT graph_snapshot_id, graph_id, revision_no,
				       graph_json, created_at
				FROM graph_snapshots
				WHERE graph_id = ?
				ORDER BY revision_no, graph_snapshot_id
			`)
			.all(graphId) as GraphSnapshotSqlRow[]
	).map((row) => validatedGraphSnapshotFromRow(tx.sqlite, row));
}

export function readSelectedGraphSnapshotSync(
	tx: StorageReader,
	graphId: string,
): GraphSnapshotRecord | null {
	const row = tx.sqlite
		.prepare(`
			SELECT snapshot.graph_snapshot_id, snapshot.graph_id,
			       snapshot.revision_no, snapshot.graph_json, snapshot.created_at
			FROM graphs graph
			JOIN graph_snapshots snapshot
			  ON snapshot.graph_id = graph.graph_id
			 AND snapshot.graph_snapshot_id = graph.selected_snapshot_id
			WHERE graph.graph_id = ?
		`)
		.get(graphId) as GraphSnapshotSqlRow | undefined;
	return row ? validatedGraphSnapshotFromRow(tx.sqlite, row) : null;
}

export function materializeGraphSnapshotSync(
	tx: StorageReader,
	graphSnapshotId: string,
): MaterializedGraphSnapshot {
	const snapshot = readGraphSnapshotSync(tx, graphSnapshotId);
	if (!snapshot)
		throw new Error(`graph_snapshot_not_found: ${graphSnapshotId}`);
	return {
		...snapshot,
		name: snapshot.document.name,
		execution_profile: snapshot.document.execution_profile,
		graph: snapshot.document.graph,
	};
}
