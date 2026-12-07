import { flowTeammatesBusyDetailsSchema, type FlowRunFailure } from "../../core";
import type { SessionDbHandle } from "../types";

/** Only the latest settled Run of each Graph can supply its failure reminder. */
export function readLatestFailedFlowRunsSync(source: Pick<SessionDbHandle, "sqlite">): Map<string, FlowRunFailure> {
	const rows = source.sqlite.prepare(`
		SELECT * FROM (
			SELECT target_graph_id, target_graph_snapshot_id, command_id, status, failure_code, failure_json, terminal_at,
			       ROW_NUMBER() OVER (PARTITION BY target_graph_id ORDER BY queue_seq DESC, command_id DESC) AS position
			FROM commands WHERE command_type='graph.run' AND queue_scope='session:flow' AND status IN ('applied','failed','cancelled')
		) WHERE position=1 AND status='failed'
	`).all() as Array<{target_graph_id:string;target_graph_snapshot_id:string|null;command_id:string;failure_code:string;failure_json:string|null;terminal_at:string}>;
	return new Map(rows.map(row => {
		const failure: FlowRunFailure = {command_id:row.command_id,failure_code:row.failure_code,message:"The Run could not start.",terminal_at:row.terminal_at,
			...(row.target_graph_snapshot_id ? {graph_version_id:row.target_graph_snapshot_id} : {})};
		if (row.failure_json) {
			const stored: unknown = JSON.parse(row.failure_json);
			if (stored && typeof stored === "object" && "message" in stored && typeof stored.message === "string") failure.message = stored.message;
			if (row.failure_code === "flow_teammates_busy" && stored && typeof stored === "object" && "details" in stored) {
				const parsed = flowTeammatesBusyDetailsSchema.safeParse(stored.details);
				if (parsed.success) failure.details = parsed.data;
			}
		}
		return [row.target_graph_id,failure];
	}));
}
