import type { SessionDbHandle, StorageReader } from "../../../storage";

export function readNormalizedNodeStatus(
	db: StorageReader,
	nodeRunId: string,
): string | undefined {
	return (
		db.sqlite
			.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
			.get(nodeRunId) as { status: string } | undefined
	)?.status;
}

export function readFlowRunStatus(
	db: StorageReader,
	flowRunId: string,
): string | undefined {
	return (
		db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string } | undefined
	)?.status;
}

export function readNodeResultOwner(
	db: StorageReader,
	nodeResultId: string,
): string {
	const row = db.sqlite
		.prepare("SELECT node_run_id FROM node_results WHERE node_result_id=?")
		.get(nodeResultId) as { node_run_id: string } | undefined;
	if (!row) throw new Error(`NodeResult not found: ${nodeResultId}`);
	return row.node_run_id;
}
