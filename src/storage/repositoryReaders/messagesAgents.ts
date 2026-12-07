import { foldActorLifecycle } from "./lifecycleAtEvent";
import type { JsonValue } from "../../core";
import type {
	AgentActorRow,
	AgentSpawnRow,
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import { AGENT_SPAWN_DELIVERIES, noticeHasCountingDeliverySql, noticeUnderDeliveryLimitSql } from "../notices/noticeDeliveryOwedSql";
import { parseJsonValue } from "../utils";
import {
	parseCurrentModelToolCallItem,
	readCurrentModelToolCallItemSync,
	type CurrentModelToolCallItem,
} from "../operations/currentToolCallParser";
import { readConversationTurnAtEventSync } from "./conversationHistoryAtEvent";

export function readAgentActorSync(
	tx: StorageReader,
	actorId: string,
	throughEventSeq?: number,
): AgentActorRow | null {
	const row = tx.sqlite
		.prepare(AGENT_ACTOR_SELECT + " WHERE actor.actor_id = ?")
		.get(actorId) as AgentActorSqlRow | undefined;
	if (!row) return null;
	return throughEventSeq === undefined
		? agentActorFromRow(row)
		: agentActorAtEventFromRow(tx, row, throughEventSeq);
}

export function listAgentActorsSync(
	tx: StorageReader,
	input: {
		parent_actor_id?: string;
		actor_kind?: string;
		through_event_seq?: number;
	} = {},
): AgentActorRow[] {
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.parent_actor_id) {
		clauses.push("actor.parent_actor_id = ?");
		params.push(input.parent_actor_id);
	}
	if (input.actor_kind) {
		clauses.push("actor.actor_kind = ?");
		params.push(input.actor_kind);
	}
	const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(`${AGENT_ACTOR_SELECT}${where} ORDER BY actor.created_at, actor.actor_id`)
		.all(...params) as AgentActorSqlRow[];
	if (input.through_event_seq === undefined) return rows.map(agentActorFromRow);
	return rows
		.map((row) =>
			agentActorAtEventFromRow(tx, row, input.through_event_seq as number),
		)
		.filter((row): row is AgentActorRow => row !== null);
}

export function readAgentSpawnSync(
	tx: StorageReader,
	agentSpawnId: string,
	throughEventSeq?: number,
): AgentSpawnRow | null {
	const row = tx.sqlite
		.prepare(`${AGENT_SPAWN_SELECT} AND spawn.agent_spawn_id = ?`)
		.get(agentSpawnId) as AgentSpawnSqlRow | undefined;
	return row ? agentSpawnFromRow(tx, row, throughEventSeq) : null;
}

export async function listAgentSpawns(
	db: StorageReader,
	input: {
		parent_actor_id?: string;
		child_actor_id?: string;
		through_event_seq?: number;
	} = {},
): Promise<AgentSpawnRow[]> {
	return listAgentSpawnsSync(db, input);
}

export function listAgentSpawnsSync(
	tx: StorageReader,
	input: {
		parent_actor_id?: string;
		child_actor_id?: string;
		through_event_seq?: number;
	} = {},
): AgentSpawnRow[] {
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.parent_actor_id) {
		clauses.push("parent.actor_id = ?");
		params.push(input.parent_actor_id);
	}
	if (input.child_actor_id) {
		clauses.push("child_actor.actor_id = ?");
		params.push(input.child_actor_id);
	}
	const where = clauses.length ? ` AND ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(`${AGENT_SPAWN_SELECT}${where} ORDER BY spawn_admitted.event_seq, spawn.agent_spawn_id`)
		.all(...params) as AgentSpawnSqlRow[];
	return rows
		.map((row) => agentSpawnFromRow(tx, row, input.through_event_seq))
		.filter((row): row is AgentSpawnRow => row !== null);
}

export type AgentSpawnSummaryRow = Pick<AgentSpawnRow,
	"agent_spawn_id" | "source_tool_call_item_id" |
	"parent_actor_id" | "parent_conversation_id" | "parent_turn_id" |
	"child_actor_id" | "child_actor_kind" | "child_teammate_id" | "child_conversation_id" |
	"child_turn_id" | "child_turn_status" | "child_started_at" | "child_terminal_at"
> & {
	/** background: the call ended at admission and the result reaches the caller as a notice. */
	mode: "foreground" | "background";
	/** A background result has reached its caller: a delivery of it still counts (the Item that carried it reaches the model). */
	result_delivered: boolean;
	/** Sent three times and none of them reached the model: nothing more is sent. */
	result_delivery_exhausted: boolean;
};

/** Current summaries for already-admitted invocations. The shared lineage owns
 * exact parent/child identity; source-call validation stays in the same batch. */
export function readAgentSpawnSummariesSync(
	tx: StorageReader,
	agentSpawnIds: readonly string[],
	input: { parent_conversation_id: string },
): AgentSpawnSummaryRow[] {
	const ids = [...new Set(agentSpawnIds)];
	const summaries: AgentSpawnSummaryRow[] = [];
	for (let offset = 0; offset < ids.length; offset += 500) {
		const batch = ids.slice(offset, offset + 500);
		const rows = tx.sqlite.prepare(`
			${AGENT_SPAWN_SUMMARY_SELECT}
			AND parent.conversation_id=?
			AND spawn.agent_spawn_id IN (${batch.map(() => "?").join(",")})
			ORDER BY spawn_admitted.event_seq, spawn.agent_spawn_id
		`).all(input.parent_conversation_id, ...batch) as AgentSpawnSummarySqlRow[];
		for (const row of rows) {
			assertAgentSpawnToolCallLineage(parseCurrentModelToolCallItem({
				item_id: row.source_tool_call_item_id,
				conversation_id: row.parent_conversation_id,
				producer_turn_id: row.parent_turn_id,
				item_ordinal: row.source_item_ordinal,
				item_kind: "tool_call",
				json_body: parseJsonValue(row.source_tool_call_json),
			}), row);
			summaries.push({
				agent_spawn_id: row.agent_spawn_id,
				source_tool_call_item_id: row.source_tool_call_item_id,
				parent_actor_id: row.parent_actor_id,
				parent_conversation_id: row.parent_conversation_id,
				parent_turn_id: row.parent_turn_id,
				child_actor_id: row.child_actor_id,
				child_actor_kind: row.child_actor_kind,
				child_teammate_id: row.child_teammate_id ?? undefined,
				child_conversation_id: row.child_conversation_id,
				child_turn_id: row.child_turn_id,
				child_turn_status: row.child_turn_status,
				child_started_at: row.child_started_at ?? undefined,
				child_terminal_at: row.child_terminal_at ?? undefined,
				mode: row.mode,
				result_delivered: row.result_delivered === 1,
				result_delivery_exhausted: row.result_delivery_exhausted === 1,
			});
		}
	}
	return summaries;
}

type AgentSpawnSummarySqlRow = Omit<AgentSpawnSummaryRow, "child_started_at" | "child_terminal_at" | "result_delivered" | "result_delivery_exhausted"> & {
	result_delivered: number;
	result_delivery_exhausted: number;
	child_started_at: string | null;
	child_terminal_at: string | null;
	source_tool_call_json: string | null;
	source_item_ordinal: number;
};

/** Resolve the actual source prompt when a visible result lacks its call Item.
 * IDs are pre-admitted by the Conversation Operation reader, never session-wide. */
export function readAgentSourceToolCallsSync(
	tx: StorageReader,
	invocationIds: readonly string[],
	input: { parent_conversation_id: string },
): Map<string, CurrentModelToolCallItem> {
	const ids = [...new Set(invocationIds)];
	const calls = new Map<string, CurrentModelToolCallItem>();
	for (let offset = 0; offset < ids.length; offset += 500) {
		const batch = ids.slice(offset, offset + 500);
		const rows = tx.sqlite.prepare(`
			SELECT tool.tool_invocation_id, item.item_id, item.conversation_id,
			       item.item_ordinal, item.producer_turn_id, item.item_kind, item.json_body
			FROM tool_invocations tool
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns parent ON parent.turn_id=call.turn_id
			JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id
			 AND item.producer_turn_id=parent.turn_id AND item.conversation_id=parent.conversation_id
			JOIN conversation_items first ON first.item_id=call.response_first_item_id
			JOIN conversation_items last ON last.item_id=call.response_last_item_id
			WHERE tool.tool_id='tool:agent.spawn' AND item.item_kind='tool_call'
			  AND parent.conversation_id=?
			  AND item.item_ordinal BETWEEN first.item_ordinal AND last.item_ordinal
			  AND tool.tool_invocation_id IN (${batch.map(() => "?").join(",")})
		`).all(input.parent_conversation_id, ...batch) as Array<{
			tool_invocation_id: string;
			item_id: string;
			conversation_id: string;
			item_ordinal: number;
			producer_turn_id: string;
			item_kind: string;
			json_body: string | null;
		}>;
		for (const row of rows) {
			const call = parseCurrentModelToolCallItem({ ...row, json_body: parseJsonValue(row.json_body) });
			if (call?.tool_id === "tool:agent.spawn") calls.set(row.tool_invocation_id, call);
		}
	}
	return calls;
}

function agentActorFromRow(row: AgentActorSqlRow): AgentActorRow {
	return {
		actor_id: row.actor_id,
		actor_kind: row.actor_kind,
		parent_actor_id: row.parent_actor_id ?? undefined,
		primary_conversation_id: row.primary_conversation_id ?? undefined,
		teammate_id: row.teammate_id ?? undefined,
		depth: row.depth,
		child_count: row.child_count,
		lifecycle: row.lifecycle,
		active_turn_id: row.active_turn_id ?? undefined,
		active_node_run_id: row.active_node_run_id ?? undefined,
		created_event_seq: row.created_event_seq,
		created_at: row.created_at,
		updated_at: row.updated_at,
		archived_at: row.terminal_at ?? undefined,
	};
}

function agentActorAtEventFromRow(
	tx: StorageReader,
	row: AgentActorSqlRow,
	throughEventSeq: number,
): AgentActorRow | null {
	if (row.created_event_seq > throughEventSeq) return null;
	const events = tx.sqlite
		.prepare(`
			SELECT event_seq, event_type, occurred_at, payload_json
			FROM events
			WHERE subject_kind='actor' AND subject_id=? AND event_seq<=?
			ORDER BY event_seq
		`)
		.all(row.actor_id, throughEventSeq) as AgentActorEventRow[];
	const created = events.filter((event) => event.event_type === "actor.created");
	if (created.length !== 1 || created[0]?.event_seq !== row.created_event_seq) {
		throw new Error(`Normalized Actor admission is inconsistent: ${row.actor_id}`);
	}
	const createdEvent = created[0] as AgentActorEventRow;
	const createdPayload = exactEventPayload(createdEvent, ["actor_kind"]);
	if (createdPayload.actor_kind !== row.actor_kind) {
		throw new Error(`Normalized Actor kind is inconsistent: ${row.actor_id}`);
	}
	for (const event of events) {
		if (event.event_type === "actor.created") continue;
		if (event.event_type !== "actor.lifecycle_changed") {
			throw new Error(
				`Normalized Actor lifecycle Event is inconsistent: ${row.actor_id}`,
			);
		}
		const payload = exactEventPayload(event, ["lifecycle"]);
		if (payload.lifecycle !== "closed" && payload.lifecycle !== "archived") {
			throw new Error(
				`Normalized Actor lifecycle is inconsistent: ${row.actor_id}`,
			);
		}
	}
	const folded = foldActorLifecycle(events);
	const lifecycle: string = folded.lifecycle;
	const updatedAt = folded.updated_at;
	const archivedAt = folded.lifecycle_changed_at;
	const conversations = tx.sqlite
		.prepare(`
			SELECT conversation.conversation_id
			FROM conversations conversation
			JOIN events created
			  ON created.subject_kind='conversation'
			 AND created.subject_id=conversation.conversation_id
			 AND created.event_type='conversation.created'
			WHERE conversation.owner_actor_id=? AND created.event_seq<=?
			ORDER BY created.event_seq, conversation.conversation_id
		`)
		.all(row.actor_id, throughEventSeq) as Array<{
		conversation_id: string;
	}>;
	if (conversations.length > 1) {
		throw new Error(
			`Normalized Actor primary Conversation is ambiguous: ${row.actor_id}`,
		);
	}
	const activeTurns = (
		tx.sqlite
			.prepare(`
				SELECT turn_id FROM turns
				WHERE actor_id=? AND ready_event_seq<=?
				ORDER BY turn_ordinal DESC, turn_id
			`)
			.all(row.actor_id, throughEventSeq) as Array<{ turn_id: string }>
	)
		.map((candidate) =>
			readConversationTurnAtEventSync(
				tx,
				candidate.turn_id,
				throughEventSeq,
			),
		)
		.filter(
			(turn) =>
				turn !== null &&
				!['completed', 'failed', 'cancelled', 'interrupted'].includes(
					turn.status,
				),
		);
	const activeTurn = activeTurns[0];
	const childCount = (
		tx.sqlite
			.prepare(`
				SELECT COUNT(DISTINCT child.actor_id) AS child_count
				FROM actors child
				JOIN events created
				  ON created.subject_kind='actor'
				 AND created.subject_id=child.actor_id
				 AND created.event_type='actor.created'
				WHERE child.parent_actor_id=? AND created.event_seq<=?
			`)
			.get(row.actor_id, throughEventSeq) as { child_count: number }
	).child_count;
	return {
		actor_id: row.actor_id,
		actor_kind: row.actor_kind,
		parent_actor_id: row.parent_actor_id ?? undefined,
		primary_conversation_id: conversations[0]?.conversation_id,
		teammate_id: row.teammate_id ?? undefined,
		depth: actorDepthAtEvent(tx, row, throughEventSeq),
		child_count: childCount,
		lifecycle,
		active_turn_id: activeTurn?.turn_id,
		active_node_run_id: activeTurn?.node_run_id,
		created_event_seq: createdEvent.event_seq,
		created_at: createdEvent.occurred_at,
		updated_at: updatedAt,
		archived_at: archivedAt,
	};
}

function actorDepthAtEvent(
	tx: StorageReader,
	row: AgentActorSqlRow,
	throughEventSeq: number,
): number {
	let depth = 0;
	let parentActorId = row.parent_actor_id;
	const seen = new Set([row.actor_id]);
	while (parentActorId) {
		if (seen.has(parentActorId)) {
			throw new Error(`Normalized Actor lineage is cyclic: ${row.actor_id}`);
		}
		seen.add(parentActorId);
		const parent = tx.sqlite
			.prepare(`
				SELECT actor.parent_actor_id
				FROM actors actor
				JOIN events created
				  ON created.subject_kind='actor'
				 AND created.subject_id=actor.actor_id
				 AND created.event_type='actor.created'
				WHERE actor.actor_id=? AND created.event_seq<=?
			`)
			.get(parentActorId, throughEventSeq) as
			| { parent_actor_id: string | null }
			| undefined;
		if (!parent) {
			throw new Error(
				`Normalized Actor parent is unavailable: ${row.actor_id}/${parentActorId}`,
			);
		}
		depth += 1;
		parentActorId = parent.parent_actor_id;
	}
	return depth;
}

function exactEventPayload(
	event: AgentActorEventRow,
	keys: readonly string[],
): Record<string, JsonValue> {
	const payload = parseJsonValue(event.payload_json);
	if (
		!payload ||
		typeof payload !== "object" ||
		Array.isArray(payload) ||
		Object.keys(payload).length !== keys.length ||
		keys.some((key) => !Object.hasOwn(payload, key))
	) {
		throw new Error(`Normalized Actor Event payload is invalid: ${event.event_seq}`);
	}
	return payload;
}

function agentSpawnFromRow(
	tx: StorageReader,
	row: AgentSpawnSqlRow,
	throughEventSeq?: number,
): AgentSpawnRow | null {
	if (
		throughEventSeq !== undefined &&
		(row.operation_created_event_seq > throughEventSeq ||
			row.child_actor_created_event_seq > throughEventSeq ||
			row.child_conversation_created_event_seq > throughEventSeq ||
			row.created_event_seq > throughEventSeq)
	) {
		return null;
	}
	const toolCall = readCurrentModelToolCallItemSync(
		tx,
		row.source_tool_call_item_id,
	);
	assertAgentSpawnToolCallLineage(toolCall, row);
	const childInput = parseJsonValue(row.child_input_json);
	const instruction =
		childInput && typeof childInput === "object" && !Array.isArray(childInput)
			? childInput.text
			: undefined;
	const historicalChild =
		throughEventSeq === undefined
			? undefined
			: readConversationTurnAtEventSync(
					tx,
					row.child_turn_id,
					throughEventSeq,
				);
	if (
		throughEventSeq !== undefined &&
		(!historicalChild ||
			historicalChild.actor_id !== row.child_actor_id ||
			historicalChild.conversation_id !== row.child_conversation_id ||
			historicalChild.parent_turn_id !== row.parent_turn_id ||
			historicalChild.input_item_id !== row.child_input_item_id ||
			historicalChild.turn_ordinal !== row.child_turn_ordinal)
	) {
		throw new Error("Normalized AgentSpawn child Turn history is inconsistent.");
	}
	return {
		agent_spawn_id: row.agent_spawn_id,
		parent_actor_id: row.parent_actor_id,
		parent_conversation_id: row.parent_conversation_id,
		parent_turn_id: row.parent_turn_id,
		parent_model_call_id: row.parent_model_call_id,
		source_tool_call_item_id: row.source_tool_call_item_id,
		child_actor_id: row.child_actor_id,
		child_actor_kind: row.child_actor_kind,
		child_teammate_id: row.child_teammate_id ?? undefined,
		child_conversation_id: row.child_conversation_id,
		child_turn_id: row.child_turn_id,
		child_turn_status: historicalChild?.status ?? row.child_turn_status,
		child_turn_ordinal: row.child_turn_ordinal,
		child_input_item_id: row.child_input_item_id,
		spawn_instruction:
			typeof instruction === "string" && instruction.trim()
				? instruction
				: undefined,
		created_event_seq: row.created_event_seq,
		created_at: row.created_at,
		child_started_at: historicalChild?.started_at ?? row.child_started_at ?? undefined,
		child_terminal_at:
			historicalChild?.terminal_at ?? row.child_terminal_at ?? undefined,
	};
}

function assertAgentSpawnToolCallLineage(
	toolCall: CurrentModelToolCallItem | null,
	row: { parent_turn_id: string; parent_conversation_id: string },
): void {
	if (
		toolCall?.tool_id !== "tool:agent.spawn" ||
		toolCall.producer_turn_id !== row.parent_turn_id ||
		toolCall.conversation_id !== row.parent_conversation_id
	) {
		throw new Error("Normalized AgentSpawn Tool-call lineage is inconsistent.");
	}
}

type AgentActorSqlRow = {
	actor_id: string;
	actor_kind: string;
	parent_actor_id: string | null;
	primary_conversation_id: string | null;
	teammate_id: string | null;
	depth: number;
	child_count: number;
	lifecycle: string;
	active_turn_id: string | null;
	active_node_run_id: string | null;
	created_event_seq: number;
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
};

type AgentActorEventRow = {
	event_seq: number;
	event_type: string;
	occurred_at: string;
	payload_json: string;
};

type AgentSpawnSqlRow = {
	agent_spawn_id: string;
	parent_actor_id: string;
	parent_conversation_id: string;
	parent_turn_id: string;
	parent_model_call_id: string;
	source_tool_call_item_id: string;
	child_actor_id: string;
	child_actor_kind: string;
	child_teammate_id?: string | null;
	child_conversation_id: string;
	child_turn_id: string;
	child_turn_status: string;
	child_turn_ordinal: number;
	child_started_at: string | null;
	child_terminal_at: string | null;
	child_input_item_id: string;
	child_input_json: string;
	operation_created_event_seq: number;
	child_actor_created_event_seq: number;
	child_conversation_created_event_seq: number;
	created_event_seq: number;
	created_at: string;
};

const AGENT_ACTOR_SELECT = `
	WITH RECURSIVE lineage(actor_id, depth) AS (
		SELECT actor_id, 0 FROM actors WHERE parent_actor_id IS NULL
		UNION ALL
		SELECT child.actor_id, lineage.depth + 1
		FROM actors child JOIN lineage ON child.parent_actor_id=lineage.actor_id
	)
	SELECT actor.actor_id, actor.actor_kind, actor.parent_actor_id,
	       actor.teammate_id, actor.lifecycle, actor.created_at, actor.updated_at,
	       actor.terminal_at, conversation.conversation_id AS primary_conversation_id,
	       actor_created.event_seq AS created_event_seq,
	       COALESCE(lineage.depth, 0) AS depth,
	       (SELECT COUNT(*) FROM actors child WHERE child.parent_actor_id=actor.actor_id) AS child_count,
	       active.turn_id AS active_turn_id, active.node_run_id AS active_node_run_id
	FROM actors actor
	JOIN events actor_created
	  ON actor_created.subject_kind='actor'
	 AND actor_created.subject_id=actor.actor_id
	 AND actor_created.event_type='actor.created'
	LEFT JOIN lineage ON lineage.actor_id=actor.actor_id
	LEFT JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
	LEFT JOIN turns active ON active.turn_id=(
		SELECT candidate.turn_id FROM turns candidate
		WHERE candidate.actor_id=actor.actor_id
		  AND candidate.status NOT IN ('completed','failed','cancelled','interrupted')
		ORDER BY candidate.turn_ordinal DESC LIMIT 1
	)`;

const AGENT_SPAWN_LINEAGE_FROM = `
	FROM agent_spawns spawn
	JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
	JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
	JOIN events operation_created
	  ON operation_created.operation_id=operation.operation_id
	 AND operation_created.event_type='operation.starting'
	JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
	JOIN turns parent ON parent.turn_id=call.turn_id
	JOIN conversations parent_conversation
	  ON parent_conversation.conversation_id=parent.conversation_id
	 AND parent_conversation.owner_actor_id=parent.actor_id
	JOIN conversation_items source_item
	  ON source_item.item_id=tool.source_tool_call_item_id
	 AND source_item.conversation_id=parent.conversation_id
	 AND source_item.producer_turn_id=parent.turn_id
	 AND source_item.item_kind='tool_call'
	JOIN conversation_items response_first
	  ON response_first.item_id=call.response_first_item_id
	JOIN conversation_items response_last
	  ON response_last.item_id=call.response_last_item_id
	JOIN turns child
	  ON child.turn_id=spawn.child_turn_id
	 AND child.parent_turn_id=parent.turn_id
	JOIN actors child_actor
	  ON child_actor.actor_id=child.actor_id
	 -- A Session Teammate is shared across callers; its child Turn owns the
	 -- exact caller lineage. Ordinary/Nimbling Actors still belong to one parent.
	 AND (child_actor.teammate_id IS NOT NULL OR child_actor.parent_actor_id=parent.actor_id)
	JOIN events child_actor_created
	  ON child_actor_created.subject_kind='actor'
	 AND child_actor_created.subject_id=child_actor.actor_id
	 AND child_actor_created.event_type='actor.created'
	JOIN conversations child_conversation
	  ON child_conversation.conversation_id=child.conversation_id
	 AND child_conversation.owner_actor_id=child_actor.actor_id
	JOIN events child_conversation_created
	  ON child_conversation_created.subject_kind='conversation'
	 AND child_conversation_created.subject_id=child_conversation.conversation_id
	 AND child_conversation_created.event_type='conversation.created'
	JOIN events spawn_admitted
	  ON spawn_admitted.subject_kind='turn'
	 AND spawn_admitted.subject_id=child.turn_id
	 AND spawn_admitted.event_type='turn.ready'
	 AND spawn_admitted.event_seq=(
	   SELECT MIN(first_ready.event_seq) FROM events first_ready
	   WHERE first_ready.subject_kind='turn'
	     AND first_ready.subject_id=child.turn_id
	     AND first_ready.event_type='turn.ready'
	 )
	JOIN conversation_items child_input
	  ON child_input.item_id=child.input_item_id
	 AND child_input.conversation_id=child.conversation_id
	 AND child_input.item_kind='user_input'
	 AND child_input.producer_turn_id IS NULL
	WHERE tool.tool_id='tool:agent.spawn'
	  AND operation.operation_kind='tool'
	  AND source_item.item_ordinal BETWEEN response_first.item_ordinal AND response_last.item_ordinal`;

const AGENT_SPAWN_SELECT = `
	SELECT spawn.agent_spawn_id, spawn.child_turn_id,
	       child.status AS child_turn_status, child.turn_ordinal AS child_turn_ordinal,
	       child.started_at AS child_started_at,
	       child.terminal_at AS child_terminal_at,
	       child.input_item_id AS child_input_item_id,
	       child_input.json_body AS child_input_json,
	       child.actor_id AS child_actor_id,
	       child_actor.actor_kind AS child_actor_kind,
	       child_actor.teammate_id AS child_teammate_id,
	       child.conversation_id AS child_conversation_id,
	       parent.actor_id AS parent_actor_id,
	       parent.conversation_id AS parent_conversation_id,
	       parent.turn_id AS parent_turn_id,
	       call.model_call_id AS parent_model_call_id,
	       tool.source_tool_call_item_id,
	       operation_created.event_seq AS operation_created_event_seq,
	       child_actor_created.event_seq AS child_actor_created_event_seq,
	       child_conversation_created.event_seq AS child_conversation_created_event_seq,
	       spawn_admitted.event_seq AS created_event_seq,
	       spawn_admitted.occurred_at AS created_at
	${AGENT_SPAWN_LINEAGE_FROM}`;

const AGENT_SPAWN_SUMMARY_SELECT = `
	SELECT spawn.agent_spawn_id, spawn.child_turn_id,
	       child.status AS child_turn_status,
	       child.started_at AS child_started_at,
	       child.terminal_at AS child_terminal_at,
	       child.actor_id AS child_actor_id,
	       child_actor.actor_kind AS child_actor_kind,
	       child_actor.teammate_id AS child_teammate_id,
	       child.conversation_id AS child_conversation_id,
	       parent.actor_id AS parent_actor_id,
	       parent.conversation_id AS parent_conversation_id,
	       parent.turn_id AS parent_turn_id,
	       tool.source_tool_call_item_id,
	       source_item.item_ordinal AS source_item_ordinal,
	       source_item.json_body AS source_tool_call_json,
	       spawn.mode,
	       ${noticeHasCountingDeliverySql(AGENT_SPAWN_DELIVERIES, "spawn.agent_spawn_id")} AS result_delivered,
	       (NOT ${noticeHasCountingDeliverySql(AGENT_SPAWN_DELIVERIES, "spawn.agent_spawn_id")}
	        AND NOT ${noticeUnderDeliveryLimitSql(AGENT_SPAWN_DELIVERIES, "spawn.agent_spawn_id")}) AS result_delivery_exhausted
	${AGENT_SPAWN_LINEAGE_FROM}`;
