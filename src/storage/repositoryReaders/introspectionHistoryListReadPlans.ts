import type {
	IntrospectionQueryFilter,
} from "../../introspection";
import type {
	ConversationActorKind,
	ConversationOwnerRow,
	ConversationRow,
	ConversationTurnRow,
	ConversationTurnStatus,
} from "./conversations";
import type { AgentActorRow, AgentSpawnRow, StorageTransaction, StorageReader } from "../types";
import { parseJsonValue } from "../utils";

export type IntrospectionHistoryListReadInput = {
	filter?: IntrospectionQueryFilter;
	limit: number;
	through_event_seq: number;
};

type SqlParameters = Record<string, string | number | null>;

/** Applies selectors before the bound; an exact ID optionally narrows admission. */
export function readIntrospectionConversationsExactSync(
	tx: StorageReader,
	input: IntrospectionHistoryListReadInput,
): ConversationRow[] {
	const clauses: string[] = [];
	const params = baseParameters(input);
	addStringClause(
		clauses,
		params,
		input.filter?.conversation_id,
		"conversation.conversation_id",
		"conversation_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.owner_actor_id,
		"conversation.owner_actor_id",
		"owner_actor_id",
	);
	const closedAtS = `EXISTS (
			        SELECT 1 FROM events closed INDEXED BY events_subject_seq_idx
		WHERE closed.subject_kind='conversation'
		  AND closed.subject_id=conversation.conversation_id
		  AND closed.event_type='conversation.closed'
		  AND closed.event_seq<=@snapshot_event_seq
	)`;
	if (input.filter?.lifecycle === "open") clauses.push(`NOT ${closedAtS}`);
	if (input.filter?.lifecycle === "closed") clauses.push(closedAtS);
	addRangeClauses(clauses, params, "created.event_seq", input.filter);
	const admission = conversationAdmissionCteSql(input);
	const rows = tx.sqlite
		.prepare(`
			WITH ${admission ? `${admission},` : ""}
			page AS MATERIALIZED (
			  SELECT conversation.conversation_id,
			         conversation.owner_actor_id,
			         conversation.owner_discriminator,
			         created.event_seq AS created_event_seq,
			         created.occurred_at AS created_at,
			         created.payload_json AS created_payload_json
			  ${conversationCandidateSourceSql(Boolean(admission))}
			  WHERE created.subject_kind='conversation'
			    AND created.event_type='conversation.created'
			    AND created.event_seq<=@snapshot_event_seq
			    AND (
			      conversation.owner_actor_id IS NULL OR EXISTS (
			        SELECT 1 FROM events actor_created INDEXED BY events_subject_seq_idx
			        WHERE actor_created.subject_kind='actor'
			          AND actor_created.subject_id=conversation.owner_actor_id
			          AND actor_created.event_type='actor.created'
			          AND actor_created.event_seq<=@snapshot_event_seq
			      )
			    )
			    ${clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : ""}
			  ORDER BY created_event_seq
			  LIMIT @query_limit
			)
			SELECT page.conversation_id, page.owner_actor_id,
			       page.owner_discriminator, page.created_event_seq, page.created_at,
			       COALESCE(
			         (SELECT json_extract(title.payload_json, '$.title')
			          FROM events title INDEXED BY events_subject_seq_idx
			          WHERE title.subject_kind='conversation'
			            AND title.subject_id=page.conversation_id
			            AND title.event_type='conversation.title_updated'
			            AND title.event_seq<=@snapshot_event_seq
			          ORDER BY title.event_seq DESC LIMIT 1),
			         json_extract(page.created_payload_json, '$.title')
			       ) AS title,
			       (SELECT closed.occurred_at FROM events closed INDEXED BY events_subject_seq_idx
			        WHERE closed.subject_kind='conversation'
			          AND closed.subject_id=page.conversation_id
			          AND closed.event_type='conversation.closed'
			          AND closed.event_seq<=@snapshot_event_seq
			        ORDER BY closed.event_seq DESC LIMIT 1) AS closed_at,
			       actor.actor_kind, actor.parent_actor_id, actor.teammate_id,
			       CASE WHEN actor.actor_id IS NULL THEN NULL ELSE COALESCE(
			         (SELECT json_extract(lifecycle.payload_json, '$.lifecycle')
			          FROM events lifecycle INDEXED BY events_subject_seq_idx
			          WHERE lifecycle.subject_kind='actor'
			            AND lifecycle.subject_id=actor.actor_id
			            AND lifecycle.event_type='actor.lifecycle_changed'
			            AND lifecycle.event_seq<=@snapshot_event_seq
			          ORDER BY lifecycle.event_seq DESC LIMIT 1), 'active') END
			         AS actor_lifecycle
			FROM page
			LEFT JOIN actors actor ON actor.actor_id=page.owner_actor_id
			ORDER BY page.created_event_seq
		`)
		.all(params) as ConversationSqlRow[];
	return rows.map((row) => ({
		conversation_id: row.conversation_id,
		...(row.owner_actor_id ? { owner_actor_id: row.owner_actor_id } : {}),
		...(row.owner_discriminator
			? { owner_discriminator: row.owner_discriminator }
			: {}),
		title: row.title,
		created_at: row.created_at,
		...(row.closed_at ? { closed_at: row.closed_at } : {}),
		owner: conversationOwner(row),
	}));
}

function conversationAdmissionCteSql(
	input: IntrospectionHistoryListReadInput,
): string {
	const sources: string[] = [];
	if (input.filter?.conversation_id) {
		sources.push("SELECT conversation_id FROM conversations WHERE conversation_id=@conversation_id");
	}
	if (input.filter?.owner_actor_id) {
		sources.push("SELECT conversation_id FROM conversations WHERE owner_actor_id=@owner_actor_id");
	}
	if (input.filter?.lifecycle === "closed") {
		sources.push(`SELECT DISTINCT closed.subject_id FROM events closed
	  WHERE closed.subject_kind='conversation'
	    AND closed.event_type='conversation.closed'
	    AND closed.event_seq<=@snapshot_event_seq`);
	}
	if (sources.length === 0) return "";
	return `admitted_conversations(conversation_id) AS MATERIALIZED (
	  ${sources.join("\n\t  INTERSECT\n\t  ")}
	)`;
}

function conversationCandidateSourceSql(hasAdmission: boolean): string {
	return hasAdmission
		? `FROM admitted_conversations admission
		  CROSS JOIN conversations conversation
		    ON conversation.conversation_id=admission.conversation_id
		  CROSS JOIN events created ON created.event_seq=(
		    SELECT MIN(candidate.event_seq) FROM events candidate
		    WHERE candidate.subject_kind='conversation'
		      AND candidate.subject_id=conversation.conversation_id
		      AND candidate.event_type='conversation.created'
		  )`
		: `FROM events created INDEXED BY events_event_type_seq_idx
		  JOIN conversations conversation
		    ON conversation.conversation_id=created.subject_id`;
}

/** Selects one exact Turn state, then hydrates only that row. */
export function readIntrospectionConversationTurnsExactSync(
	tx: StorageReader,
	input: IntrospectionHistoryListReadInput,
): ConversationTurnRow[] {
	const clauses: string[] = [];
	const params = baseParameters(input);
	addStringClause(
		clauses,
		params,
		input.filter?.turn_id,
		"state.turn_id",
		"turn_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.conversation_id,
		"state.conversation_id",
		"conversation_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.actor_id,
		"state.actor_id",
		"actor_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.flow_run_id,
		"state.flow_run_id",
		"flow_run_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.node_run_id,
		"state.node_run_id",
		"node_run_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.status,
		"state.status",
		"status",
	);
	addRangeClauses(clauses, params, "state.ready_event_seq", input.filter);
	const admission = turnAdmissionCteSql(input);
	const rows = tx.sqlite
		.prepare(`
			WITH ${admission ? `${admission},` : ""}
			state AS NOT MATERIALIZED (
			  SELECT turn_row.turn_id, turn_row.conversation_id, turn_row.input_item_id, turn_row.actor_id,
			         turn_row.actor_discriminator, turn_row.node_run_id, turn_row.parent_turn_id,
			         turn_row.retry_of_turn_id, turn_row.execution_teammate_id, turn_row.turn_ordinal,
			         first_ready.event_seq AS first_ready_event_seq,
			         latest_ready.event_seq AS ready_event_seq,
			         first_ready.occurred_at AS createdAt,
			         latest_state.event_type AS state_event_type,
			         latest_state.payload_json AS state_payload_json,
			         CASE latest_state.event_type
			           WHEN 'turn.ready' THEN 'queued'
			           WHEN 'turn.running' THEN 'running'
			           WHEN 'turn.waiting' THEN json_extract(latest_state.payload_json, '$.status')
			           WHEN 'turn.pausing' THEN 'pausing'
			           WHEN 'turn.paused' THEN 'paused'
			           WHEN 'turn.continued' THEN json_extract(latest_state.payload_json, '$.status')
			           WHEN 'turn.terminal' THEN json_extract(latest_state.payload_json, '$.status')
			         END AS status,
			         node.flow_run_id
			  ${turnCandidateSourceSql(Boolean(admission))}
			  JOIN events first_ready ON first_ready.event_seq=(
			    SELECT MIN(candidate.event_seq)
			    FROM events candidate INDEXED BY events_subject_seq_idx
			    WHERE candidate.subject_kind='turn'
			      AND candidate.subject_id=turn_row.turn_id
			      AND candidate.event_type='turn.ready'
			      AND candidate.event_seq<=@snapshot_event_seq
			  )
			  JOIN events latest_ready ON latest_ready.event_seq=(
			    SELECT MAX(candidate.event_seq)
			    FROM events candidate INDEXED BY events_subject_seq_idx
			    WHERE candidate.subject_kind='turn'
			      AND candidate.subject_id=turn_row.turn_id
			      AND candidate.event_type='turn.ready'
			      AND candidate.event_seq<=@snapshot_event_seq
			  )
			  JOIN events latest_state ON latest_state.event_seq=(
			    SELECT MAX(candidate.event_seq)
			    FROM events candidate INDEXED BY events_subject_seq_idx
			    WHERE candidate.subject_kind='turn'
			      AND candidate.subject_id=turn_row.turn_id
			      AND candidate.event_type IN (
			        'turn.ready','turn.running','turn.waiting','turn.pausing',
			        'turn.paused','turn.continued','turn.terminal'
			      )
			      AND candidate.event_seq<=@snapshot_event_seq
			  )
			  LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			  WHERE turn_row.actor_id IS NULL OR EXISTS (
			    SELECT 1 FROM events actor_created INDEXED BY events_subject_seq_idx
			    WHERE actor_created.subject_kind='actor'
			      AND actor_created.subject_id=turn_row.actor_id
			      AND actor_created.event_type='actor.created'
			      AND actor_created.event_seq<=@snapshot_event_seq
			  )
			),
			page AS MATERIALIZED (
			  SELECT * FROM state
			  ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
			  ORDER BY turn_ordinal, turn_id
			  LIMIT @query_limit
			)
			SELECT page.*,
			       (SELECT MIN(running.occurred_at)
			        FROM events running INDEXED BY events_subject_seq_idx
			        WHERE running.subject_kind='turn'
			          AND running.subject_id=page.turn_id
			          AND running.event_type='turn.running'
			          AND running.event_seq<=@snapshot_event_seq) AS startedAt,
			       (SELECT terminal.occurred_at
			        FROM events terminal INDEXED BY events_subject_seq_idx
			        WHERE terminal.subject_kind='turn'
			          AND terminal.subject_id=page.turn_id
			          AND terminal.event_type='turn.terminal'
			          AND terminal.event_seq<=@snapshot_event_seq
			        ORDER BY terminal.event_seq DESC LIMIT 1) AS terminalAt,
			       actor.actor_kind, actor.parent_actor_id, actor.teammate_id,
			       CASE WHEN actor.actor_id IS NULL THEN NULL ELSE COALESCE(
			         (SELECT json_extract(lifecycle.payload_json, '$.lifecycle')
			          FROM events lifecycle INDEXED BY events_subject_seq_idx
			          WHERE lifecycle.subject_kind='actor'
			            AND lifecycle.subject_id=actor.actor_id
			            AND lifecycle.event_type='actor.lifecycle_changed'
			            AND lifecycle.event_seq<=@snapshot_event_seq
			          ORDER BY lifecycle.event_seq DESC LIMIT 1), 'active') END
			         AS actor_lifecycle
			FROM page
			LEFT JOIN actors actor ON actor.actor_id=page.actor_id
			ORDER BY page.turn_ordinal, page.turn_id
		`)
		.all(params) as ConversationTurnSqlRow[];
	return rows.map((row) => ({
		turn_id: row.turn_id,
		conversation_id: row.conversation_id,
		input_item_id: row.input_item_id,
		...(row.actor_id ? { actor_id: row.actor_id } : {}),
		...(row.actor_discriminator
			? { actor_discriminator: row.actor_discriminator }
			: {}),
		...(row.node_run_id ? { node_run_id: row.node_run_id } : {}),
		...(row.parent_turn_id ? { parent_turn_id: row.parent_turn_id } : {}),
		...(row.retry_of_turn_id ? { retry_of_turn_id: row.retry_of_turn_id } : {}),
		...(row.execution_teammate_id
			? { execution_teammate_id: row.execution_teammate_id }
			: {}),
		ready_event_seq: row.ready_event_seq,
		status: row.status,
		turn_ordinal: row.turn_ordinal,
		created_at: row.createdAt,
		...(row.startedAt ? { started_at: row.startedAt } : {}),
		...(row.terminalAt ? { terminal_at: row.terminalAt } : {}),
		actor: turnOwner(row),
	}));
}

function turnAdmissionCteSql(
	input: IntrospectionHistoryListReadInput,
): string {
	// Every source is a superset of the Turns that can match at S; the state
	// clauses on the page still decide. Several sources intersect.
	const sources: string[] = [];
	if (input.filter?.turn_id) {
		// The exact identity is already the narrowest candidate set. Scanning
		// session-wide status/range sources before intersecting adds linear work.
		sources.push("SELECT turn_id FROM turns WHERE turn_id=@turn_id");
	} else {
		// Keep this UNION first so subsequent INTERSECT applies to both arms.
		if (input.filter?.status !== undefined) {
			sources.push(turnStatusAdmissionSql());
		}
		if (
			input.filter?.after_event_seq !== undefined ||
			input.filter?.before_event_seq !== undefined
		) {
			sources.push(turnReadyRangeAdmissionSql(input.filter));
		}
	}
	if (sources.length === 0) return "";
	return `admitted_turns(turn_id) AS MATERIALIZED (
	  ${sources.join("\n	  INTERSECT\n	  ")}
	)`;
}

/** Turns that had a state Event giving @status at or before S. */
function turnStatusAdmissionSql(): string {
	return `SELECT status_event.subject_id FROM events status_event INDEXED BY events_subject_state_page_idx
	  WHERE status_event.subject_kind='turn'
	    AND status_event.event_type IN ('turn.waiting','turn.continued','turn.terminal')
	    AND json_extract(status_event.payload_json, '$.status')=@status
	    AND status_event.event_seq<=@snapshot_event_seq
	  UNION
	  SELECT status_event.subject_id FROM events status_event INDEXED BY events_subject_state_page_idx
	  WHERE status_event.subject_kind='turn'
	    AND status_event.event_type=CASE @status
	      WHEN 'queued' THEN 'turn.ready'
	      WHEN 'running' THEN 'turn.running'
	      WHEN 'pausing' THEN 'turn.pausing'
	      WHEN 'paused' THEN 'turn.paused'
	    END
	    AND status_event.event_seq<=@snapshot_event_seq`;
}

/** Turns with a turn.ready Event inside the requested range at or before S. */
function turnReadyRangeAdmissionSql(
	filter: IntrospectionQueryFilter,
): string {
	// One upper bound, so the index range stops at the smaller of S and the range end.
	const upper =
		filter.before_event_seq !== undefined
			? "MIN(@snapshot_event_seq, @before_event_seq - 1)"
			: "@snapshot_event_seq";
	const lower =
		filter.after_event_seq !== undefined
			? "\n	    AND ready_event.event_seq>@after_event_seq"
			: "";
	return `SELECT DISTINCT ready_event.subject_id FROM events ready_event INDEXED BY events_event_type_seq_idx
	  WHERE ready_event.event_type='turn.ready'
	    AND ready_event.event_seq<=${upper}${lower}
	    AND ready_event.subject_kind='turn'`;
}

function turnCandidateSourceSql(hasAdmission: boolean): string {
	return hasAdmission
		? `FROM admitted_turns admission
		  CROSS JOIN turns turn_row ON turn_row.turn_id=admission.turn_id`
		: "FROM turns turn_row INDEXED BY turns_global_ordinal_idx";
}

/** Selects one exact Actor before ancestry and active-Turn hydration. */
export function readIntrospectionAgentsExactSync(
	tx: StorageReader,
	input: IntrospectionHistoryListReadInput,
): AgentActorRow[] {
	const clauses: string[] = [];
	const params = baseParameters(input);
	addStringClause(
		clauses,
		params,
		input.filter?.actor_id,
		"state.actor_id",
		"actor_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.parent_actor_id,
		"state.parent_actor_id",
		"parent_actor_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.actor_kind,
		"state.actor_kind",
		"actor_kind",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.lifecycle,
		"state.lifecycle",
		"lifecycle",
	);
	addRangeClauses(clauses, params, "state.created_event_seq", input.filter);
	const admission = agentAdmissionCteSql(input);
	const rows = tx.sqlite
		.prepare(`
			WITH RECURSIVE ${admission ? `${admission},` : ""}
			candidate AS NOT MATERIALIZED (
			  SELECT actor.actor_id, actor.actor_kind, actor.parent_actor_id, actor.teammate_id,
			         created.event_seq AS created_event_seq,
			         created.occurred_at AS created_at,
			         COALESCE(json_extract(lifecycle.payload_json, '$.lifecycle'), 'active')
			           AS lifecycle,
			         COALESCE(lifecycle.occurred_at, created.occurred_at) AS updated_at,
			         lifecycle.occurred_at AS archived_at
			  ${agentCandidateSourceSql(Boolean(admission))}
			  LEFT JOIN events lifecycle ON lifecycle.event_seq=(
			    SELECT MAX(candidate.event_seq)
			    FROM events candidate INDEXED BY events_subject_seq_idx
			    WHERE candidate.subject_kind='actor'
			      AND candidate.subject_id=actor.actor_id
			      AND candidate.event_type='actor.lifecycle_changed'
			      AND candidate.event_seq<=@snapshot_event_seq
			  )
			  WHERE created.subject_kind='actor'
			    AND created.event_type='actor.created'
			    AND created.event_seq<=@snapshot_event_seq
			),
			page AS MATERIALIZED (
			  SELECT * FROM candidate state
			  ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
			  ORDER BY created_event_seq
			  LIMIT @query_limit
			),
			ancestor(captain_actor_id, actor_id, parent_actor_id, depth) AS (
			  SELECT actor_id, actor_id, parent_actor_id, 0 FROM page
			  UNION ALL
			  SELECT ancestor.captain_actor_id, parent.actor_id,
			         parent.parent_actor_id, ancestor.depth + 1
			  FROM ancestor
			  JOIN actors parent ON parent.actor_id=ancestor.parent_actor_id
			  WHERE EXISTS (
			    SELECT 1 FROM events parent_created INDEXED BY events_subject_seq_idx
			    WHERE parent_created.subject_kind='actor'
			      AND parent_created.subject_id=parent.actor_id
			      AND parent_created.event_type='actor.created'
			      AND parent_created.event_seq<=@snapshot_event_seq
			  )
			),
			depth AS (
			  SELECT captain_actor_id, MAX(depth) AS depth
			  FROM ancestor GROUP BY captain_actor_id
			)
			SELECT page.actor_id, page.actor_kind, page.parent_actor_id,
			       page.teammate_id, page.lifecycle, page.created_event_seq,
			       page.created_at, page.updated_at, page.archived_at,
			       COALESCE(depth.depth, 0) AS depth,
			       (SELECT COUNT(*) FROM actors child
			        WHERE child.parent_actor_id=page.actor_id
			          AND EXISTS (
			            SELECT 1 FROM events child_created INDEXED BY events_subject_seq_idx
			            WHERE child_created.subject_kind='actor'
			              AND child_created.subject_id=child.actor_id
			              AND child_created.event_type='actor.created'
			              AND child_created.event_seq<=@snapshot_event_seq
			          )) AS child_count,
			         (SELECT conversation.conversation_id
			          FROM conversations conversation
			          JOIN events created INDEXED BY events_subject_seq_idx
			            ON created.subject_kind='conversation'
			           AND created.subject_id=conversation.conversation_id
			           AND created.event_type='conversation.created'
			           AND created.event_seq<=@snapshot_event_seq
			          WHERE conversation.owner_actor_id=page.actor_id
			          ORDER BY created.event_seq, conversation.conversation_id LIMIT 1)
			           AS primary_conversation_id,
			       active.turn_id AS active_turn_id,
			       active.node_run_id AS active_node_run_id
			FROM page
			LEFT JOIN depth ON depth.captain_actor_id=page.actor_id
			LEFT JOIN turns active ON active.turn_id=(
			  SELECT turn_row.turn_id
			  FROM turns turn_row
			          JOIN events state_event ON state_event.event_seq=(
			    SELECT MAX(candidate.event_seq)
			    FROM events candidate INDEXED BY events_subject_seq_idx
			    WHERE candidate.subject_kind='turn'
			      AND candidate.subject_id=turn_row.turn_id
			      AND candidate.event_type IN (
			        'turn.ready','turn.running','turn.waiting','turn.pausing',
			        'turn.paused','turn.continued','turn.terminal'
			      )
			      AND candidate.event_seq<=@snapshot_event_seq
			  )
			  WHERE turn_row.actor_id=page.actor_id
			    AND CASE state_event.event_type
			      WHEN 'turn.ready' THEN 'queued'
			      WHEN 'turn.running' THEN 'running'
			      WHEN 'turn.waiting' THEN json_extract(state_event.payload_json, '$.status')
			      WHEN 'turn.pausing' THEN 'pausing'
			      WHEN 'turn.paused' THEN 'paused'
			      WHEN 'turn.continued' THEN json_extract(state_event.payload_json, '$.status')
			      WHEN 'turn.terminal' THEN json_extract(state_event.payload_json, '$.status')
			    END NOT IN ('completed','failed','cancelled','interrupted')
			  ORDER BY turn_row.turn_ordinal DESC, turn_row.turn_id DESC LIMIT 1
			)
			ORDER BY page.created_event_seq
		`)
		.all(params) as AgentActorSqlRow[];
	return rows.map((row) => ({
		actor_id: row.actor_id,
		actor_kind: row.actor_kind,
		...(row.parent_actor_id ? { parent_actor_id: row.parent_actor_id } : {}),
		...(row.primary_conversation_id
			? { primary_conversation_id: row.primary_conversation_id }
			: {}),
		...(row.teammate_id ? { teammate_id: row.teammate_id } : {}),
		depth: row.depth,
		child_count: row.child_count,
		lifecycle: row.lifecycle,
		...(row.active_turn_id ? { active_turn_id: row.active_turn_id } : {}),
		...(row.active_node_run_id
			? { active_node_run_id: row.active_node_run_id }
			: {}),
		created_event_seq: row.created_event_seq,
		created_at: row.created_at,
		updated_at: row.updated_at,
		...(row.archived_at ? { archived_at: row.archived_at } : {}),
	}));
}

function agentAdmissionCteSql(
	input: IntrospectionHistoryListReadInput,
): string {
	const sources: string[] = [];
	if (input.filter?.lifecycle !== undefined) {
		const identityClauses = (["actor_id", "parent_actor_id", "actor_kind"] as const)
			.filter((key) => input.filter?.[key] !== undefined)
			.map((key) => `identity.${key}=@${key}`);
		// Start with lifecycle matches, then intersect identity selectors by key.
		// Materializing every Actor of a common kind would restore linear work.
		return `admitted_actors(actor_id) AS MATERIALIZED (
	  SELECT identity.actor_id
	  FROM (${agentLifecycleAdmissionSql(input.filter.lifecycle)}) lifecycle_admission
	  CROSS JOIN actors identity ON identity.actor_id=lifecycle_admission.actor_id
	  ${identityClauses.length ? `WHERE ${identityClauses.join(" AND ")}` : ""}
	)`;
	}
	if (input.filter?.actor_id) {
		sources.push("SELECT actor_id FROM actors WHERE actor_id=@actor_id");
	}
	if (input.filter?.parent_actor_id) {
		sources.push("SELECT actor_id FROM actors WHERE parent_actor_id=@parent_actor_id");
	}
	if (input.filter?.actor_kind) {
		sources.push("SELECT actor_id FROM actors WHERE actor_kind=@actor_kind");
	}
	if (sources.length === 0) return "";
	return `admitted_actors(actor_id) AS MATERIALIZED (
	  ${sources.join("\n\t  INTERSECT\n\t  ")}
	)`;
}

/** Exact lifecycle at S, including the no-lifecycle-Event default. */
function agentLifecycleAdmissionSql(lifecycle: string): string {
	if (lifecycle === "active") {
		return `SELECT actor.actor_id FROM actors actor
	  WHERE NOT EXISTS (
	    SELECT 1 FROM events changed INDEXED BY events_subject_seq_idx
	    WHERE changed.subject_kind='actor' AND changed.subject_id=actor.actor_id
	      AND changed.event_type='actor.lifecycle_changed'
	      AND changed.event_seq<=@snapshot_event_seq
	  )`;
	}
	if (lifecycle !== "closed" && lifecycle !== "archived") {
		return "SELECT actor_id FROM actors WHERE 0";
	}
	return `SELECT DISTINCT changed.subject_id AS actor_id
	  FROM events changed INDEXED BY events_actor_lifecycle_page_idx
	  WHERE changed.subject_kind='actor'
	    AND changed.event_type='actor.lifecycle_changed'
	    AND json_extract(changed.payload_json, '$.lifecycle')=@lifecycle
	    AND changed.event_seq<=@snapshot_event_seq
	    AND NOT EXISTS (
	      SELECT 1 FROM events later INDEXED BY events_subject_seq_idx
	      WHERE later.subject_kind='actor' AND later.subject_id=changed.subject_id
	        AND later.event_type='actor.lifecycle_changed'
	        AND later.event_seq>changed.event_seq
	        AND later.event_seq<=@snapshot_event_seq
	    )`;
}

function agentCandidateSourceSql(hasAdmission: boolean): string {
	return hasAdmission
		? `FROM admitted_actors admission
		  CROSS JOIN actors actor ON actor.actor_id=admission.actor_id
		  CROSS JOIN events created ON created.event_seq=(
		    SELECT MIN(candidate.event_seq) FROM events candidate
		    WHERE candidate.subject_kind='actor'
		      AND candidate.subject_id=actor.actor_id
		      AND candidate.event_type='actor.created'
		  )`
		: `FROM events created INDEXED BY events_event_type_seq_idx
		  JOIN actors actor ON actor.actor_id=created.subject_id`;
}

/** Spawn lineage and child Turn state are selected together, with no row loop. */
export function listIntrospectionAgentSpawnsSync(
	tx: StorageReader,
	input: IntrospectionHistoryListReadInput,
): AgentSpawnRow[] {
	const clauses = [
		"operation_created.event_seq<=@snapshot_event_seq",
		"child_actor_created.event_seq<=@snapshot_event_seq",
		"child_conversation_created.event_seq<=@snapshot_event_seq",
		"spawn_admitted.event_seq<=@snapshot_event_seq",
	];
	const params = baseParameters(input);
	addStringClause(
		clauses,
		params,
		input.filter?.agent_spawn_id,
		"spawn.agent_spawn_id",
		"agent_spawn_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.parent_actor_id,
		"parent.actor_id",
		"parent_actor_id",
	);
	addStringClause(
		clauses,
		params,
		input.filter?.child_actor_id,
		"child_actor.actor_id",
		"child_actor_id",
	);
	addStringClause(clauses, params, input.filter?.turn_id, "parent.turn_id", "turn_id");
	addRangeClauses(clauses, params, "spawn_admitted.event_seq", input.filter);
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT spawn.agent_spawn_id, spawn.child_turn_id,
			         child.turn_ordinal AS child_turn_ordinal,
			         child.input_item_id AS child_input_item_id,
			         child_input.json_body AS child_input_json,
			         child.actor_id AS child_actor_id,
			         child_actor.actor_kind AS child_actor_kind,
			         child.conversation_id AS child_conversation_id,
			         parent.actor_id AS parent_actor_id,
			         parent.conversation_id AS parent_conversation_id,
			         parent.turn_id AS parent_turn_id,
			         call.model_call_id AS parent_model_call_id,
			         tool.source_tool_call_item_id,
			         source_item.json_body AS source_item_json,
			         spawn_admitted.event_seq AS created_event_seq,
			         spawn_admitted.occurred_at AS created_at,
			         state.event_type AS child_state_event_type,
			         state.payload_json AS child_state_payload_json,
			         (SELECT MIN(running.occurred_at) FROM events running
			          WHERE running.subject_kind='turn'
			            AND running.subject_id=child.turn_id
			            AND running.event_type='turn.running'
			            AND running.event_seq<=@snapshot_event_seq) AS child_started_at,
			         (SELECT terminal.occurred_at FROM events terminal
			          WHERE terminal.subject_kind='turn'
			            AND terminal.subject_id=child.turn_id
			            AND terminal.event_type='turn.terminal'
			            AND terminal.event_seq<=@snapshot_event_seq
			          ORDER BY terminal.event_seq DESC LIMIT 1) AS child_terminal_at
			  FROM agent_spawns spawn
			  JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			  JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			  JOIN events operation_created
			    ON operation_created.operation_id=operation.operation_id
			   AND operation_created.event_type='operation.starting'
			  JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			  JOIN turns parent ON parent.turn_id=call.turn_id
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
			   AND child_actor.parent_actor_id=parent.actor_id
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
			  JOIN events state ON state.event_seq=(
			    SELECT MAX(candidate.event_seq) FROM events candidate
			    WHERE candidate.subject_kind='turn'
			      AND candidate.subject_id=child.turn_id
			      AND candidate.event_type IN (
			        'turn.ready','turn.running','turn.waiting','turn.pausing',
			        'turn.paused','turn.continued','turn.terminal'
			      )
			      AND candidate.event_seq<=@snapshot_event_seq
			  )
			  JOIN conversation_items child_input
			    ON child_input.item_id=child.input_item_id
			   AND child_input.conversation_id=child.conversation_id
			   AND child_input.item_kind='user_input'
			   AND child_input.producer_turn_id IS NULL
			  WHERE tool.tool_id='tool:agent.spawn'
			    AND operation.operation_kind='tool'
			    AND source_item.item_ordinal BETWEEN response_first.item_ordinal AND response_last.item_ordinal
			    AND ${clauses.join(" AND ")}
			  ORDER BY spawn_admitted.event_seq, spawn.agent_spawn_id
			  LIMIT @query_limit
			)
			SELECT * FROM page ORDER BY created_event_seq, agent_spawn_id
		`)
		.all(params) as AgentSpawnSqlRow[];
	return rows.map((row) => {
		const source = objectRecord(parseJsonValue(row.source_item_json));
		if (
			source?.tool_id !== "tool:agent.spawn" ||
			typeof source.model_tool_call_id !== "string" ||
			!Object.hasOwn(source, "arguments_json")
		) {
			throw new Error(
				"Normalized AgentSpawn Tool-call lineage is inconsistent.",
			);
		}
		const childInput = objectRecord(parseJsonValue(row.child_input_json));
		const instruction = childInput?.text;
		return {
			agent_spawn_id: row.agent_spawn_id,
			parent_actor_id: row.parent_actor_id,
			parent_conversation_id: row.parent_conversation_id,
			parent_turn_id: row.parent_turn_id,
			parent_model_call_id: row.parent_model_call_id,
			source_tool_call_item_id: row.source_tool_call_item_id,
			child_actor_id: row.child_actor_id,
			child_actor_kind: row.child_actor_kind,
			child_conversation_id: row.child_conversation_id,
			child_turn_id: row.child_turn_id,
			child_turn_status: turnStatus(
				row.child_state_event_type,
				row.child_state_payload_json,
			),
			child_turn_ordinal: row.child_turn_ordinal,
			child_input_item_id: row.child_input_item_id,
			...(typeof instruction === "string" && instruction.trim()
				? { spawn_instruction: instruction }
				: {}),
			created_event_seq: row.created_event_seq,
			created_at: row.created_at,
			...(row.child_started_at
				? { child_started_at: row.child_started_at }
				: {}),
			...(row.child_terminal_at
				? { child_terminal_at: row.child_terminal_at }
				: {}),
		};
	});
}

function conversationOwner(row: ConversationSqlRow): ConversationOwnerRow {
	if (!row.owner_actor_id) {
		return {
			kind: "default_ai_node",
			discriminator: "actor_default_ai_node",
		};
	}
	return actorOwner(row);
}

function turnOwner(row: ConversationTurnSqlRow): ConversationOwnerRow {
	if (!row.actor_id) {
		return {
			kind: "default_ai_node",
			discriminator: "actor_default_ai_node",
		};
	}
	return actorOwner(row);
}

function actorOwner(
	row: OwnerSqlRow,
): Extract<ConversationOwnerRow, { kind: "actor" }> {
	if (!row.actor_kind || !row.actor_lifecycle) {
		throw new Error("Historical conversation Actor owner is unavailable.");
	}
	return {
		kind: "actor",
		actor_id: row.owner_actor_id ?? row.actor_id ?? "",
		actor_kind: row.actor_kind,
		...(row.parent_actor_id ? { parent_actor_id: row.parent_actor_id } : {}),
		...(row.teammate_id ? { teammate_id: row.teammate_id } : {}),
		lifecycle: row.actor_lifecycle,
	};
}

function turnStatus(
	eventType: string,
	payloadJson: string,
): ConversationTurnStatus {
	if (eventType === "turn.ready") return "queued";
	if (eventType === "turn.running") return "running";
	if (eventType === "turn.pausing") return "pausing";
	if (eventType === "turn.paused") return "paused";
	const payload = objectRecord(parseJsonValue(payloadJson));
	const status = payload?.status;
	if (
		typeof status === "string" &&
		TURN_STATUSES.has(status as ConversationTurnStatus)
	)
		return status as ConversationTurnStatus;
	throw new Error(`Normalized Turn state is invalid: ${eventType}.`);
}

const TURN_STATUSES = new Set<ConversationTurnStatus>([
	"queued",
	"running",
	"pausing",
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
	"paused",
	"completed",
	"failed",
	"cancelled",
	"interrupted",
]);

function baseParameters(
	input: IntrospectionHistoryListReadInput,
): SqlParameters {
	return {
		snapshot_event_seq: input.through_event_seq,
		query_limit: Math.max(1, input.limit) + 1,
	};
}

export function addStringClause(
	clauses: string[],
	params: SqlParameters,
	value: string | undefined,
	columnSql: string,
	parameter: string,
): void {
	if (value === undefined) return;
	clauses.push(`${columnSql}=@${parameter}`);
	params[parameter] = value;
}

function addRangeClauses(
	clauses: string[],
	params: SqlParameters,
	eventSeqSql: string,
	filter: IntrospectionQueryFilter | undefined,
): void {
	if (filter?.after_event_seq !== undefined) {
		clauses.push(`${eventSeqSql}>@after_event_seq`);
		params.after_event_seq = filter.after_event_seq;
	}
	if (filter?.before_event_seq !== undefined) {
		clauses.push(`${eventSeqSql}<@before_event_seq`);
		params.before_event_seq = filter.before_event_seq;
	}
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

type OwnerSqlRow = {
	owner_actor_id?: string | null;
	actor_id?: string | null;
	actor_kind: ConversationActorKind | null;
	parent_actor_id: string | null;
	teammate_id: string | null;
	actor_lifecycle: "active" | "closed" | "archived" | null;
};

type ConversationSqlRow = OwnerSqlRow & {
	conversation_id: string;
	owner_actor_id: string | null;
	owner_discriminator: "actor_default_ai_node" | null;
	title: string;
	created_event_seq: number;
	created_at: string;
	closed_at: string | null;
};

type ConversationTurnSqlRow = OwnerSqlRow & {
	turn_id: string;
	conversation_id: string;
	input_item_id: string;
	actor_id: string | null;
	actor_discriminator: "actor_default_ai_node" | null;
	node_run_id: string | null;
	parent_turn_id: string | null;
	retry_of_turn_id: string | null;
	execution_teammate_id: string | null;
	ready_event_seq: number;
	status: ConversationTurnStatus;
	turn_ordinal: number;
	createdAt: string;
	startedAt: string | null;
	terminalAt: string | null;
};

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
	archived_at: string | null;
};

type AgentSpawnSqlRow = {
	agent_spawn_id: string;
	parent_actor_id: string;
	parent_conversation_id: string;
	parent_turn_id: string;
	parent_model_call_id: string;
	source_tool_call_item_id: string;
	source_item_json: string;
	child_actor_id: string;
	child_actor_kind: string;
	child_conversation_id: string;
	child_turn_id: string;
	child_turn_ordinal: number;
	child_input_item_id: string;
	child_input_json: string;
	created_event_seq: number;
	created_at: string;
	child_state_event_type: string;
	child_state_payload_json: string;
	child_started_at: string | null;
	child_terminal_at: string | null;
};
