import type {
	GraphVersionRow,
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	listGraphSnapshotsSync,
	readGraphSnapshotSync,
} from "../graphs/graphSnapshotReader";

/**
 * Compatibility vocabulary only: GraphVersion id is exactly the
 * immutable GraphSnapshot id. No second durable Version fact is consulted.
 */
export async function readGraphVersion(
	db: StorageReader,
	graphVersionId: string,
): Promise<GraphVersionRow | null> {
	return readGraphVersionSync(db, graphVersionId);
}

export function readGraphVersionSync(
	tx: StorageReader,
	graphVersionId: string,
): GraphVersionRow | null {
	const snapshot = readGraphSnapshotSync(tx, graphVersionId);
	return snapshot ? graphVersionFromSnapshot(snapshot) : null;
}

/** Immutable GraphSnapshot data admitted only by its normalized Event prefix. */
export function readGraphVersionAtEventSeqSync(
	tx: StorageReader,
	graphVersionId: string,
	throughEventSeq: number,
): GraphVersionRow | null {
	const admitted = tx.sqlite
		.prepare(`
			SELECT 1
			FROM graph_snapshots snapshot
			JOIN events created
			  ON created.subject_kind='graph_snapshot'
			 AND created.subject_id=snapshot.graph_snapshot_id
			 AND created.event_type='graph.snapshot_created'
			 AND created.event_seq<=@snapshot_event_seq
			 AND json_extract(created.payload_json, '$.graph_id')=snapshot.graph_id
			 AND json_extract(created.payload_json, '$.revision_no')=snapshot.revision_no
			WHERE snapshot.graph_snapshot_id=@graph_snapshot_id
			  AND EXISTS (
			    SELECT 1 FROM events graph_created
			    WHERE graph_created.subject_kind='graph'
			      AND graph_created.subject_id=snapshot.graph_id
			      AND graph_created.event_type='graph.created'
			      AND graph_created.event_seq<=@snapshot_event_seq
			  )
			LIMIT 1
		`)
		.get({
			graph_snapshot_id: graphVersionId,
			snapshot_event_seq: throughEventSeq,
		});
	return admitted ? readGraphVersionSync(tx, graphVersionId) : null;
}

export async function listGraphVersions(
	db: StorageReader,
	input: { graph_id?: string } = {},
): Promise<GraphVersionRow[]> {
	return listGraphVersionsSync(db, input);
}

export function listGraphVersionsSync(
	tx: StorageReader,
	input: { graph_id?: string } = {},
): GraphVersionRow[] {
	if (input.graph_id) {
		return listGraphSnapshotsSync(tx, input.graph_id).map(
			graphVersionFromSnapshot,
		);
	}
	const rows = tx.sqlite
		.prepare(`
			SELECT graph_snapshot_id
			FROM graph_snapshots
			ORDER BY graph_id, revision_no, graph_snapshot_id
		`)
		.all() as Array<{ graph_snapshot_id: string }>;
	return rows.map((row) => {
		const snapshot = readGraphSnapshotSync(tx, row.graph_snapshot_id);
		if (!snapshot) {
			throw new Error(`graph_snapshot_not_found: ${row.graph_snapshot_id}`);
		}
		return graphVersionFromSnapshot(snapshot);
	});
}

function graphVersionFromSnapshot(
	snapshot: NonNullable<ReturnType<typeof readGraphSnapshotSync>>,
): GraphVersionRow {
	return {
		graph_version_id: snapshot.graph_snapshot_id,
		graph_id: snapshot.graph_id,
		revision_ordinal: snapshot.revision_no,
		name: snapshot.document.name,
		execution_profile_json: snapshot.document.execution_profile,
		graph_payload_json: snapshot.document.graph,
		created_at: snapshot.created_at,
	};
}
