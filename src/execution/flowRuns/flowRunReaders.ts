import type { GraphVariableDecl } from "../../graph";
import type { SessionDbHandle, StorageReader } from "../../storage";

export function configuredVariableNames(
	configured: readonly string[] | undefined,
	declarations: readonly GraphVariableDecl[],
): string[] {
	const selected =
		configured && configured.length > 0
			? configured
			: declarations.map((variable) => variable.name);
	return [...new Set(selected)];
}

export function readFlowRun(db: StorageReader, flowRunId: string) {
	return db.sqlite
		.prepare(`
			SELECT flow.flow_run_id, flow.graph_snapshot_id, flow.status,
			  snapshot.graph_json
			FROM flow_runs flow JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE flow.flow_run_id=?
		`)
		.get(flowRunId) as
		| {
				flow_run_id: string;
				graph_snapshot_id: string;
				status: string;
				graph_json: string;
		  }
		| undefined;
}
