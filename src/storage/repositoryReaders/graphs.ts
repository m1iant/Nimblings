import type { GraphRow, SessionDbHandle, StorageTransaction, StorageReader } from "../types";

export function readGraphSync(
	tx: StorageReader,
	graphId: string,
): GraphRow | null {
	const row = tx.sqlite
		.prepare("SELECT * FROM graphs WHERE graph_id = ?")
		.get(graphId) as GraphSqlRow | undefined;
	return row ? graphFromRow(row, tx.session.session_id) : null;
}

export async function listGraphs(db: StorageReader): Promise<GraphRow[]> {
	return listGraphsSync(db);
}

export function listGraphsSync(tx: StorageReader): GraphRow[] {
	return (tx.sqlite
		.prepare("SELECT * FROM graphs ORDER BY created_at, graph_id")
		.all() as GraphSqlRow[]).map((row) =>
		graphFromRow(row, tx.session.session_id),
	);
}

function graphFromRow(row: GraphSqlRow, sessionId: string): GraphRow {
	return {
		graph_id: row.graph_id,
		session_id: sessionId,
		selected_snapshot_id: row.selected_snapshot_id,
		created_at: row.created_at,
		updated_at: row.updated_at,
	};
}

type GraphSqlRow = {
	graph_id: string;
	selected_snapshot_id: string;
	created_at: string;
	updated_at: string;
};
