import { readCaptainFlowRunWatchSync } from "../flowRuns/flowAttentionFactOwner";
import type { BackgroundOwnerFact } from "../notices/backgroundNoticeFacts";
import type { SessionDbHandle } from "../types";

export type BackgroundFlowRunFact = {
	flow_run_id: string; graph_id: string; title: string; state: string; created_at: string;
	started_by: "captain_graph_run" | "user_run" | "restart" | "unknown"; recipient: BackgroundOwnerFact;
};

/** A Flow is in the background when no live Captain graph.run is waiting for it. */
export function readBackgroundFlowRunFactsSync(source: Pick<SessionDbHandle, "sqlite">): BackgroundFlowRunFact[] {
	const captainConversation = source.sqlite.prepare("SELECT conversation.conversation_id FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id WHERE actor.actor_kind='captain' ORDER BY conversation.created_at LIMIT 1").get() as { conversation_id: string } | null;
	if (!captainConversation) return [];
	const rows = source.sqlite.prepare(`
		SELECT flow.flow_run_id, snapshot.graph_id, COALESCE(json_extract(snapshot.graph_json,'$.name'),'Flow') AS title,
		       flow.status AS state, flow.created_at,
		       command.command_id, command.client_command_id, command.target_flow_run_id
		FROM flow_runs flow JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
		LEFT JOIN commands command ON command.command_id=(
		  SELECT origin.command_id FROM commands origin WHERE origin.applied_flow_run_id=flow.flow_run_id
		  AND origin.command_type IN ('graph.run','flow.restart') ORDER BY origin.rowid LIMIT 1)
		WHERE flow.status NOT IN ('succeeded','failed','cancelled','interrupted') ORDER BY flow.created_at,flow.flow_run_id
	`).all() as Array<Omit<BackgroundFlowRunFact, "started_by" | "recipient"> & { command_id: string | null; client_command_id: string | null; target_flow_run_id: string | null }>;
	return rows.filter(row => !readCaptainFlowRunWatchSync(source, row.flow_run_id).live).map(row => ({
		flow_run_id: row.flow_run_id, graph_id: row.graph_id, title: row.title, state: row.state, created_at: row.created_at,
		started_by: !row.command_id ? "unknown" : row.target_flow_run_id ? "restart" : row.client_command_id?.startsWith("captain_run_") ? "captain_graph_run" : "user_run",
		recipient: { kind: "captain", conversation_id: captainConversation.conversation_id },
	}));
}
