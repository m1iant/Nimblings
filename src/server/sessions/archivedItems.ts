import { readSpawnChildStopFencedShellRefsSync, readArchivedItems, setArchivedItem, type ArchiveKind } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { RouteFacadeResponse } from "../http/types";

export type ArchiveChange = { kind: ArchiveKind; id: string; archived: boolean };

export function getArchivedItemsRoute(context: AppServerContext, { sessionId }: { sessionId: string }): RouteFacadeResponse {
	if (sessionId !== context.sessionId || sessionId !== context.db.session.session_id)
		return { http_status: 404, body: { status: "not_found", session_id: sessionId } };
	return { http_status: 200, body: readArchivedItems(context.db.session.db_path) };
}

function inUse({ db, shellProcessController }: AppServerContext, { kind, id }: ArchiveChange) {
	if (kind === "graph") return db.sqlite.prepare(`
		SELECT 1 FROM flow_runs JOIN graph_snapshots USING (graph_snapshot_id)
		WHERE graph_id = ? AND status NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1
	`).get(id);
	// A terminal child can still own a process the host has not confirmed stopped.
	if (shellProcessController?.snapshot) {
		const spawns = db.sqlite.prepare(`
			SELECT agent_spawn_id FROM agent_spawns JOIN turns ON turn_id = child_turn_id
			WHERE conversation_id = ? OR agent_spawn_id = ?
		`).all(id, id) as { agent_spawn_id: string }[];
		if (spawns.some(row => readSpawnChildStopFencedShellRefsSync(db, row.agent_spawn_id)
			.some(ref => shellProcessController.snapshot?.(ref) !== undefined))) return true;
	}
	// A spawn can be addressed by its invocation or by the child Conversation.
	// Check the whole Conversation, including follow-up Turns after the spawn ended.
	return id === "conversation_captain" || db.sqlite.prepare(`
		WITH targets(conversation_id) AS (
			SELECT ?
			UNION SELECT conversation_id FROM agent_spawns s JOIN turns t ON t.turn_id = s.child_turn_id
				WHERE s.agent_spawn_id = ? AND ? = 'nimbling'
		)
		SELECT 1 FROM targets x WHERE
			EXISTS (SELECT 1 FROM conversations c JOIN actors a ON a.actor_id = c.owner_actor_id
				WHERE c.conversation_id = x.conversation_id AND a.actor_kind = 'captain')
			OR EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = x.conversation_id AND t.terminal_at IS NULL)
			OR EXISTS (SELECT 1 FROM commands c WHERE c.status = 'queued' AND
				(c.target_conversation_id = x.conversation_id OR c.queue_scope = 'conversation:' || x.conversation_id))
		LIMIT 1
	`).get(id, id, kind);
}

export function postArchivedItemsRoute(context: AppServerContext, { sessionId }: { sessionId: string }, change: ArchiveChange): RouteFacadeResponse {
	if (sessionId !== context.sessionId || sessionId !== context.db.session.session_id)
		return { http_status: 404, body: { status: "not_found", session_id: sessionId } };
	const query = {
		graph: "SELECT 1 FROM graphs WHERE graph_id = ?",
		conversation: `SELECT 1 FROM conversations c LEFT JOIN actors a ON c.owner_actor_id = a.actor_id
			WHERE c.conversation_id = ? AND a.actor_kind IS NOT 'nimbling'`,
		nimbling: `SELECT 1 FROM conversations c JOIN actors a ON c.owner_actor_id = a.actor_id
			LEFT JOIN turns t USING (conversation_id) LEFT JOIN agent_spawns s ON s.child_turn_id = t.turn_id
			WHERE a.actor_kind = 'nimbling' AND (c.conversation_id = ?1 OR s.agent_spawn_id = ?1) LIMIT 1`,
	};
	if (!context.db.sqlite.prepare(query[change.kind]).get(change.id))
		return { http_status: 404, body: { status: "not_found", id: change.id } };
	if (change.archived && inUse(context, change))
		return { http_status: 409, body: { status: "item_in_use", code: "item_in_use", message: "The Captain conversation and items with active work cannot be archived." } };
	return { http_status: 200, body: setArchivedItem(context.db.session.db_path, change.kind, change.id, change.archived) };
}
