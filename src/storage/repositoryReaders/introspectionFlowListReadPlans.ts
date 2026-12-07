import { addStringClause } from "./introspectionHistoryListReadPlans";
import { resultObjectReadableText, type JsonValue } from "../../core";
import { getArtifactTextsByIdsSync } from "../operations/artifactStore";
import type {
	FlowVariableRow,
	FlowRunRow,
	GuardCheckRow,
	GuardPolicyDecisionRow,
	InputRequestRow,
	NodeResultRow,
	NodeRunRow,
	OutputNodeEmissionRow,
	StorageTransaction,
	StorageReader,
} from "../types";
import { parseJsonValue, stableJson } from "../utils";

export type IntrospectionFlowListFilter = {
	node_result_id?: string;
	guard_id?: string;
	variable_names?: string[];
	flow_run_id?: string;
	node_run_id?: string;
	graph_version_id?: string;
	graph_node_id?: string;
	input_request_id?: string;
	output_emission_id?: string;
	guard_check_id?: string;
	policy_decision_id?: string;
	status?: string;
	outcome?: string;
	after_event_seq?: number;
	before_event_seq?: number;
};

export type IntrospectionFlowListReadInput = {
	filter: IntrospectionFlowListFilter;
	limit: number;
	through_event_seq: number;
	include_content: "none" | "preview" | "refs";
};

type SqlParameters = Record<string, string | number | null>;

/**
 * Reconstructs one FlowRun from its registered Event prefix. The mutable
 * flow_runs row supplies only immutable identity; status, timestamps and the
 * recovery pointer are derived from normalized lifecycle/recovery Events <= S.
 */
export function readIntrospectionFlowRunSync(
	tx: StorageReader,
	flowRunId: string,
	throughEventSeq: number,
): FlowRunRow | null {
	const row = tx.sqlite
		.prepare(`
			SELECT flow.flow_run_id, flow.graph_snapshot_id, snapshot.graph_id,
			       created.occurred_at AS created_at,
			       (SELECT MIN(running.occurred_at) FROM events running
			        WHERE running.subject_kind='flow_run'
			          AND running.subject_id=flow.flow_run_id
			          AND running.event_type='flow_run.running'
			          AND running.event_seq<=@snapshot_event_seq) AS started_at,
			       (SELECT terminal.occurred_at FROM events terminal
			        WHERE terminal.subject_kind='flow_run'
			          AND terminal.subject_id=flow.flow_run_id
			          AND terminal.event_type='flow_run.terminal'
			          AND terminal.event_seq<=@snapshot_event_seq
			        ORDER BY terminal.event_seq DESC LIMIT 1) AS terminal_at
			FROM flow_runs flow
			JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN events created
			  ON created.subject_kind='flow_run'
			 AND created.subject_id=flow.flow_run_id
			 AND created.event_type='flow_run.created'
			 AND created.event_seq<=@snapshot_event_seq
			 AND json_extract(created.payload_json, '$.graph_snapshot_id')=
			     flow.graph_snapshot_id
			WHERE flow.flow_run_id=@flow_run_id
		`)
		.get({
			flow_run_id: flowRunId,
			snapshot_event_seq: throughEventSeq,
		}) as HistoricalFlowRunSqlRow | undefined;
	if (!row) return null;

	const state = reconstructHistoricalFlowRunState(tx, flowRunId, throughEventSeq);
	const { status } = state;
	const terminal = ["succeeded", "failed", "cancelled", "interrupted"].includes(
		status,
	);
	return {
		flow_run_id: row.flow_run_id,
		graph_id: row.graph_id,
		graph_version_id: row.graph_snapshot_id,
		status,
		active: !terminal,
		created_at: row.created_at,
		...(row.started_at ? { started_at: row.started_at } : {}),
		updated_at: state.updated_at,
		...(row.terminal_at ? { terminal_at: row.terminal_at } : {}),
	};
}

/**
 * Replays the registered state Events for one FlowRun in event-sequence order.
 * A Flow dependency status is an aggregate rather than a copied Event payload,
 * so its timestamp is the Event boundary at which that aggregate last changed.
 */
function reconstructHistoricalFlowRunState(
	tx: StorageReader,
	flowRunId: string,
	throughEventSeq: number,
): HistoricalFlowRunState {
	const rows = tx.sqlite
		.prepare(`
			WITH scoped_nodes AS (
			  SELECT node_run_id FROM node_runs WHERE flow_run_id=@flow_run_id
			), scoped_turns AS (
			  SELECT turn_id FROM turns
			  WHERE node_run_id IN (SELECT node_run_id FROM scoped_nodes)
			), state_events AS (
			  SELECT event.event_seq, event.occurred_at, event.subject_kind,
			         event.subject_id, event.event_type, event.payload_json,
			         event.caused_by_event_seq,
			         CASE
			           WHEN event.subject_kind='node_run' THEN event.subject_id
			           WHEN event.subject_kind='turn' THEN (
			             SELECT owner.node_run_id FROM turns owner
			             WHERE owner.turn_id=event.subject_id
			           )
			         END AS owner_node_run_id
			  FROM events event
			  WHERE event.event_seq<=@snapshot_event_seq AND (
			    (event.subject_kind='flow_run' AND event.subject_id=@flow_run_id
			      AND event.event_type IN (
			        'flow_run.created','flow_run.running','flow_run.pausing',
			        'flow_run.paused','flow_run.continued','flow_run.terminal'
			      )) OR
			    (event.subject_kind='node_run'
			      AND event.subject_id IN (SELECT node_run_id FROM scoped_nodes)
			      AND event.event_type IN (
			        'node_run.ready','node_run.running','node_run.waiting',
			        'node_run.terminal'
			      )) OR
			    (event.subject_kind='turn'
			      AND event.subject_id IN (SELECT turn_id FROM scoped_turns)
			      AND event.event_type IN (
			        'turn.ready','turn.running','turn.waiting','turn.pausing',
			        'turn.paused','turn.continued','turn.terminal'
			      ))
			  )
			)
			SELECT * FROM state_events ORDER BY event_seq
		`)
		.all({
			flow_run_id: flowRunId,
			snapshot_event_seq: throughEventSeq,
		}) as HistoricalFlowRunStateEventSqlRow[];
	const nodeStates = new Map<string, HistoricalDependencySubjectState>();
	const turnStates = new Map<string, HistoricalDependencySubjectState>();
	let directStatus: string | undefined;
	let status: string | undefined;
	let updatedAt: string | undefined;
	let directEventSeq = -1;
	for (const row of rows) {
		if (row.subject_kind === "flow_run") {
			directStatus = directFlowRunEventStatus(row);
			directEventSeq = row.event_seq;
		} else if (row.subject_kind === "node_run") {
			applyHistoricalNodeEvent(nodeStates, row);
		} else if (row.subject_kind === "turn") {
			applyHistoricalTurnEvent(turnStates, row);
		} else {
			throw new Error(`historical_flow_subject_invalid: ${row.subject_kind}`);
		}
		const nextStatus =
			row.event_seq === directEventSeq
				? directStatus
				: historicalFlowRunAggregateStatus(
						directStatus,
						nodeStates,
						turnStates,
					);
		if (!nextStatus) {
			throw new Error(`historical_flow_state_invalid: ${flowRunId}`);
		}
		if (row.subject_kind === "flow_run" || nextStatus !== status) {
			updatedAt = row.occurred_at;
		}
		status = nextStatus;
	}
	if (!status || !updatedAt) {
		throw new Error(`historical_flow_state_invalid: ${flowRunId}`);
	}
	return {
		status,
		updated_at: updatedAt,
	};
}

function directFlowRunEventStatus(row: HistoricalFlowRunStateEventSqlRow): string {
	switch (row.event_type) {
		case "flow_run.created":
			return "queued";
		case "flow_run.running":
			return "running";
		case "flow_run.pausing":
			return "pausing";
		case "flow_run.paused":
			return "paused";
		case "flow_run.continued":
		case "flow_run.terminal":
			return requiredEventStatus(row.payload_json, row.event_type);
		default:
			throw new Error(`historical_flow_event_invalid: ${row.event_type}`);
	}
}

function applyHistoricalNodeEvent(
	nodeStates: Map<string, HistoricalDependencySubjectState>,
	row: HistoricalFlowRunStateEventSqlRow,
): void {
	if (row.owner_node_run_id !== row.subject_id) {
		throw new Error(`historical_node_owner_invalid: ${row.subject_id}`);
	}
	switch (row.event_type) {
		case "node_run.ready":
			nodeStates.set(row.subject_id, { status: "ready" });
			return;
		case "node_run.running":
			nodeStates.set(row.subject_id, { status: "running" });
			return;
		case "node_run.waiting":
		case "node_run.terminal":
			nodeStates.set(row.subject_id, {
				status: requiredEventStatus(row.payload_json, row.event_type),
			});
			return;
		default:
			throw new Error(`historical_node_event_invalid: ${row.event_type}`);
	}
}

function applyHistoricalTurnEvent(
	turnStates: Map<string, HistoricalDependencySubjectState>,
	row: HistoricalFlowRunStateEventSqlRow,
): void {
	if (!row.owner_node_run_id) {
		throw new Error(`historical_turn_owner_invalid: ${row.subject_id}`);
	}
	let status: string;
	switch (row.event_type) {
		case "turn.ready":
			status = "queued";
			break;
		case "turn.running":
			status = "running";
			break;
		case "turn.pausing":
			status = "pausing";
			break;
		case "turn.paused":
			status = "paused";
			break;
		case "turn.waiting":
		case "turn.continued":
		case "turn.terminal":
			status = requiredEventStatus(row.payload_json, row.event_type);
			break;
		default:
			throw new Error(`historical_turn_event_invalid: ${row.event_type}`);
	}
	turnStates.set(row.subject_id, {
		owner_node_run_id: row.owner_node_run_id,
		status,
	});
}

function historicalFlowRunAggregateStatus(
	directStatus: string | undefined,
	nodeStates: ReadonlyMap<string, HistoricalDependencySubjectState>,
	turnStates: ReadonlyMap<string, HistoricalDependencySubjectState>,
): string | undefined {
	if (
		!directStatus ||
		directStatus === "queued" ||
		directStatus === "pausing" ||
		directStatus === "paused" ||
		FLOW_TERMINAL_STATUSES.has(directStatus)
	) {
		return directStatus;
	}
	const waiting = new Set<string>();
	for (const [nodeRunId, state] of nodeStates) {
		if (state.status.startsWith("waiting_")) waiting.add(state.status);
	}
	for (const state of turnStates.values()) {
		if (state.status.startsWith("waiting_")) waiting.add(state.status);
	}
	if (waiting.has("waiting_input")) return "waiting_input";
	if (waiting.has("waiting_agent")) return "waiting_agent";
	if (waiting.has("waiting_tool")) return "waiting_tool";
	return "running";
}

function requiredEventStatus(payloadJson: string, eventType: string): string {
	const payload = parseJsonValue(payloadJson);
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error(`historical_event_payload_invalid: ${eventType}`);
	}
	const status = payload.status;
	if (typeof status !== "string" || status.length === 0) {
		throw new Error(`historical_event_status_invalid: ${eventType}`);
	}
	const allowed = EVENT_STATUSES[eventType];
	if (!allowed?.has(status)) {
		throw new Error(`historical_event_status_invalid: ${eventType}/${status}`);
	}
	return status;
}

const EVENT_STATUSES: Readonly<Record<string, ReadonlySet<string>>> = {
	"flow_run.continued": new Set([
		"queued",
		"running",
		"waiting_input",
		"waiting_agent",
		"waiting_tool",
	]),
	"flow_run.terminal": new Set([
		"succeeded",
		"failed",
		"cancelled",
		"interrupted",
	]),
	"node_run.waiting": new Set([
		"waiting_input",
		"waiting_agent",
		"waiting_tool",
	]),
	"node_run.terminal": new Set([
		"succeeded",
		"failed",
		"cancelled",
		"interrupted",
	]),
	"turn.waiting": new Set([
		"waiting_input",
		"waiting_agent",
		"waiting_tool",
	]),
	"turn.continued": new Set([
		"queued",
		"waiting_input",
		"waiting_agent",
		"waiting_tool",
	]),
	"turn.terminal": new Set([
		"completed",
		"failed",
		"cancelled",
		"interrupted",
	]),
};

export function listIntrospectionFlowRunVariablesSync(
	tx: StorageReader,
	input: IntrospectionFlowListReadInput,
): FlowVariableRow[] {
	const clauses = [
		"variable.flow_run_id=@flow_run_id",
		"@snapshot_event_seq>=0",
	];
	const params = baseParameters(input);
	if (input.filter.variable_names) {
    const parameters = input.filter.variable_names.map((name, index) => { params[`name_${index}`] = name; return `@name_${index}`; });
    clauses.push(`variable.variable_name IN (${parameters.join(",")})`);
  }
	if (input.filter.graph_version_id) {
		clauses.push("flow.graph_snapshot_id=@graph_version_id");
		params.graph_version_id = input.filter.graph_version_id;
	}
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT variable.flow_run_id, flow.graph_snapshot_id,
			         variable.variable_name, variable.is_set, variable.value_json
			  FROM flow_variables variable
			  JOIN flow_runs flow ON flow.flow_run_id=variable.flow_run_id
			  WHERE ${clauses.join(" AND ")}
			  ORDER BY variable.variable_name
			  LIMIT @query_limit
			)
			SELECT * FROM page ORDER BY variable_name
		`)
		.all(params) as FlowVariableSqlRow[];
	return rows.map((row) => ({
		flow_run_id: row.flow_run_id,
		graph_version_id: row.graph_snapshot_id,
		variable_name: row.variable_name,
		is_set: row.is_set === 1,
		value_json: parseJsonValue(row.value_json),
	}));
}

export function listIntrospectionNodeRunsSync(
	tx: StorageReader,
	input: IntrospectionFlowListReadInput,
): NodeRunRow[] {
	const statusSql = `CASE state.event_type
		WHEN 'node_run.ready' THEN 'ready'
		WHEN 'node_run.running' THEN 'running'
		WHEN 'node_run.waiting' THEN json_extract(state.payload_json, '$.status')
		WHEN 'node_run.terminal' THEN json_extract(state.payload_json, '$.status')
	END`;
	const clauses = [
		"node.flow_run_id=@flow_run_id",
		"ready.event_seq<=@snapshot_event_seq",
		`NOT EXISTS (
		  SELECT 1 FROM events later_ready
		  WHERE later_ready.subject_kind='node_run'
		    AND later_ready.subject_id=node.node_run_id
		    AND later_ready.event_type='node_run.ready'
		    AND later_ready.event_seq>ready.event_seq
		    AND later_ready.event_seq<=@snapshot_event_seq
		)`,
	];
	const params = baseParameters(input);
	addStringClause(clauses, params, input.filter.node_run_id, "node.node_run_id", "node_run_id");
	addStringClause(clauses, params, input.filter.graph_node_id, "node.graph_node_id", "graph_node_id");
	addStringClause(clauses, params, input.filter.status, statusSql, "status");
	addRangeClauses(clauses, params, "ready.event_seq", input.filter);
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT node.node_run_id, node.flow_run_id, node.graph_node_id,
				         node.attempt, ${statusSql} AS status,
				         state.event_type AS state_event_type,
				         state.payload_json AS state_payload_json,
				         state.occurred_at AS updated_at,
			         CASE WHEN state.event_type='node_run.terminal'
			                   AND json_extract(state.payload_json, '$.status')='failed'
			              THEN node.error_json END AS error_json,
			         ready.event_seq AS ready_event_seq, node.created_at,
			         (SELECT MIN(running.occurred_at) FROM events running
			          WHERE running.subject_kind='node_run'
			            AND running.subject_id=node.node_run_id
			            AND running.event_type='node_run.running'
			            AND running.event_seq<=@snapshot_event_seq) AS started_at,
			         CASE WHEN state.event_type='node_run.terminal'
			              THEN state.occurred_at END AS terminal_at
			  FROM events ready
			  JOIN node_runs node
			    ON node.node_run_id=ready.subject_id
			  JOIN events state ON state.event_seq=(
			    SELECT MAX(candidate.event_seq) FROM events candidate
			    WHERE candidate.subject_kind='node_run'
			      AND candidate.subject_id=node.node_run_id
			      AND candidate.event_type IN (
			        'node_run.ready','node_run.running','node_run.waiting',
			        'node_run.terminal'
			      )
			      AND candidate.event_seq<=@snapshot_event_seq
			  )
			  WHERE ready.subject_kind='node_run'
			    AND ready.event_type='node_run.ready'
			    AND ${clauses.join(" AND ")}
			  ORDER BY ready.event_seq, node.attempt, node.node_run_id
			  LIMIT @query_limit
			)
			SELECT page.*,
			       result.node_result_id, result.value_kind,
			       turn_row.turn_id, turn_row.conversation_id
			FROM page
			LEFT JOIN node_results result
			  ON result.node_run_id=page.node_run_id
			 AND EXISTS (
			   SELECT 1 FROM events published
			   WHERE published.subject_kind='node_result'
			     AND published.subject_id=result.node_result_id
			     AND published.event_type='node_result.published'
			     AND published.event_seq<=@snapshot_event_seq
			 )
			LEFT JOIN turns turn_row ON turn_row.turn_id=(
			  SELECT candidate.turn_id FROM turns candidate
			  WHERE candidate.node_run_id=page.node_run_id
			    AND EXISTS (
			      SELECT 1 FROM events turn_ready
			      WHERE turn_ready.subject_kind='turn'
			        AND turn_ready.subject_id=candidate.turn_id
			        AND turn_ready.event_type='turn.ready'
			        AND turn_ready.event_seq<=@snapshot_event_seq
			    )
			  ORDER BY candidate.turn_ordinal DESC, candidate.turn_id DESC LIMIT 1
			)
			ORDER BY page.ready_event_seq, page.attempt, page.node_run_id
		`)
		.all(params) as NodeRunSqlRow[];
	return rows.map((row) => {
		const eventStatus = historicalNodeStateEventStatus(
			row.state_event_type,
			row.state_payload_json,
		);
		if (row.status !== eventStatus || !NODE_RUN_STATUSES.has(eventStatus)) {
			throw new Error(`historical_node_status_invalid: ${row.node_run_id}`);
		}
		return {
			node_run_id: row.node_run_id,
			flow_run_id: row.flow_run_id,
			graph_node_id: row.graph_node_id,
			attempt: row.attempt,
			status: row.status,
			result_node_result_id: row.node_result_id ?? undefined,
			result_value_kind: row.value_kind ?? undefined,
			error_json: parseJsonValue(row.error_json),
			ready_event_seq: row.ready_event_seq ?? undefined,
			conversation_id: row.conversation_id ?? undefined,
			turn_id: row.turn_id ?? undefined,
			created_at: row.created_at,
			started_at: row.started_at ?? undefined,
				updated_at: row.updated_at,
			terminal_at: row.terminal_at ?? undefined,
		};
	});
}

function historicalNodeStateEventStatus(
	eventType: string,
	payloadJson: string,
): string {
	if (eventType === "node_run.ready") return "ready";
	if (eventType === "node_run.running") return "running";
	if (eventType === "node_run.waiting" || eventType === "node_run.terminal") {
		return requiredEventStatus(payloadJson, eventType);
	}
	throw new Error(`historical_node_event_invalid: ${eventType}`);
}

const NODE_RUN_STATUSES = new Set([
	"ready",
	"running",
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);
const NODE_TERMINAL_STATUSES = new Set([
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);
const FLOW_TERMINAL_STATUSES = NODE_TERMINAL_STATUSES;

export function listIntrospectionNodeResultsSync(
	tx: StorageReader,
	input: IntrospectionFlowListReadInput,
): NodeResultRow[] {
	const clauses = ["node.flow_run_id=@flow_run_id"];
	const params = baseParameters(input);
	addStringClause(clauses, params, input.filter.node_run_id, "result.node_run_id", "node_run_id");
	addStringClause(clauses, params, input.filter.node_result_id, "result.node_result_id", "node_result_id");
	addStringClause(clauses, params, input.filter.graph_node_id, "node.graph_node_id", "graph_node_id");
	addRangeClauses(clauses, params, "published.event_seq", input.filter);
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT result.node_result_id, result.node_run_id,
			         node.flow_run_id, node.graph_node_id, node.attempt,
			         result.value_kind, published.event_seq, published.occurred_at
			  FROM node_results result
			  JOIN node_runs node ON node.node_run_id=result.node_run_id
			  JOIN events published
			    ON published.subject_kind='node_result'
			   AND published.subject_id=result.node_result_id
			   AND published.event_type='node_result.published'
			   AND published.event_seq<=@snapshot_event_seq
			  WHERE ${clauses.join(" AND ")}
			  ORDER BY published.event_seq, result.node_result_id
			  LIMIT @query_limit
			)
			SELECT page.*, result.text_body, result.json_body
			FROM page
			JOIN node_results result ON result.node_result_id=page.node_result_id
			ORDER BY page.event_seq, page.node_result_id
		`)
		.all(params) as NodeResultSqlRow[];
	return hydrateNodeResults(tx, rows, input.include_content, input.limit);
}

export function listIntrospectionInputRequestsSync(
	tx: StorageReader,
	input: IntrospectionFlowListReadInput,
): InputRequestRow[] {
	const statusSql = `CASE latest.event_type
		WHEN 'input_request.answered' THEN 'answered'
		WHEN 'input_request.cancelled' THEN 'cancelled'
		ELSE 'pending' END`;
	const clauses = [
		"COALESCE(direct_node.flow_run_id, direct_turn_node.flow_run_id, source_node.flow_run_id)=@flow_run_id",
	];
	const params = baseParameters(input);
	addStringClause(clauses, params, input.filter.node_run_id, "COALESCE(direct_node.node_run_id, direct_turn_node.node_run_id, source_node.node_run_id)", "node_run_id");
	addStringClause(clauses, params, input.filter.graph_node_id, "COALESCE(direct_node.graph_node_id, direct_turn_node.graph_node_id, source_node.graph_node_id)", "graph_node_id");
	addStringClause(clauses, params, input.filter.input_request_id, "request.input_request_id", "input_request_id");
	addStringClause(clauses, params, input.filter.status, statusSql, "status");
	addRangeClauses(clauses, params, "created.event_seq", input.filter);
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT request.input_request_id,
			         ${statusSql} AS status,
			         created.event_seq, created.occurred_at AS created_at,
			         CASE WHEN latest.event_type IN (
			           'input_request.answered','input_request.cancelled'
			         ) THEN latest.occurred_at END AS answered_at,
			         COALESCE(direct_node.flow_run_id, direct_turn_node.flow_run_id,
			                  source_node.flow_run_id) AS flow_run_id,
			         COALESCE(direct_node.node_run_id, direct_turn_node.node_run_id,
			                  source_node.node_run_id) AS node_run_id,
			         COALESCE(direct_node.graph_node_id, direct_turn_node.graph_node_id,
			                  source_node.graph_node_id) AS graph_node_id
			  FROM input_requests request
			  JOIN tool_invocations tool
			    ON tool.tool_invocation_id=request.input_request_id
			  JOIN events created
			    ON created.subject_kind='input_request'
			   AND created.subject_id=request.input_request_id
			   AND created.event_type='input_request.created'
			   AND created.event_seq<=@snapshot_event_seq
			  LEFT JOIN events latest ON latest.event_seq=(
			    SELECT MAX(state.event_seq) FROM events state
			    WHERE state.subject_kind='input_request'
			      AND state.subject_id=request.input_request_id
			      AND state.event_type IN (
			        'input_request.created','input_request.answered',
			        'input_request.cancelled'
			      )
			      AND state.event_seq<=@snapshot_event_seq
			  )
			  LEFT JOIN node_runs direct_node
			    ON direct_node.node_run_id=tool.direct_node_run_id
			  LEFT JOIN turns direct_turn ON direct_turn.turn_id=tool.direct_turn_id
			  LEFT JOIN node_runs direct_turn_node
			    ON direct_turn_node.node_run_id=direct_turn.node_run_id
			  LEFT JOIN model_calls source_call
			    ON source_call.model_call_id=tool.source_model_call_id
			  LEFT JOIN turns source_turn ON source_turn.turn_id=source_call.turn_id
			  LEFT JOIN node_runs source_node
			    ON source_node.node_run_id=source_turn.node_run_id
			  WHERE ${clauses.join(" AND ")}
			  ORDER BY created.event_seq, request.input_request_id
			  LIMIT @query_limit
			)
			SELECT * FROM page ORDER BY event_seq, input_request_id
		`)
		.all(params) as InputRequestSqlRow[];
	return rows.map((row) => ({
		input_request_id: row.input_request_id,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		status: row.status,
		created_at: row.created_at,
		answered_at: row.answered_at ?? undefined,
	}));
}

export function listIntrospectionOutputNodeEmissionsSync(
	tx: StorageReader,
	input: IntrospectionFlowListReadInput,
): OutputNodeEmissionRow[] {
	const clauses = ["output_node.flow_run_id=@flow_run_id"];
	const params = baseParameters(input);
	addStringClause(clauses, params, input.filter.node_run_id, "emission.output_node_run_id", "node_run_id");
	addStringClause(clauses, params, input.filter.graph_node_id, "output_node.graph_node_id", "graph_node_id");
	addStringClause(clauses, params, input.filter.output_emission_id, "emission.output_node_run_id", "output_emission_id");
	addRangeClauses(clauses, params, "published.event_seq", input.filter);
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT emission.output_node_run_id, emission.source_node_result_id,
			         output_node.flow_run_id, output_node.graph_node_id,
			         published.event_seq, published.occurred_at AS created_at
			  FROM output_node_emissions emission
			  JOIN node_runs output_node
			    ON output_node.node_run_id=emission.output_node_run_id
			  JOIN events published
			    ON published.subject_kind='output_node_emission'
			   AND published.subject_id=emission.output_node_run_id
			   AND published.event_type='output_node_emission.published'
			   AND published.event_seq<=@snapshot_event_seq
			  WHERE ${clauses.join(" AND ")}
			  ORDER BY published.event_seq, emission.output_node_run_id
			  LIMIT @query_limit
			)
			SELECT page.*, source.node_run_id AS source_node_run_id,
			       source_node.flow_run_id AS source_flow_run_id,
			       source_node.graph_node_id AS source_graph_node_id,
			       source_node.attempt AS source_attempt,
			       source.value_kind, source.text_body, source.json_body
			FROM page
			JOIN node_results source
			  ON source.node_result_id=page.source_node_result_id
			JOIN node_runs source_node ON source_node.node_run_id=source.node_run_id
			ORDER BY page.event_seq, page.output_node_run_id
		`)
		.all(params) as OutputEmissionSqlRow[];
	const sourceRows: NodeResultSqlRow[] = rows.map((row) => ({
		node_result_id: row.source_node_result_id,
		node_run_id: row.source_node_run_id,
		flow_run_id: row.source_flow_run_id,
		graph_node_id: row.source_graph_node_id,
		attempt: row.source_attempt,
		value_kind: row.value_kind,
		text_body: row.text_body,
		json_body: row.json_body,
		event_seq: row.event_seq,
		occurred_at: row.created_at,
	}));
	const sources = new Map(
		hydrateNodeResults(tx, sourceRows, input.include_content, input.limit).map((row) => [
			row.node_result_id,
			row,
		]),
	);
	return rows.map((row) => {
		const source = sources.get(row.source_node_result_id);
		if (!source || row.flow_run_id !== source.flow_run_id) {
			throw new Error(`output_emission_source_fenced: ${row.output_node_run_id}`);
		}
		return {
			output_emission_id: row.output_node_run_id,
			flow_run_id: row.flow_run_id,
			node_run_id: row.output_node_run_id,
			graph_node_id: row.graph_node_id,
			source_node_result_id: row.source_node_result_id,
			output_text: source.result_text,
			artifact_ids: source.artifact_ids,
			created_at: row.created_at,
		};
	});
}

export function listIntrospectionGuardChecksSync(
	tx: StorageReader,
	input: IntrospectionFlowListReadInput,
): GuardCheckRow[] {
	const clauses = ["node.flow_run_id=@flow_run_id"];
	const params = baseParameters(input);
	addStringClause(clauses, params, input.filter.node_run_id, "guard.node_run_id", "node_run_id");
	addStringClause(clauses, params, input.filter.graph_version_id, "flow.graph_snapshot_id", "graph_version_id");
	addStringClause(clauses, params, input.filter.graph_node_id, "node.graph_node_id", "graph_node_id");
	addStringClause(clauses, params, input.filter.guard_check_id, "guard.guard_check_id", "guard_check_id");
	addStringClause(clauses, params, input.filter.guard_id, "guard.guard_id", "guard_id");
	addStringClause(clauses, params, input.filter.outcome, "guard.outcome", "outcome");
	addRangeClauses(clauses, params, "recorded.event_seq", input.filter);
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT guard.guard_check_id, guard.node_run_id,
			         node.flow_run_id, flow.graph_snapshot_id,
			         node.graph_node_id, node.attempt, guard.guard_id,
			         guard.outcome, recorded.event_seq,
			         recorded.occurred_at AS created_at
			  FROM guard_checks guard
			  JOIN node_runs node ON node.node_run_id=guard.node_run_id
			  JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			  JOIN events recorded
			    ON recorded.subject_kind='guard_check'
			   AND recorded.subject_id=guard.guard_check_id
			   AND recorded.event_type='guard_check.recorded'
			   AND recorded.event_seq<=@snapshot_event_seq
			  WHERE ${clauses.join(" AND ")}
			  ORDER BY recorded.event_seq, guard.guard_check_id
			  LIMIT @query_limit
			)
			SELECT page.*, guard.result_json
			FROM page JOIN guard_checks guard
			  ON guard.guard_check_id=page.guard_check_id
			ORDER BY page.event_seq, page.guard_check_id
		`)
		.all(params) as GuardCheckSqlRow[];
	return rows.map((row) => ({
		guard_check_id: row.guard_check_id,
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		graph_version_id: row.graph_snapshot_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		guard_id: row.guard_id,
		outcome: row.outcome,
		result_json: parseJsonValue(row.result_json),
		created_at: row.created_at,
	}));
}

export function listIntrospectionGuardPolicyDecisionsSync(
	tx: StorageReader,
	input: IntrospectionFlowListReadInput,
): GuardPolicyDecisionRow[] {
	const clauses = ["node.flow_run_id=@flow_run_id"];
	const params = baseParameters(input);
	addStringClause(clauses, params, input.filter.node_run_id, "decision.node_run_id", "node_run_id");
	addStringClause(clauses, params, input.filter.graph_version_id, "flow.graph_snapshot_id", "graph_version_id");
	addStringClause(clauses, params, input.filter.graph_node_id, "node.graph_node_id", "graph_node_id");
	addStringClause(clauses, params, input.filter.policy_decision_id, "decision.policy_decision_id", "policy_decision_id");
	addStringClause(clauses, params, input.filter.outcome, "decision.outcome", "outcome");
	addRangeClauses(clauses, params, "recorded.event_seq", input.filter);
	const rows = tx.sqlite
		.prepare(`
			WITH page AS MATERIALIZED (
			  SELECT decision.policy_decision_id, decision.node_run_id,
			         node.flow_run_id, flow.graph_snapshot_id,
			         node.graph_node_id, node.attempt, decision.policy_id,
			         decision.outcome, decision.reason_code,
			         recorded.event_seq, recorded.occurred_at AS created_at
			  FROM guard_policy_decisions decision
			  JOIN node_runs node ON node.node_run_id=decision.node_run_id
			  JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			  JOIN events recorded
			    ON recorded.subject_kind='guard_policy_decision'
			   AND recorded.subject_id=decision.policy_decision_id
			   AND recorded.event_type='guard_policy_decision.recorded'
			   AND recorded.event_seq<=@snapshot_event_seq
			  WHERE ${clauses.join(" AND ")}
			  ORDER BY recorded.event_seq, decision.policy_decision_id
			  LIMIT @query_limit
			)
			SELECT page.*, decision.detail_json
			FROM page JOIN guard_policy_decisions decision
			  ON decision.policy_decision_id=page.policy_decision_id
			ORDER BY page.event_seq, page.policy_decision_id
		`)
		.all(params) as GuardPolicyDecisionSqlRow[];
	return rows.map((row) => ({
		policy_decision_id: row.policy_decision_id,
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		graph_version_id: row.graph_snapshot_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		policy_id: row.policy_id,
		outcome: row.outcome,
		reason_code: row.reason_code,
		detail_json: parseJsonValue(row.detail_json),
		created_at: row.created_at,
	}));
}

function hydrateNodeResults(
	tx: StorageReader,
	rows: readonly NodeResultSqlRow[],
	includeContent: IntrospectionFlowListReadInput["include_content"],
	publicLimit: number,
): NodeResultRow[] {
	const visibleCount = Math.max(1, publicLimit);
	const ids = rows.slice(0, visibleCount).map((row) => row.node_result_id);
	const linksByResult = readNodeResultArtifactLinks(tx, ids);
	const previewArtifactIds =
		includeContent === "preview"
			? rows.flatMap((row) => linksByResult.get(row.node_result_id) ?? []).slice(0)
			: [];
	const artifactTexts = getArtifactTextsByIdsSync(tx, previewArtifactIds);
	return rows.map((row, index) => {
		const visible = index < visibleCount;
		const artifactIds = linksByResult.get(row.node_result_id) ?? [];
		const jsonBody = parseJsonValue(row.json_body);
		const resultText =
			row.text_body ??
			(jsonBody !== undefined ? (resultObjectReadableText(jsonBody) ?? stableJson(jsonBody)) : undefined) ??
			(visible && includeContent === "preview" && artifactIds[0]
				? artifactTexts.get(artifactIds[0])
				: undefined) ??
			"";
		if (
			visible &&
			includeContent === "preview" &&
			row.value_kind === "artifact" &&
			(!artifactIds[0] || !artifactTexts.has(artifactIds[0]))
		) {
			throw new Error(`node_result_body_unavailable: ${row.node_result_id}`);
		}
		return {
			node_result_id: row.node_result_id,
			node_run_id: row.node_run_id,
			flow_run_id: row.flow_run_id,
			graph_node_id: row.graph_node_id,
			attempt: row.attempt,
			value_kind: row.value_kind,
			text_body: row.text_body ?? undefined,
			json_body: jsonBody,
			result_text: resultText,
			artifact_id: artifactIds[0],
			artifact_ids: artifactIds.length > 0 ? artifactIds : undefined,
			created_at: row.occurred_at,
		};
	});
}

function readNodeResultArtifactLinks(
	tx: StorageReader,
	nodeResultIds: readonly string[],
): Map<string, string[]> {
	const byResult = new Map<string, string[]>();
	if (nodeResultIds.length === 0) return byResult;
	const placeholders = nodeResultIds.map(() => "?").join(",");
	const rows = tx.sqlite
		.prepare(`
			SELECT node_result_id, artifact_id
			FROM artifact_links
			WHERE node_result_id IN (${placeholders})
			ORDER BY node_result_id, role, ordinal, artifact_link_id
		`)
		.all(...nodeResultIds) as Array<{
		node_result_id: string;
		artifact_id: string;
	}>;
	for (const row of rows) {
		const ids = byResult.get(row.node_result_id) ?? [];
		ids.push(row.artifact_id);
		byResult.set(row.node_result_id, ids);
	}
	return byResult;
}

function baseParameters(input: IntrospectionFlowListReadInput): SqlParameters {
	return {
		flow_run_id: input.filter.flow_run_id ?? null,
		snapshot_event_seq: input.through_event_seq,
		query_limit: Math.max(1, input.limit) + 1,
	};
}

function addRangeClauses(
	clauses: string[],
	params: SqlParameters,
	eventSeqSql: string,
	filter: IntrospectionFlowListFilter,
): void {
	if (filter.after_event_seq !== undefined) {
		clauses.push(`${eventSeqSql}>@after_event_seq`);
		params.after_event_seq = filter.after_event_seq;
	}
	if (filter.before_event_seq !== undefined) {
		clauses.push(`${eventSeqSql}<@before_event_seq`);
		params.before_event_seq = filter.before_event_seq;
	}
}

type FlowVariableSqlRow = {
	flow_run_id: string;
	graph_snapshot_id: string;
	variable_name: string;
	is_set: 0 | 1;
	value_json: string | null;
};

type HistoricalFlowRunSqlRow = {
	flow_run_id: string;
	graph_snapshot_id: string;
	graph_id: string;
	created_at: string;
	started_at: string | null;
	terminal_at: string | null;
};

type HistoricalFlowRunState = {
	status: string;
	updated_at: string;
};

type HistoricalFlowRunStateEventSqlRow = {
	event_seq: number;
	occurred_at: string;
	subject_kind: "flow_run" | "node_run" | "turn" | "command";
	subject_id: string;
	event_type: string;
	payload_json: string;
	caused_by_event_seq: number | null;
	owner_node_run_id: string | null;
};

type HistoricalDependencySubjectState = {
	status: string;
	owner_node_run_id?: string;
};





type NodeRunSqlRow = {
	node_run_id: string;
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
	status: string;
	state_event_type: string;
	state_payload_json: string;
	error_json: string | null;
	ready_event_seq: number | null;
	created_at: string;
	started_at: string | null;
	updated_at: string;
	terminal_at: string | null;
	node_result_id: string | null;
	value_kind: "text" | "json" | "artifact" | null;
	turn_id: string | null;
	conversation_id: string | null;
};

type NodeResultSqlRow = {
	node_result_id: string;
	node_run_id: string;
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
	value_kind: "text" | "json" | "artifact";
	text_body: string | null;
	json_body: string | null;
	event_seq: number;
	occurred_at: string;
};

type InputRequestSqlRow = {
	input_request_id: string;
	status: string;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_node_id: string | null;
	event_seq: number;
	created_at: string;
	answered_at: string | null;
};

type OutputEmissionSqlRow = {
	output_node_run_id: string;
	source_node_result_id: string;
	flow_run_id: string;
	graph_node_id: string;
	event_seq: number;
	created_at: string;
	source_node_run_id: string;
	source_flow_run_id: string;
	source_graph_node_id: string;
	source_attempt: number;
	value_kind: "text" | "json" | "artifact";
	text_body: string | null;
	json_body: string | null;
};

type GuardCheckSqlRow = {
	guard_check_id: string;
	node_run_id: string;
	flow_run_id: string;
	graph_snapshot_id: string;
	graph_node_id: string;
	attempt: number;
	guard_id: string;
	outcome: "passed" | "failed";
	result_json: string | null;
	event_seq: number;
	created_at: string;
};

type GuardPolicyDecisionSqlRow = {
	policy_decision_id: string;
	node_run_id: string;
	flow_run_id: string;
	graph_snapshot_id: string;
	graph_node_id: string;
	attempt: number;
	policy_id: string;
	outcome: "allowed" | "denied";
	reason_code: string;
	detail_json: string | null;
	event_seq: number;
	created_at: string;
};
