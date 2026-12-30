import { resultObjectReadableText, type JsonValue } from "../../core";
import { getArtifactSync, getArtifactTextSync } from "../operations/artifactStore";
import type {
	FlowRunRow,
	FlowVariableRow,
	GuardCheckRow,
	GuardPolicyDecisionRow,
	InputRequestRow,
	NodeResultRow,
	NodeRunRow,
	OutputNodeEmissionRow,
	SessionDbHandle,
	StorageTransaction,
	TypeScriptExecutionRow,
	StorageReader,
} from "../types";
import { parseJsonValue, stableJson } from "../utils";

const TERMINAL_FLOW_STATUSES = new Set([
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);

export async function readFlowRun(
	db: { sqlite: SessionDbHandle["sqlite"] },
	flowRunId: string,
): Promise<FlowRunRow | null> {
	return readFlowRunSync(db, flowRunId);
}

export function readFlowRunSync(
	tx: { sqlite: SessionDbHandle["sqlite"] },
	flowRunId: string,
): FlowRunRow | null {
	const row = tx.sqlite
		.prepare(`${FLOW_SELECT} WHERE flow.flow_run_id = ?`)
		.get(flowRunId) as FlowRunSqlRow | undefined;
	return row ? flowRunFromRow(row) : null;
}

export async function listFlowRuns(db: StorageReader): Promise<FlowRunRow[]> {
	return listFlowRunsSync(db);
}

export function listFlowRunsSync(tx: StorageReader): FlowRunRow[] {
	return (
		tx.sqlite
			.prepare(`${FLOW_SELECT} ORDER BY flow.created_at, flow.flow_run_id`)
			.all() as FlowRunSqlRow[]
	).map(flowRunFromRow);
}

export function listActiveFlowRunsSync(tx: StorageReader): FlowRunRow[] {
	return (
		tx.sqlite
			.prepare(`${FLOW_SELECT}
				WHERE flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
				ORDER BY flow.created_at, flow.flow_run_id`)
			.all() as FlowRunSqlRow[]
	).map(flowRunFromRow);
}

export async function listFlowRunVariables(
	db: StorageReader,
	flowRunId: string,
): Promise<FlowVariableRow[]> {
	return listFlowRunVariablesSync(db, flowRunId);
}

export function listFlowRunVariablesSync(
	tx: StorageReader,
	flowRunId: string,
): FlowVariableRow[] {
	return (
		tx.sqlite
			.prepare(`
				SELECT variable.flow_run_id, flow.graph_snapshot_id,
				       variable.variable_name, variable.is_set, variable.value_json
				FROM flow_variables variable
				JOIN flow_runs flow ON flow.flow_run_id=variable.flow_run_id
				WHERE variable.flow_run_id=?
				ORDER BY variable.variable_name
			`)
			.all(flowRunId) as FlowVariableSqlRow[]
	).map(flowVariableFromRow);
}

export type GraphVariableCurrentValueRow = FlowVariableRow & {
	flow_status: string;
	flow_active: boolean;
	flow_created_at: string;
};

export async function listGraphVariableCurrentValues(
	db: StorageReader,
	input: { graph_id: string; variable_name: string; limit?: number },
): Promise<GraphVariableCurrentValueRow[]> {
	return listGraphVariableCurrentValuesSync(db, input);
}

export function listGraphVariableCurrentValuesSync(
	tx: StorageReader,
	input: { graph_id: string; variable_name: string; limit?: number },
): GraphVariableCurrentValueRow[] {
	const limit = normalizeLimit(input.limit, 100);
	return (
		tx.sqlite
			.prepare(`
				SELECT variable.flow_run_id, flow.graph_snapshot_id,
				       variable.variable_name, variable.is_set, variable.value_json,
				       flow.status AS flow_status, flow.created_at AS flow_created_at
				FROM flow_variables variable
				JOIN flow_runs flow ON flow.flow_run_id=variable.flow_run_id
				JOIN graph_snapshots snapshot
				  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
				WHERE snapshot.graph_id=? AND variable.variable_name=?
				ORDER BY flow.created_at DESC, flow.flow_run_id DESC
				LIMIT ?
			`)
			.all(input.graph_id, input.variable_name, limit) as Array<
			FlowVariableSqlRow & {
				flow_status: string;
				flow_created_at: string;
			}
		>
	).map((row) => ({
		...flowVariableFromRow(row),
		flow_status: row.flow_status,
		flow_active: !TERMINAL_FLOW_STATUSES.has(row.flow_status),
		flow_created_at: row.flow_created_at,
	}));
}

export function listNodeRunsSync(
	tx: StorageReader,
	flowRunId: string,
): NodeRunRow[] {
	return (
		tx.sqlite
			.prepare(`${NODE_RUN_SELECT}
				WHERE node.flow_run_id=?
				ORDER BY node.ready_event_seq IS NULL, node.ready_event_seq,
				         node.attempt, node.node_run_id`)
			.all(flowRunId) as NodeRunSqlRow[]
	).map(nodeRunFromRow);
}

/** Visit selection needs identities and status, never every attempt's result body. */
export function listFlowRunNodeMetadataSync(
	tx: StorageReader,
	flowRunId: string,
): NodeRunRow[] {
	return (tx.sqlite.prepare(`
		SELECT node.node_run_id, node.flow_run_id, node.graph_node_id, node.attempt,
		       node.status, node.error_json, node.ready_event_seq, node.created_at,
		       node.started_at, node.terminal_at, result.node_result_id, result.value_kind,
		       NULL AS text_body, NULL AS json_body, NULL AS turn_id, NULL AS conversation_id
		FROM node_runs node
		LEFT JOIN node_results result ON result.node_run_id=node.node_run_id
		WHERE node.flow_run_id=?
		ORDER BY node.ready_event_seq IS NULL, node.ready_event_seq, node.attempt, node.node_run_id
	`).all(flowRunId) as NodeRunSqlRow[]).map(nodeRunFromRow);
}

/** Same normalized body/artifact hydration as the full reader, only for selected results. */
export function readFlowRunNodeResultsByIdsSync(
	tx: StorageReader,
	flowRunId: string,
	resultIds: readonly string[],
): NodeResultRow[] {
	const ids = [...new Set(resultIds)];
	const result: NodeResultRow[] = [];
	for (let offset = 0; offset < ids.length; offset += 500) {
		const chunk = ids.slice(offset, offset + 500);
		const rows = tx.sqlite.prepare(`${NODE_RESULT_SELECT}
			WHERE node.flow_run_id=? AND result.node_result_id IN (${chunk.map(() => "?").join(",")})
			ORDER BY result.created_at, result.node_result_id
		`).all(flowRunId, ...chunk) as NodeResultSqlRow[];
		result.push(...rows.map((row) => nodeResultFromRow(tx, row)));
	}
	return result;
}

export type FlowRunNodeExecutionTargetRow = {
	node_run_id: string;
	operation_id: string;
	operation_kind: "typescript" | "tool";
};

/** Identity-only drilldown, independent of the bounded Operation history window. */
export async function listFlowRunNodeExecutionTargets(
	db: StorageReader,
	flowRunId: string,
): Promise<FlowRunNodeExecutionTargetRow[]> {
	return db.sqlite
		.prepare(`
			WITH direct_executions AS (
				SELECT node.node_run_id, execution.typescript_execution_id AS operation_id
				FROM node_runs node
				JOIN typescript_executions execution ON execution.node_run_id=node.node_run_id
				WHERE node.flow_run_id=?
				UNION ALL
				SELECT node.node_run_id, invocation.tool_invocation_id AS operation_id
				FROM node_runs node
				JOIN tool_invocations invocation ON invocation.direct_node_run_id=node.node_run_id
				WHERE node.flow_run_id=?
			), admitted_executions AS (
				SELECT execution.node_run_id, operation.operation_id, operation.operation_kind,
				       ROW_NUMBER() OVER (
				         PARTITION BY execution.node_run_id ORDER BY admission.event_seq DESC
				       ) AS execution_rank
				FROM direct_executions execution
				JOIN operations operation ON operation.operation_id=execution.operation_id
				JOIN events admission ON admission.operation_id=operation.operation_id
				  AND admission.event_type='operation.starting'
			)
			SELECT node_run_id, operation_id, operation_kind
			FROM admitted_executions WHERE execution_rank=1
			ORDER BY node_run_id
		`)
		.all(flowRunId, flowRunId) as FlowRunNodeExecutionTargetRow[];
}

export function listNodeResultsSync(
	tx: StorageReader,
	flowRunId: string,
): NodeResultRow[] {
	return (
		tx.sqlite
			.prepare(`${NODE_RESULT_SELECT}
				WHERE node.flow_run_id=?
				ORDER BY result.created_at, result.node_result_id`)
			.all(flowRunId) as NodeResultSqlRow[]
	).map((row) => nodeResultFromRow(tx, row));
}

export function listGuardChecksSync(
	tx: StorageReader,
	flowRunId: string,
): GuardCheckRow[] {
	return (
		tx.sqlite
			.prepare(`${GUARD_CHECK_SELECT}
				WHERE node.flow_run_id=?
				ORDER BY guard.created_at, guard.guard_check_id`)
			.all(flowRunId) as GuardCheckSqlRow[]
	).map(guardCheckFromRow);
}

export function readGuardCheckSync(
	tx: StorageReader,
	guardCheckId: string,
): GuardCheckRow | null {
	const row = tx.sqlite
		.prepare(`${GUARD_CHECK_SELECT} WHERE guard.guard_check_id=?`)
		.get(guardCheckId) as GuardCheckSqlRow | undefined;
	return row ? guardCheckFromRow(row) : null;
}

export function listGuardPolicyDecisionsSync(
	tx: StorageReader,
	flowRunId: string,
): GuardPolicyDecisionRow[] {
	return (
		tx.sqlite
			.prepare(`${GUARD_POLICY_SELECT}
				WHERE node.flow_run_id=?
				ORDER BY decision.created_at, decision.policy_decision_id`)
			.all(flowRunId) as GuardPolicyDecisionSqlRow[]
	).map(guardPolicyDecisionFromRow);
}

export function listInputRequestsSync(
	tx: StorageReader,
	flowRunId: string,
): InputRequestRow[] {
	return (
		tx.sqlite
			.prepare(`${INPUT_REQUEST_SELECT}
				WHERE COALESCE(direct_node.flow_run_id, direct_turn_node.flow_run_id,
				               source_node.flow_run_id)=?
				ORDER BY operation.created_at, request.input_request_id`)
			.all(flowRunId) as InputRequestSqlRow[]
	).map(inputRequestFromRow);
}

export function listOutputNodeEmissionsSync(
	tx: StorageReader,
	flowRunId: string,
): OutputNodeEmissionRow[] {
	return (
		tx.sqlite
			.prepare(`${OUTPUT_EMISSION_SELECT}
				WHERE output_node.flow_run_id=?
				ORDER BY emission.created_at, emission.output_node_run_id`)
			.all(flowRunId) as OutputEmissionSqlRow[]
	).map((row) => outputEmissionFromRow(tx, row));
}

export async function listAllOutputNodeEmissions(
	db: StorageReader,
): Promise<OutputNodeEmissionRow[]> {
	return (
		db.sqlite
			.prepare(`${OUTPUT_EMISSION_SELECT}
				ORDER BY emission.created_at, emission.output_node_run_id`)
			.all() as OutputEmissionSqlRow[]
	).map((row) => outputEmissionFromRow(db, row));
}

export function readOutputNodeEmissionSync(
	tx: StorageReader,
	outputEmissionId: string,
): OutputNodeEmissionRow | null {
	const row = tx.sqlite
		.prepare(`${OUTPUT_EMISSION_SELECT} WHERE emission.output_node_run_id=?`)
		.get(outputEmissionId) as OutputEmissionSqlRow | undefined;
	return row ? outputEmissionFromRow(tx, row) : null;
}

export function listTypeScriptExecutionsSync(
	tx: StorageReader,
	flowRunId: string,
): TypeScriptExecutionRow[] {
	return (
		tx.sqlite
			.prepare(`${TYPESCRIPT_SELECT}
				WHERE node.flow_run_id=?
				ORDER BY operation.created_at, execution.typescript_execution_id`)
			.all(flowRunId) as TypeScriptExecutionSqlRow[]
	).map(typeScriptExecutionFromRow);
}

const FLOW_SELECT = `
	SELECT flow.flow_run_id, flow.graph_snapshot_id, snapshot.graph_id,
	       flow.status, flow.created_at,
	       flow.started_at, flow.terminal_at
	FROM flow_runs flow
	JOIN graph_snapshots snapshot
	  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
`;

const NODE_RUN_SELECT = `
	SELECT node.node_run_id, node.flow_run_id, node.graph_node_id, node.attempt,
	       node.status, node.error_json, node.ready_event_seq, node.created_at,
	       node.started_at, node.terminal_at,
	       result.node_result_id, result.value_kind, result.text_body,
	       result.json_body, turn_row.turn_id, turn_row.conversation_id
	FROM node_runs node
	LEFT JOIN node_results result ON result.node_run_id=node.node_run_id
	LEFT JOIN turns turn_row ON turn_row.turn_id=(
		SELECT latest_turn.turn_id FROM turns latest_turn
		WHERE latest_turn.node_run_id=node.node_run_id
		ORDER BY latest_turn.turn_ordinal DESC, latest_turn.turn_id DESC LIMIT 1
	)
`;

const NODE_RESULT_SELECT = `
	SELECT result.node_result_id, result.node_run_id, node.flow_run_id,
	       node.graph_node_id, node.attempt, result.value_kind,
	       result.text_body, result.json_body, result.created_at
	FROM node_results result
	JOIN node_runs node ON node.node_run_id=result.node_run_id
`;

const GUARD_CHECK_SELECT = `
	SELECT guard.guard_check_id, guard.node_run_id, node.flow_run_id,
	       flow.graph_snapshot_id, node.graph_node_id, node.attempt,
	       guard.guard_id, guard.outcome, guard.result_json, guard.created_at
	FROM guard_checks guard
	JOIN node_runs node ON node.node_run_id=guard.node_run_id
	JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
`;

const GUARD_POLICY_SELECT = `
	SELECT decision.policy_decision_id, decision.node_run_id, node.flow_run_id,
	       flow.graph_snapshot_id, node.graph_node_id, node.attempt,
	       decision.policy_id, decision.outcome, decision.reason_code,
	       decision.detail_json, decision.created_at
	FROM guard_policy_decisions decision
	JOIN node_runs node ON node.node_run_id=decision.node_run_id
	JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
`;

const INPUT_REQUEST_SELECT = `
	SELECT request.input_request_id, request.status, operation.created_at,
	       operation.terminal_at,
	       COALESCE(direct_node.flow_run_id, direct_turn_node.flow_run_id,
	                source_node.flow_run_id) AS flow_run_id,
	       COALESCE(direct_node.node_run_id, direct_turn_node.node_run_id,
	                source_node.node_run_id) AS node_run_id,
	       COALESCE(direct_node.graph_node_id, direct_turn_node.graph_node_id,
	                source_node.graph_node_id) AS graph_node_id
	FROM input_requests request
	JOIN tool_invocations tool
	  ON tool.tool_invocation_id=request.input_request_id
	JOIN operations operation ON operation.operation_id=request.input_request_id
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
`;

const OUTPUT_EMISSION_SELECT = `
	SELECT emission.output_node_run_id, emission.source_node_result_id,
	       emission.created_at, output_node.flow_run_id,
	       output_node.graph_node_id, source_node.node_run_id AS source_node_run_id,
	       source_node.flow_run_id AS source_flow_run_id,
	       source_node.graph_node_id AS source_graph_node_id,
	       source_node.attempt AS source_attempt, result.value_kind,
	       result.text_body, result.json_body, result.created_at AS result_created_at
	FROM output_node_emissions emission
	JOIN node_runs output_node
	  ON output_node.node_run_id=emission.output_node_run_id
	JOIN node_results result
	  ON result.node_result_id=emission.source_node_result_id
	JOIN node_runs source_node ON source_node.node_run_id=result.node_run_id
`;

const TYPESCRIPT_SELECT = `
	SELECT execution.typescript_execution_id, execution.node_run_id,
	       execution.input_json, execution.result_json,
	       execution.diagnostics_json, node.flow_run_id, node.graph_node_id,
	       node.attempt, flow.graph_snapshot_id, operation.operation_status,
	       operation.outcome, operation.created_at, operation.updated_at,
	       operation.terminal_at
	FROM typescript_executions execution
	JOIN operations operation
	  ON operation.operation_id=execution.typescript_execution_id
	JOIN node_runs node ON node.node_run_id=execution.node_run_id
	JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
`;

function flowRunFromRow(row: FlowRunSqlRow): FlowRunRow {
	return {
		flow_run_id: row.flow_run_id,
		graph_id: row.graph_id,
		graph_version_id: row.graph_snapshot_id,
		status: row.status,
		active: !TERMINAL_FLOW_STATUSES.has(row.status),
		created_at: row.created_at,
		started_at: row.started_at ?? undefined,
		updated_at: row.terminal_at ?? row.started_at ?? row.created_at,
		terminal_at: row.terminal_at ?? undefined,
	};
}

function flowVariableFromRow(row: FlowVariableSqlRow): FlowVariableRow {
	return {
		flow_run_id: row.flow_run_id,
		graph_version_id: row.graph_snapshot_id,
		variable_name: row.variable_name,
		is_set: row.is_set === 1,
		value_json: parseJsonValue(row.value_json),
	};
}

function nodeRunFromRow(row: NodeRunSqlRow): NodeRunRow {
	return {
		node_run_id: row.node_run_id,
		flow_run_id: row.flow_run_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		status: row.status,
		result_node_result_id: row.node_result_id ?? undefined,
		result_value_kind: row.value_kind ?? undefined,
		result_text_body: row.text_body ?? undefined,
		result_json_body: parseJsonValue(row.json_body),
		error_json: parseJsonValue(row.error_json),
		ready_event_seq: row.ready_event_seq ?? undefined,
		conversation_id: row.conversation_id ?? undefined,
		turn_id: row.turn_id ?? undefined,
		created_at: row.created_at,
		started_at: row.started_at ?? undefined,
		updated_at: row.terminal_at ?? row.started_at ?? row.created_at,
		terminal_at: row.terminal_at ?? undefined,
	};
}

function resultArtifactText(tx: StorageReader, id: string) {
	const mime = getArtifactSync(tx, id)?.mime;
	return mime?.startsWith("text/") || mime === "application/json"
		? getArtifactTextSync(tx, id)
		: `[artifact:${id}]`;
}
function nodeResultFromRow(
	tx: StorageReader,
	row: NodeResultSqlRow,
): NodeResultRow {
	const artifactIds = (
		tx.sqlite
			.prepare(`
				SELECT artifact_id FROM artifact_links
				WHERE node_result_id = ?
				ORDER BY CASE WHEN role='result' THEN 0 ELSE 1 END, role, ordinal, artifact_link_id
			`)
			.all(row.node_result_id) as Array<{ artifact_id: string }>
	).map((link) => link.artifact_id);
	const jsonBody = parseJsonValue(row.json_body);
	const resultText =
		row.text_body ??
		(jsonBody !== undefined ? (resultObjectReadableText(jsonBody) ?? stableJson(jsonBody)) : undefined) ??
		(artifactIds[0] ? resultArtifactText(tx, artifactIds[0]) : undefined) ??
		undefined;
	if (resultText === undefined) {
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
		created_at: row.created_at,
	};
}

function guardCheckFromRow(row: GuardCheckSqlRow): GuardCheckRow {
	return {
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
	};
}

function guardPolicyDecisionFromRow(
	row: GuardPolicyDecisionSqlRow,
): GuardPolicyDecisionRow {
	return {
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
	};
}

function inputRequestFromRow(row: InputRequestSqlRow): InputRequestRow {
	return {
		input_request_id: row.input_request_id,
		flow_run_id: row.flow_run_id ?? undefined,
		node_run_id: row.node_run_id ?? undefined,
		graph_node_id: row.graph_node_id ?? undefined,
		status: row.status,
		created_at: row.created_at,
		answered_at: row.terminal_at ?? undefined,
	};
}

function outputEmissionFromRow(
	tx: StorageReader,
	row: OutputEmissionSqlRow,
): OutputNodeEmissionRow {
	if (row.flow_run_id !== row.source_flow_run_id) {
		throw new Error(`output_emission_source_fenced: ${row.output_node_run_id}`);
	}
	const source = nodeResultFromRow(tx, {
		node_result_id: row.source_node_result_id,
		node_run_id: row.source_node_run_id,
		flow_run_id: row.source_flow_run_id,
		graph_node_id: row.source_graph_node_id,
		attempt: row.source_attempt,
		value_kind: row.value_kind,
		text_body: row.text_body,
		json_body: row.json_body,
		created_at: row.result_created_at,
	});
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
}

function typeScriptExecutionFromRow(
	row: TypeScriptExecutionSqlRow,
): TypeScriptExecutionRow {
	return {
		typescript_execution_id: row.typescript_execution_id,
		operation_id: row.typescript_execution_id,
		operation_status: row.operation_status,
		outcome: row.outcome ?? undefined,
		input_json: requiredJson(row.input_json),
		result_json: parseJsonValue(row.result_json),
		diagnostics_json: parseJsonValue(row.diagnostics_json),
		flow_run_id: row.flow_run_id,
		node_run_id: row.node_run_id,
		graph_version_id: row.graph_snapshot_id,
		graph_node_id: row.graph_node_id,
		attempt: row.attempt,
		created_at: row.created_at,
		updated_at: row.updated_at,
		terminal_at: row.terminal_at ?? undefined,
	};
}

function requiredJson(text: string): JsonValue {
	const parsed = parseJsonValue(text);
	if (parsed === undefined) throw new Error("stored_json_invalid");
	return parsed;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(500, Math.max(1, Math.trunc(value)));
}

type FlowRunSqlRow = {
	flow_run_id: string;
	graph_snapshot_id: string;
	graph_id: string;
	status: string;
	created_at: string;
	started_at: string | null;
	terminal_at: string | null;
};

type FlowVariableSqlRow = {
	flow_run_id: string;
	graph_snapshot_id: string;
	variable_name: string;
	is_set: 0 | 1;
	value_json: string | null;
};

type NodeRunSqlRow = {
	node_run_id: string;
	flow_run_id: string;
	graph_node_id: string;
	attempt: number;
	status: string;
	error_json: string | null;
	ready_event_seq: number | null;
	created_at: string;
	started_at: string | null;
	terminal_at: string | null;
	node_result_id: string | null;
	value_kind: "text" | "json" | "artifact" | null;
	text_body: string | null;
	json_body: string | null;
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
	created_at: string;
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
	created_at: string;
};

type InputRequestSqlRow = {
	input_request_id: string;
	status: string;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_node_id: string | null;
	created_at: string;
	terminal_at: string | null;
};

type OutputEmissionSqlRow = {
	output_node_run_id: string;
	source_node_result_id: string;
	created_at: string;
	flow_run_id: string;
	graph_node_id: string;
	source_node_run_id: string;
	source_flow_run_id: string;
	source_graph_node_id: string;
	source_attempt: number;
	value_kind: "text" | "json" | "artifact";
	text_body: string | null;
	json_body: string | null;
	result_created_at: string;
};

type TypeScriptExecutionSqlRow = {
	typescript_execution_id: string;
	node_run_id: string;
	input_json: string;
	result_json: string | null;
	diagnostics_json: string | null;
	flow_run_id: string;
	graph_snapshot_id: string;
	graph_node_id: string;
	attempt: number;
	operation_status: string;
	outcome: string | null;
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
};
