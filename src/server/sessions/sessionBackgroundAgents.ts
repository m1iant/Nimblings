import { agentSpawnBackgroundSql } from "../../core";
import { readArchivedItems, readNoticeDeliveryStatusSync, readSpawnChildStopFencedShellRefsSync, stopSpawnTargetAllowed } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { turnOwnerDTO } from "../operations/operationLaunchedBy";
import { readTeammateNames } from "../settings/teammateNames";
import type { ProcessStoppedByDTO, SessionBackgroundAgentDTO } from "../operations/processRouteContracts";

/** Ended background Agents listed with the running ones: the newest few, so the list stays short. */
export const SESSION_BACKGROUND_AGENTS_ENDED_LIMIT = 20;

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);

type Row = {
	agent_spawn_id: string;
	child_turn_id: string;
	child_conversation_id: string;
	child_actor_id: string;
	child_status: string;
	child_actor_kind: string;
	child_teammate_id: string | null;
	child_created_at: string;
	child_started_at: string | null;
	child_terminal_at: string | null;
	title: string | null;
	task_text: string | null;
	terminal_payload: string | null;
	terminal_event_at: string | null;
	caller_turn_id: string;
	caller_turn_ordinal: number;
	caller_conversation_id: string;
	caller_node_run_id: string | null;
	caller_actor_kind: string | null;
	caller_teammate_id: string | null;
	caller_title: string | null;
};

/**
 * The Session's notify-mode agent.spawn rounds (background Nimblings, and a Teammate started on a task), read for the Processes
 * list: every one still running, plus the newest ended ones. A wait spawn is that call's own result, not a background object.
 * The owner is whoever's Turn made the spawn; whoever stopped it is a separate fact, read from the child Turn's terminal event,
 * and absent for rounds that ended another way or were cancelled before this was recorded.
 */
export async function readSessionBackgroundAgents(context: AppServerContext): Promise<SessionBackgroundAgentDTO[]> {
	const rows = backgroundRows(context);
	if (rows.length === 0) return [];
	const names = await readTeammateNames(context);
	const controller = context.shellProcessController;
	const unsettled = new Map(rows.filter(row => TERMINAL.has(row.child_status) && stopSpawnTargetAllowed({ caller_actor_kind: row.caller_actor_kind, caller_node_run_id: row.caller_node_run_id }))
		.map(row => [row.agent_spawn_id, readSpawnChildStopFencedShellRefsSync(context.db, row.agent_spawn_id).filter(ref => controller?.snapshot?.(ref) !== undefined)]));
	const live = rows.filter((row) => !TERMINAL.has(row.child_status) || unsettled.get(row.agent_spawn_id)?.length);
	// Archived history remains addressable after it ages out of the short background list.
	let archived: Set<string> | undefined;
	try {
		if (rows.length > SESSION_BACKGROUND_AGENTS_ENDED_LIMIT) archived = new Set(readArchivedItems(context.db.session.db_path).nimblings);
	}
	catch { /* The archive endpoint reports corrupt metadata. Keep running work visible here. */ }
	const ended = rows
		.filter((row) => TERMINAL.has(row.child_status) && !unsettled.get(row.agent_spawn_id)?.length)
		.sort((a, b) => (b.child_terminal_at ?? "").localeCompare(a.child_terminal_at ?? "") || (a.agent_spawn_id < b.agent_spawn_id ? 1 : -1))
		.filter((row, index) => index < SESSION_BACKGROUND_AGENTS_ENDED_LIMIT || archived?.has(row.agent_spawn_id) || archived?.has(row.child_conversation_id));
	return [...live, ...ended].map((row) => agentDTO(row, names, (spawnId) =>
		// An ended round's command the host still holds: the stop of the round could not confirm it ended.
		unsettled.get(spawnId) ?? [],
		// Its result sent three times and never read (a read of the delivery rows, only for an ended round).
		(spawnId) => TERMINAL.has(row.child_status) && readNoticeDeliveryStatusSync(context.db, { kind: "agent_spawn", id: spawnId }).exhausted));
}

function backgroundRows(context: AppServerContext, spawnId?: string): Row[] {
	return context.db.sqlite
		.prepare(`
			SELECT spawn.agent_spawn_id, child.turn_id AS child_turn_id, child.conversation_id AS child_conversation_id,
				       child.actor_id AS child_actor_id, child.status AS child_status, child_actor.actor_kind AS child_actor_kind, child_actor.teammate_id AS child_teammate_id,
			       child.created_at AS child_created_at, child.started_at AS child_started_at, child.terminal_at AS child_terminal_at,
			       child_conversation.title AS title, json_extract(task.json_body,'$.text') AS task_text,
			       (SELECT event.payload_json FROM events event WHERE event.subject_kind='turn' AND event.subject_id=child.turn_id AND event.event_type='turn.terminal' ORDER BY event.event_seq DESC LIMIT 1) AS terminal_payload,
			       (SELECT event.occurred_at FROM events event WHERE event.subject_kind='turn' AND event.subject_id=child.turn_id AND event.event_type='turn.terminal' ORDER BY event.event_seq DESC LIMIT 1) AS terminal_event_at,
			       caller.turn_id AS caller_turn_id, caller.turn_ordinal AS caller_turn_ordinal, caller.conversation_id AS caller_conversation_id,
			       caller.node_run_id AS caller_node_run_id, caller_actor.actor_kind AS caller_actor_kind,
			       caller_actor.teammate_id AS caller_teammate_id, caller_conversation.title AS caller_title
			FROM agent_spawns spawn
			JOIN turns child ON child.turn_id=spawn.child_turn_id
			JOIN actors child_actor ON child_actor.actor_id=child.actor_id
			JOIN conversations child_conversation ON child_conversation.conversation_id=child.conversation_id
			JOIN conversation_items task ON task.item_id=child.input_item_id
			JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns caller ON caller.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
			LEFT JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
			LEFT JOIN conversations caller_conversation ON caller_conversation.conversation_id=caller.conversation_id
			WHERE ${agentSpawnBackgroundSql("spawn")} ${spawnId ? "AND spawn.agent_spawn_id=?" : ""}
			ORDER BY child.created_at DESC, spawn.agent_spawn_id DESC
		`)
		.all(...(spawnId ? [spawnId] : [])) as Row[];
}

/** An exact task lookup; old tasks remain addressable after the short sidebar history ends. */
export async function readBackgroundAgent(context: AppServerContext, spawnId: string): Promise<SessionBackgroundAgentDTO | undefined> {
	const row = backgroundRows(context, spawnId)[0];
	if (!row) return undefined;
	const names = await readTeammateNames(context);
	return agentDTO(row, names,
		id => readSpawnChildStopFencedShellRefsSync(context.db, id).filter(ref => context.shellProcessController?.snapshot?.(ref) !== undefined),
		id => TERMINAL.has(row.child_status) && readNoticeDeliveryStatusSync(context.db, { kind: "agent_spawn", id }).exhausted);
}

function agentDTO(
	row: Row,
	names: ReadonlyMap<string, string>,
	unsettledOf: (agentSpawnId: string) => string[],
	resultExhausted: (agentSpawnId: string) => boolean,
): SessionBackgroundAgentDTO {
	const owner = turnOwnerDTO(names, {
		actor_kind: row.caller_actor_kind,
		teammate_id: row.caller_teammate_id,
		title: row.caller_title,
		node_run_id: row.caller_node_run_id,
	});
	const stoppedBy = row.child_status === "cancelled" ? stoppedByOf(row.terminal_payload, row.terminal_event_at, names) : undefined;
	const stoppable = stopSpawnTargetAllowed({ caller_actor_kind: row.caller_actor_kind, caller_node_run_id: row.caller_node_run_id });
	const unsettled = TERMINAL.has(row.child_status) && stoppable ? unsettledOf(row.agent_spawn_id) : [];
	return {
		agent_spawn_id: row.agent_spawn_id,
		child_turn_id: row.child_turn_id,
		child_conversation_id: row.child_conversation_id,
		child_actor_id: row.child_actor_id,
		...(row.child_teammate_id ? { child_teammate_id: row.child_teammate_id } : {}),
		kind: row.child_actor_kind === "nimbling" ? "nimbling" : row.child_actor_kind === "teammate" ? "teammate" : "agent",
		title: (row.title ?? "").trim() || "Background agent",
		...(row.task_text?.trim() ? { task_text: row.task_text.trim() } : {}),
		state: row.child_status,
		can_stop: stoppable && (!TERMINAL.has(row.child_status) || unsettled.length > 0),
		...(unsettled.length > 0 ? { unsettled_process_refs: unsettled } : {}),
		...(resultExhausted(row.agent_spawn_id) ? { result_delivery_exhausted: true as const } : {}),
		...(owner ? { owner } : {}),
		origin: {
			operation_id: row.agent_spawn_id,
			turn_id: row.caller_turn_id,
			turn_ordinal: row.caller_turn_ordinal,
			conversation_id: row.caller_conversation_id,
		},
		started_at: row.child_started_at ?? row.child_created_at,
		...(row.child_terminal_at ? { ended_at: row.child_terminal_at } : {}),
		...(stoppedBy ? { stopped_by: stoppedBy } : {}),
	};
}

const STOPPED_BY_LABEL = { user: "User", captain: "Captain", system: "System" } as const;

function stoppedByOf(payloadJson: string | null, at: string | null, names: ReadonlyMap<string, string>): ProcessStoppedByDTO | undefined {
	if (!payloadJson) return undefined;
	try {
		const stopped = (JSON.parse(payloadJson) as { stopped_by?: { kind?: string; teammate_id?: string } }).stopped_by;
		const kind = stopped?.kind;
		if (kind === "teammate" && typeof stopped?.teammate_id === "string")
			return { kind, label: `Teammate ${names.get(stopped.teammate_id) ?? stopped.teammate_id}`, ...(at ? { at } : {}) };
		if (kind !== "user" && kind !== "captain" && kind !== "system") return undefined;
		return { kind, label: STOPPED_BY_LABEL[kind], ...(at ? { at } : {}) };
	} catch {
		return undefined;
	}
}
