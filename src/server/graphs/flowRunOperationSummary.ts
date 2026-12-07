import type { SessionDbHandle } from "../../storage";
import type { FlowRunOperationDTO } from "../operations/operationRouteContracts";

/** Current read projection of the exact Run command owned by each Captain tool call. */
export function readFlowRunOperationSummaries(
	db: Pick<SessionDbHandle, "sqlite">,
	operationIds: readonly string[],
): Map<string, FlowRunOperationDTO> {
	const result = new Map<string, FlowRunOperationDTO>();
	for (let offset = 0; offset < operationIds.length; offset += 500) {
		const ids = operationIds.slice(offset, offset + 500);
		const rows = db.sqlite.prepare(`
			SELECT tool.tool_invocation_id, command.target_graph_id AS graph_id,
			  command.status AS command_status, flow.flow_run_id, flow.status AS flow_status,
			  json_extract(snapshot.graph_json, '$.name') AS graph_name, snapshot.revision_no AS graph_revision
			FROM tool_invocations tool
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns captain_turn ON captain_turn.turn_id=call.turn_id
			JOIN actors actor ON actor.actor_id=captain_turn.actor_id AND actor.actor_kind='captain'
			JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
			JOIN commands command ON command.command_type='graph.run'
			  AND command.client_command_id='captain_run_' || captain_turn.turn_id || '_' || call.model_call_id || '_' || json_extract(source.json_body,'$.model_tool_call_id')
			LEFT JOIN flow_runs flow ON flow.flow_run_id=command.applied_flow_run_id
			LEFT JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			  AND snapshot.graph_id=command.target_graph_id
			WHERE tool.tool_id='tool:graph.run' AND tool.tool_invocation_id IN (${ids.map(() => "?").join(",")})
		`).all(...ids) as Array<{
			tool_invocation_id: string; graph_id: string; command_status: string;
			flow_run_id: string | null; flow_status: string | null; graph_name: string | null;
			graph_revision: number | null;
		}>;
		for (const row of rows) {
			if (row.command_status === "applied") {
				if (!row.flow_run_id || !row.flow_status || !row.graph_name) continue;
				result.set(row.tool_invocation_id, {
					graph_id: row.graph_id, graph_name: row.graph_name,
					...(row.graph_revision !== null ? { graph_revision: row.graph_revision } : {}),
					flow_run_id: row.flow_run_id, status: row.flow_status, execution_phase: "execution",
				});
			} else {
				result.set(row.tool_invocation_id, {
					graph_id: row.graph_id, status: row.command_status, execution_phase: "admission",
				});
			}
		}
	}
	return result;
}
