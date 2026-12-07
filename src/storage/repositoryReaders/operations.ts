import { invocationSurfaceCaseSql } from "../operations/invocationSurface";
import { operationDetailFactError } from "../operations/operationDetailFactErrors";
import type { JsonValue } from "../../core";
import type {
	OperationRow,
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import { parseJsonValue } from "../utils";

const DEFAULT_OPERATION_LIMIT = 100;
const MAX_OPERATION_LIMIT = 500;
const DEFAULT_ACTIVE_OPERATION_LIMIT = 100;
const DEFAULT_RECENT_OPERATION_LIMIT = 20;

const OPERATION_EQUALITY_FILTER_COLUMNS = {
	beforeStatuses: [
		["actor_id", "lineage.actor_id"],
		["flow_run_id", "lineage.flow_run_id"],
		["conversation_id", "lineage.conversation_id"],
		["turn_id", "lineage.turn_id"],
		["node_run_id", "lineage.node_run_id"],
		["graph_snapshot_id", "lineage.graph_snapshot_id"],
		["graph_node_id", "lineage.graph_node_id"],
		["operation_kind", "lineage.operation_kind"],
		["operation_status", "lineage.operation_status"],
	],
	afterStatuses: [
		["outcome", "lineage.outcome"],
		["tool_id", "lineage.tool_id"],
		["source_model_call_id", "lineage.source_model_call_id"],
		["source_kind", "lineage.source_kind"],
		["invocation_surface", "lineage.invocation_surface"],
		["provider_id", "lineage.provider_id"],
		["model_id", "lineage.model_id"],
	],
} as const;

type OperationEqualityFilterColumn =
	(typeof OPERATION_EQUALITY_FILTER_COLUMNS)[keyof typeof OPERATION_EQUALITY_FILTER_COLUMNS][number];

export type ListOperationsInput = {
	operation_id?: string;
	actor_id?: string;
	flow_run_id?: string;
	conversation_id?: string;
	turn_id?: string;
	node_run_id?: string;
	graph_snapshot_id?: string;
	graph_node_id?: string;
	operation_kind?: OperationRow["operation_kind"];
	operation_status?: OperationRow["operation_status"];
	operation_statuses?: readonly OperationRow["operation_status"][];
	outcome?: NonNullable<OperationRow["outcome"]>;
	tool_id?: string;
	source_model_call_id?: string;
	source_kind?: "model" | "direct_turn" | "direct_node";
	invocation_surface?: string;
	provider_id?: string;
	model_id?: string;
	after_event_seq?: number;
	before_event_seq?: number;
	through_event_seq?: number;
	/** Durable exclusive boundary returned by the preceding bounded page. */
	scan_before_event_seq?: number;
	limit?: number;
};

export type OperationListPage = {
	items: OperationRow[];
	inspected_count: number;
	search_exhausted: boolean;
	next_before_event_seq?: number;
};

export type FlowRunOperationWindow = {
	active_operations: OperationRow[];
	recent_operations: OperationRow[];
	active_search_exhausted: boolean;
	active_next_before_event_seq?: number;
	recent_search_exhausted: boolean;
	recent_next_before_event_seq?: number;
};

export async function listOperations(
	db: SessionDbHandle,
	input: ListOperationsInput = {},
): Promise<OperationListPage> {
	return db.transaction((tx) => listOperationsSync(tx, input));
}

/**
 * A page-bounded latest-Operation scan. At most `limit` current Operations are
 * inspected and one additional current Operation is read only as a sentinel.
 * An Operation has at most three durable lifecycle Events, so rejecting stale
 * lifecycle Events is also bounded by a constant multiple of `limit`. Every
 * predicate is then applied by a batched exact-ID read, before any returned subtype
 * body is hydrated. A caller must continue from `next_before_event_seq` while
 * `search_exhausted` is false; an empty `items` page is not exhaustion.
 */
export function listOperationsSync(
	tx: StorageReader,
	input: ListOperationsInput = {},
): OperationListPage {
	const limit = normalizeOperationLimit(input.limit);
	if (input.operation_statuses?.length === 0) {
		return {
			items: [],
			inspected_count: 0,
			search_exhausted: true,
		};
	}
	if (input.operation_id) {
		const items = readMatchingOperationsByIdSync(tx, {
			...input,
			operation_id: input.operation_id,
		});
		return {
			items,
			inspected_count: items.length > 0 ? 1 : 0,
			search_exhausted: true,
		};
	}
	const upperBoundary = Math.min(
		input.through_event_seq === undefined
			? Number.MAX_SAFE_INTEGER
			: input.through_event_seq + 1,
		input.before_event_seq ?? Number.MAX_SAFE_INTEGER,
		input.scan_before_event_seq ?? Number.MAX_SAFE_INTEGER,
	);
	const candidates = tx.sqlite
		.prepare(`
			SELECT event_seq, operation_id
			FROM events INDEXED BY events_operation_lifecycle_page_idx
			WHERE event_type IN (
			  'operation.starting','operation.running','operation.terminal'
			)
			  AND operation_id IS NOT NULL
			  AND event_seq<@scan_upper_event_seq
			  AND (@after_event_seq IS NULL OR event_seq>@after_event_seq)
			  AND NOT EXISTS (
			    SELECT 1
			    FROM events newer INDEXED BY events_operation_seq_idx
			    WHERE newer.operation_id=events.operation_id
			      AND newer.event_type IN (
			        'operation.starting','operation.running','operation.terminal'
			      )
			      AND newer.event_seq>events.event_seq
			      AND (@through_event_seq IS NULL
			           OR newer.event_seq<=@through_event_seq)
			  )
			ORDER BY event_seq DESC, operation_id DESC
			LIMIT @scan_limit
		`)
		.all({
			scan_upper_event_seq:
				upperBoundary === Number.MAX_SAFE_INTEGER
					? Number.MAX_SAFE_INTEGER
					: upperBoundary,
			after_event_seq: input.after_event_seq ?? null,
			through_event_seq: input.through_event_seq ?? null,
			scan_limit: limit + 1,
		}) as Array<{ event_seq: number; operation_id: string }>;
	const inspected = candidates.slice(0, limit);
	const matchingById = new Map(
		readOperationsByIdsSync(tx, inspected.map((candidate) => candidate.operation_id), input)
			.map((row) => [row.operation_id, row] as const),
	);
	const items: OperationRow[] = [];
	for (const candidate of inspected) {
		const row = matchingById.get(candidate.operation_id);
		if (row?.latest_event_seq === candidate.event_seq) items.push(row);
	}
	const searchExhausted = candidates.length <= limit;
	return {
		items,
		inspected_count: inspected.length,
		search_exhausted: searchExhausted,
		...(!searchExhausted && inspected.length > 0
			? { next_before_event_seq: inspected.at(-1)?.event_seq }
			: {}),
	};
}

/** Behavioral queries select matching lineage before applying their result cap.
 * The legacy cursor reader above intentionally caps scanned candidates instead. */
export function listMatchingOperationsSync(
	tx: StorageReader,
	input: ListOperationsInput = {},
): OperationListPage {
	if (input.operation_id) return listOperationsSync(tx, input);
	const limit = normalizeOperationLimit(input.limit);
	const candidates = readMatchingOperationsByIdsSync(tx, input);
	const items = candidates.slice(0, limit);
	return {
		items,
		inspected_count: items.length,
		search_exhausted: candidates.length <= limit,
	};
}

/** Reconstruct an already-admitted set without applying the recent-page limit.
 * Each batch retains the single-ID reader's lineage and lifecycle validation. */
export function readOperationsByIdsSync(
	tx: StorageReader,
	operationIds: readonly string[],
	input: Omit<ListOperationsInput, "operation_id" | "limit" | "scan_before_event_seq"> = {},
): OperationRow[] {
	const ids = [...new Set(operationIds)];
	const rows: OperationRow[] = [];
	for (let offset = 0; offset < ids.length; offset += MAX_OPERATION_LIMIT) {
		const batch = ids.slice(offset, offset + MAX_OPERATION_LIMIT);
		rows.push(...readMatchingOperationsByIdsSync(tx, { ...input, limit: batch.length }, batch));
	}
	return rows.sort((left, right) => right.latest_event_seq - left.latest_event_seq ||
		(right.operation_id > left.operation_id ? 1 : right.operation_id < left.operation_id ? -1 : 0));
}

/** Exact-ID compact Operation reconstruction used by the bounded scan. */
function readMatchingOperationsByIdSync(
	tx: StorageReader,
	input: ListOperationsInput & { operation_id: string },
): OperationRow[] {
	return readMatchingOperationsByIdsSync(tx, input, [input.operation_id]);
}

function readMatchingOperationsByIdsSync(
	tx: StorageReader,
	input: ListOperationsInput,
	operationIds?: readonly string[],
): OperationRow[] {
	const limit = normalizeOperationLimit(input.limit);
	const where: string[] = [];
	const params: Record<string, string | number | null> = {
		query_limit: limit + 1,
		through_event_seq: input.through_event_seq ?? null,
	};
	const idParams = operationIds?.map((id, index) => {
		params[`operation_id_${index}`] = id;
		return `@operation_id_${index}`;
	});
	if (idParams) where.push(`lineage.operation_id IN (${idParams.join(", ")})`);
	appendOperationEqualityFilters(
		input, OPERATION_EQUALITY_FILTER_COLUMNS.beforeStatuses, where, params,
	);
	if (input.operation_statuses) {
		if (input.operation_statuses.length === 0) return [];
		const placeholders = input.operation_statuses.map((status, index) => {
			const key = `operation_status_${index}`;
			params[key] = status;
			return `@${key}`;
		});
		where.push(`lineage.operation_status IN (${placeholders.join(", ")})`);
	}
	appendOperationEqualityFilters(
		input, OPERATION_EQUALITY_FILTER_COLUMNS.afterStatuses, where, params,
	);
	if (input.after_event_seq !== undefined) {
		where.push("lineage.latest_event_seq>@after_event_seq");
		params.after_event_seq = input.after_event_seq;
	}
	if (input.before_event_seq !== undefined) {
		where.push("lineage.latest_event_seq<@before_event_seq");
		params.before_event_seq = input.before_event_seq;
	}
	const rows = tx.sqlite
		.prepare(`
				${operationLineageCte(input, where)}
				SELECT * FROM lineage
				ORDER BY latest_event_seq DESC, operation_id DESC
		`)
		.all(params) as OperationSqlRow[];
	return rows.map(operationFromRow);
}

function appendOperationEqualityFilters(
	input: ListOperationsInput,
	columns: readonly OperationEqualityFilterColumn[],
	where: string[],
	params: Record<string, string | number | null>,
): void {
	for (const [key, column] of columns) {
		if (input[key]) {
			where.push(`${column}=@${key}`);
			params[key] = input[key];
		}
	}
}

export async function readOperation(
	db: SessionDbHandle,
	operationId: string,
): Promise<OperationRow | null> {
	return db.transaction((tx) => readOperationSync(tx, operationId));
}

export function readOperationSync(
	tx: StorageReader,
	operationId: string,
): OperationRow | null {
	return (
		listOperationsSync(tx, { operation_id: operationId, limit: 1 }).items[0] ??
		null
	);
}

export async function listFlowRunOperationWindow(
	db: SessionDbHandle,
	flowRunId: string,
	options: {
		activeLimit?: number;
		recentLimit?: number;
		activeBeforeEventSeq?: number;
		recentBeforeEventSeq?: number;
	} = {},
): Promise<FlowRunOperationWindow> {
	return db.transaction((tx) =>
		listFlowRunOperationWindowSync(tx, flowRunId, options),
	);
}

export function listFlowRunOperationWindowSync(
	tx: StorageReader,
	flowRunId: string,
	options: {
		activeLimit?: number;
		recentLimit?: number;
		activeBeforeEventSeq?: number;
		recentBeforeEventSeq?: number;
	} = {},
): FlowRunOperationWindow {
	const activeLimit = normalizeOperationLimit(
		options.activeLimit ?? DEFAULT_ACTIVE_OPERATION_LIMIT,
	);
	const recentLimit = normalizeOperationLimit(
		options.recentLimit ?? DEFAULT_RECENT_OPERATION_LIMIT,
	);
	const active = listOperationsSync(tx, {
		flow_run_id: flowRunId,
		operation_statuses: ["starting", "running"],
		scan_before_event_seq: options.activeBeforeEventSeq,
		limit: activeLimit,
	});
	const recent = listOperationsSync(tx, {
		flow_run_id: flowRunId,
		operation_statuses: ["finished", "crashed"],
		scan_before_event_seq: options.recentBeforeEventSeq,
		limit: recentLimit,
	});
	return {
		active_operations: active.items,
		recent_operations: recent.items,
		active_search_exhausted: active.search_exhausted,
		...(active.next_before_event_seq === undefined
			? {}
			: { active_next_before_event_seq: active.next_before_event_seq }),
		recent_search_exhausted: recent.search_exhausted,
		...(recent.next_before_event_seq === undefined
			? {}
			: { recent_next_before_event_seq: recent.next_before_event_seq }),
	};
}

function operationLineageCte(
	input: ListOperationsInput,
	where: readonly string[],
): string {
	return `
		WITH
		candidate_lineage AS NOT MATERIALIZED (
		  SELECT operation.operation_id, operation.operation_kind,
		         CASE
		           WHEN @through_event_seq IS NULL THEN operation.operation_status
		           WHEN latest.event_type='operation.terminal' THEN
		             CASE WHEN json_valid(latest.payload_json)
		                  THEN json_extract(latest.payload_json, '$.operation_status')
		                  ELSE NULL END
		           WHEN latest.event_type='operation.running' THEN 'running'
		           ELSE 'starting'
		         END AS operation_status,
		         CASE
		           WHEN @through_event_seq IS NULL THEN operation.outcome
		           WHEN latest.event_type='operation.terminal' AND json_valid(latest.payload_json)
		             THEN json_extract(latest.payload_json, '$.outcome')
		           ELSE NULL
		         END AS outcome,
		         COALESCE(model_turn.turn_id, tool_source_turn.turn_id,
		                  tool_direct_turn.turn_id, shell_source_turn.turn_id,
		                  shell_direct_turn.turn_id) AS turn_id,
		         COALESCE(model_turn.conversation_id, tool_source_turn.conversation_id,
		                  tool_direct_turn.conversation_id,
		                  shell_source_turn.conversation_id,
		                  shell_direct_turn.conversation_id) AS conversation_id,
		         COALESCE(model_turn.actor_id, model_conversation.owner_actor_id,
		                  tool_source_turn.actor_id, tool_source_conversation.owner_actor_id,
		                  tool_direct_turn.actor_id, tool_direct_conversation.owner_actor_id,
		                  shell_source_turn.actor_id, shell_source_conversation.owner_actor_id,
		                  shell_direct_turn.actor_id, shell_direct_conversation.owner_actor_id)
		           AS actor_id,
		         COALESCE(model_turn.node_run_id, tool_source_turn.node_run_id,
		                  tool_direct_turn.node_run_id, tool.direct_node_run_id,
		                  execution.node_run_id, shell_source_turn.node_run_id,
		                  shell_direct_turn.node_run_id, shell_tool.direct_node_run_id)
		           AS node_run_id,
		         node.flow_run_id, node.graph_node_id, node.attempt,
		         flow.graph_snapshot_id, latest.event_seq AS latest_event_seq,
		         model.provider_id, model.model_id, tool.tool_id,
		         tool.source_model_call_id,
		         CASE
		           WHEN tool.source_model_call_id IS NOT NULL THEN 'model'
		           WHEN tool.direct_turn_id IS NOT NULL THEN 'direct_turn'
		           WHEN tool.direct_node_run_id IS NOT NULL THEN 'direct_node'
		           ELSE NULL
		         END AS source_kind,
		         ${invocationSurfaceSql(input)} AS invocation_surface,
		         (model.model_call_id IS NOT NULL) AS model_count,
		         (tool.tool_invocation_id IS NOT NULL) AS tool_count,
		         (execution.typescript_execution_id IS NOT NULL) AS typescript_count,
		         (shell.process_ref IS NOT NULL) AS shell_count
		  FROM operations operation
		  JOIN events latest ON latest.event_seq=(
		    SELECT MAX(state.event_seq) FROM events state
		    WHERE state.operation_id=operation.operation_id
		      AND state.event_type IN (
		        'operation.starting','operation.running','operation.terminal'
		      )
		      AND (@through_event_seq IS NULL OR state.event_seq<=@through_event_seq)
		  )
		  LEFT JOIN model_calls model ON model.model_call_id=operation.operation_id
		  LEFT JOIN turns model_turn ON model_turn.turn_id=model.turn_id
		  LEFT JOIN conversations model_conversation
		    ON model_conversation.conversation_id=model_turn.conversation_id
		  LEFT JOIN tool_invocations tool
		    ON tool.tool_invocation_id=operation.operation_id
		  LEFT JOIN model_calls tool_source_call
		    ON tool_source_call.model_call_id=tool.source_model_call_id
		  LEFT JOIN turns tool_source_turn
		    ON tool_source_turn.turn_id=tool_source_call.turn_id
		  LEFT JOIN actors tool_source_actor
		    ON tool_source_actor.actor_id=tool_source_turn.actor_id
		  LEFT JOIN conversations tool_source_conversation
		    ON tool_source_conversation.conversation_id=tool_source_turn.conversation_id
		  LEFT JOIN turns tool_direct_turn ON tool_direct_turn.turn_id=tool.direct_turn_id
		  LEFT JOIN conversations tool_direct_conversation
		    ON tool_direct_conversation.conversation_id=tool_direct_turn.conversation_id
		  LEFT JOIN typescript_executions execution
		    ON execution.typescript_execution_id=operation.operation_id
		  LEFT JOIN shell_processes shell ON shell.process_ref=operation.operation_id
		  LEFT JOIN tool_invocations shell_tool
		    ON shell_tool.tool_invocation_id=shell.origin_tool_invocation_id
		  LEFT JOIN model_calls shell_source_call
		    ON shell_source_call.model_call_id=shell_tool.source_model_call_id
		  LEFT JOIN turns shell_source_turn
		    ON shell_source_turn.turn_id=shell_source_call.turn_id
		  LEFT JOIN conversations shell_source_conversation
		    ON shell_source_conversation.conversation_id=shell_source_turn.conversation_id
		  LEFT JOIN turns shell_direct_turn
		    ON shell_direct_turn.turn_id=shell_tool.direct_turn_id
		  LEFT JOIN conversations shell_direct_conversation
		    ON shell_direct_conversation.conversation_id=shell_direct_turn.conversation_id
		  LEFT JOIN node_runs node ON node.node_run_id=COALESCE(
		    model_turn.node_run_id, tool_source_turn.node_run_id,
		    tool_direct_turn.node_run_id, tool.direct_node_run_id,
		    execution.node_run_id, shell_source_turn.node_run_id,
		    shell_direct_turn.node_run_id, shell_tool.direct_node_run_id
		  )
		  LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		  ${
				input.invocation_surface
					? `LEFT JOIN graph_snapshots graph_snapshot
		    ON graph_snapshot.graph_snapshot_id=flow.graph_snapshot_id`
					: ""
			}
		  WHERE latest.operation_id IS NOT NULL
		    AND latest.event_type IN (
		      'operation.starting','operation.running','operation.terminal'
		    )
		    AND (@through_event_seq IS NULL OR latest.event_seq<=@through_event_seq)
		    ${operationEventAdmissionSql(input)}
		    AND NOT EXISTS (
		      SELECT 1 FROM events newer
		      WHERE newer.operation_id=latest.operation_id
		        AND newer.event_type IN (
		          'operation.starting','operation.running','operation.terminal'
		        )
		        AND newer.event_seq>latest.event_seq
		        AND (@through_event_seq IS NULL OR newer.event_seq<=@through_event_seq)
		    )
		),
		page AS MATERIALIZED (
		  SELECT * FROM candidate_lineage lineage
		  ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
		  ORDER BY latest_event_seq DESC, operation_id DESC
		  LIMIT @query_limit
		),
		operation_lifecycle AS (
		  SELECT event.operation_id,
		         SUM(event.event_type='operation.starting') AS start_count,
		         SUM(event.event_type='operation.running') AS running_count,
		         SUM(event.event_type='operation.terminal') AS terminal_count,
		         MIN(CASE WHEN event.event_type='operation.starting'
		                  THEN event.event_seq END) AS starting_event_seq,
		         MAX(CASE WHEN event.event_type='operation.running'
		                  THEN event.event_seq END) AS running_event_seq,
		         MAX(CASE WHEN event.event_type='operation.terminal'
		                  THEN event.event_seq END) AS terminal_event_seq,
		         MAX(event.event_seq) AS latest_event_seq,
		         MAX(CASE WHEN event.event_type='operation.starting'
		                  THEN event.occurred_at END) AS starting_at,
		         MAX(CASE WHEN event.event_type='operation.running'
		                  THEN event.occurred_at END) AS running_at,
		         MAX(CASE WHEN event.event_type='operation.terminal'
		                  THEN event.occurred_at END) AS terminal_event_at,
		         MAX(CASE WHEN event.event_type='operation.terminal'
		                  THEN event.payload_json END) AS terminal_payload_json
		  FROM page
		  CROSS JOIN events event INDEXED BY events_operation_seq_idx
		    ON event.operation_id=page.operation_id
		  WHERE event.event_type IN (
		    'operation.starting','operation.running','operation.terminal'
		  )
		    AND (@through_event_seq IS NULL OR event.event_seq<=@through_event_seq)
		  GROUP BY event.operation_id
		),
		lineage AS (
		  SELECT operation.operation_id, operation.operation_kind,
		         CASE
		           WHEN @through_event_seq IS NULL THEN operation.operation_status
		           WHEN lifecycle.terminal_event_seq IS NOT NULL THEN
		             CASE WHEN json_valid(lifecycle.terminal_payload_json)
		                  THEN json_extract(lifecycle.terminal_payload_json, '$.operation_status')
		                  ELSE NULL END
		           WHEN lifecycle.running_event_seq IS NOT NULL THEN 'running'
		           ELSE 'starting'
		         END AS operation_status,
		         CASE
		           WHEN @through_event_seq IS NULL THEN operation.outcome
		           WHEN lifecycle.terminal_event_seq IS NOT NULL THEN
		             CASE WHEN json_valid(lifecycle.terminal_payload_json)
		                  THEN json_extract(lifecycle.terminal_payload_json, '$.outcome')
		                  ELSE NULL END
		           ELSE NULL
		         END AS outcome,
		         CASE WHEN @through_event_seq IS NULL THEN operation.created_at
		              ELSE lifecycle.starting_at END AS created_at,
		         CASE WHEN @through_event_seq IS NULL THEN operation.started_at
		              ELSE lifecycle.running_at END AS started_at,
		         CASE WHEN @through_event_seq IS NULL THEN operation.updated_at
		              ELSE CASE WHEN lifecycle.terminal_event_seq IS NOT NULL
		                        THEN lifecycle.terminal_event_at
		                        WHEN lifecycle.running_event_seq IS NOT NULL
		                        THEN lifecycle.running_at ELSE lifecycle.starting_at END
		         END AS updated_at,
		         CASE WHEN @through_event_seq IS NULL THEN operation.terminal_at
		              ELSE lifecycle.terminal_event_at END AS terminal_at,
		         page.turn_id, page.conversation_id, page.actor_id, page.node_run_id,
		         page.flow_run_id, page.graph_node_id, page.attempt,
		         page.graph_snapshot_id,
		         lifecycle.starting_event_seq, lifecycle.latest_event_seq,
		         lifecycle.start_count, lifecycle.running_count,
		         lifecycle.terminal_count, lifecycle.running_event_seq,
		         lifecycle.terminal_event_seq, lifecycle.terminal_payload_json,
		         page.provider_id, page.model_id, page.tool_id, page.source_kind,
		         page.invocation_surface, page.model_count, page.tool_count,
		         page.typescript_count, page.shell_count
		  FROM page
		  JOIN operations operation ON operation.operation_id=page.operation_id
		  JOIN operation_lifecycle lifecycle
		    ON lifecycle.operation_id=page.operation_id
		)
	`;
}

function operationEventAdmissionSql(input: ListOperationsInput): string {
	const clauses: string[] = [];
	if (input.operation_kind) {
		clauses.push("operation.operation_kind=@operation_kind");
	}
	if (input.operation_status) {
		clauses.push(
			operationStateEventPredicate(input.operation_status, "@operation_status"),
		);
		if (input.through_event_seq === undefined) {
			clauses.push("operation.operation_status=@operation_status");
		}
	}
	if (input.operation_statuses) {
		clauses.push(
			`(${input.operation_statuses
				.map((status, index) =>
					operationStateEventPredicate(status, `@operation_status_${index}`),
				)
				.join(" OR ")})`,
		);
		if (input.through_event_seq === undefined) {
			clauses.push(
				`operation.operation_status IN (${input.operation_statuses
					.map((_, index) => `@operation_status_${index}`)
					.join(", ")})`,
			);
		}
	}
	if (input.outcome) {
		clauses.push(
			"latest.event_type='operation.terminal'",
			"json_extract(latest.payload_json, '$.outcome')=@outcome",
		);
	}
	if (input.after_event_seq !== undefined) {
		clauses.push("latest.event_seq>@after_event_seq");
	}
	if (input.before_event_seq !== undefined) {
		clauses.push("latest.event_seq<@before_event_seq");
	}
	if (input.provider_id) clauses.push("model.provider_id=@provider_id");
	if (input.model_id) clauses.push("model.model_id=@model_id");
	if (input.tool_id) clauses.push("tool.tool_id=@tool_id");
	if (input.source_model_call_id) {
		clauses.push("tool.source_model_call_id=@source_model_call_id");
	}
	return clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
}

function operationStateEventPredicate(
	status: OperationRow["operation_status"],
	parameter: string,
): string {
	if (status === "starting") {
		return `(latest.event_type='operation.starting' AND ${parameter}='starting')`;
	}
	if (status === "running") {
		return `(latest.event_type='operation.running' AND ${parameter}='running')`;
	}
	return `(latest.event_type='operation.terminal' AND
		json_extract(latest.payload_json, '$.operation_status')=${parameter})`;
}

function invocationSurfaceSql(input: ListOperationsInput): string {
	if (!input.invocation_surface) return "NULL";
	return invocationSurfaceCaseSql({
		fromModelCall: "tool.source_model_call_id IS NOT NULL",
		directNode: "tool.direct_node_run_id IS NOT NULL",
		nodeKind: graphNodeKindSql(),
		actorKind: "tool_source_actor.actor_kind",
		isSpawnedAgent: `EXISTS(
	      SELECT 1 FROM agent_spawns source_spawn
	      JOIN turns spawned_turn ON spawned_turn.turn_id=source_spawn.child_turn_id
	      WHERE spawned_turn.actor_id=tool_source_turn.actor_id
	    )`,
	});
}

function graphNodeKindSql(): string {
	return `(SELECT json_extract(graph_node.value, '$.kind')
	          FROM json_each(graph_snapshot.graph_json, '$.graph.nodes') graph_node
	          WHERE json_extract(graph_node.value, '$.graph_node_id')=node.graph_node_id
	          LIMIT 1)`;
}

function operationFromRow(row: OperationSqlRow): OperationRow {
	const subtypeCount =
		row.model_count + row.tool_count + row.typescript_count + row.shell_count;
	const expected = row[`${row.operation_kind}_count`];
	if (
		subtypeCount !== 1 ||
		expected !== 1 ||
		row.starting_event_seq === null ||
		row.latest_event_seq === null ||
		row.start_count !== 1 ||
		row.running_count > 1 ||
		row.terminal_count > 1 ||
		(row.running_event_seq !== null &&
			row.running_event_seq <= row.starting_event_seq) ||
		(row.terminal_event_seq !== null &&
			(row.terminal_event_seq !== row.latest_event_seq ||
				row.terminal_event_seq <= row.starting_event_seq))
	) {
		return operationDetailFactError(
			"operation_subtype_invalid",
			`Operation ${row.operation_id} has an invalid child or lifecycle boundary.`,
		);
	}
	assertOperationLifecyclePayload(row);
	return {
		operation_id: row.operation_id,
		operation_kind: row.operation_kind,
		operation_status: row.operation_status,
		outcome: row.outcome ?? undefined,
		actor_id: row.actor_id ?? undefined,
		conversation_id: row.conversation_id ?? undefined,
		turn_id: row.turn_id ?? undefined,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_snapshot_id: row.graph_snapshot_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		attempt: row.attempt ?? undefined,
		created_at: row.created_at,
		started_at: row.started_at ?? undefined,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at ?? undefined,
		starting_event_seq: row.starting_event_seq,
		latest_event_seq: row.latest_event_seq,
	};
}

function assertOperationLifecyclePayload(row: OperationSqlRow): void {
	const active = row.terminal_event_seq === null;
	if (active) {
		const expectedStatus =
			row.running_event_seq === null ? "starting" : "running";
		if (row.operation_status !== expectedStatus || row.outcome !== null) {
			operationDetailFactError(
				"operation_lifecycle_invalid",
				`Operation ${row.operation_id} active lifecycle mismatches its Events.`,
			);
		}
		return;
	}
	const payload = parseJsonValue(row.terminal_payload_json);
	if (!isJsonRecord(payload) || Object.keys(payload).length !== 2) {
		operationDetailFactError(
			"operation_lifecycle_invalid",
			`Operation ${row.operation_id} terminal Event payload is malformed.`,
		);
	}
	const status = payload.operation_status;
	const outcome = payload.outcome;
	const validStatus = status === "finished" || status === "crashed";
	const validOutcome =
		outcome === "success" ||
		outcome === "failure" ||
		outcome === "denied" ||
		outcome === "invalid" ||
		outcome === "cancelled" ||
		outcome === "interrupted" ||
		outcome === "unknown";
	if (
		!validStatus ||
		!validOutcome ||
		(status === "crashed" &&
			outcome !== "failure" &&
			outcome !== "interrupted" &&
			outcome !== "unknown") ||
		row.operation_status !== status ||
		row.outcome !== outcome
	) {
		operationDetailFactError(
			"operation_lifecycle_invalid",
			`Operation ${row.operation_id} terminal lifecycle mismatches its Event.`,
		);
	}
}

function isJsonRecord(
	value: JsonValue | undefined,
): value is Record<string, JsonValue> {
	return (
		value !== null &&
		value !== undefined &&
		typeof value === "object" &&
		!Array.isArray(value)
	);
}

function normalizeOperationLimit(value: number | undefined): number {
	if (value === undefined) return DEFAULT_OPERATION_LIMIT;
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error("Operation list limit must be a positive safe integer.");
	}
	return Math.min(value, MAX_OPERATION_LIMIT);
}

type OperationSqlRow = {
	operation_id: string;
	operation_kind: OperationRow["operation_kind"];
	operation_status: OperationRow["operation_status"];
	outcome: OperationRow["outcome"] | null;
	actor_id: string | null;
	conversation_id: string | null;
	turn_id: string | null;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_snapshot_id: string | null;
	graph_node_id: string | null;
	attempt: number | null;
	created_at: string;
	started_at: string | null;
	updated_at: string;
	terminal_at: string | null;
	starting_event_seq: number | null;
	latest_event_seq: number | null;
	start_count: number;
	running_count: number;
	terminal_count: number;
	running_event_seq: number | null;
	terminal_event_seq: number | null;
	terminal_payload_json: string | null;
	provider_id: string | null;
	model_id: string | null;
	tool_id: string | null;
	model_count: number;
	tool_count: number;
	typescript_count: number;
	shell_count: number;
};
