import { refusalList } from "../../../core";
import type { JsonValue } from "../../../core";
import { checkVariableAccessAllowed } from "../../../abilityPolicy";
import { visibleVariablesForNode, type ScopedVariableDecl } from "../../../graph";
import { parseGraphSnapshot, type SessionDbHandle, type StorageReader } from "../../../storage";
import { runJsonQuerySync } from "../../../typescriptExecution";
import {
	type AnyToolHandler,
	FLOW_VARIABLES_GET_TOOL_SPEC,
	FLOW_VARIABLES_LIST_TOOL_SPEC,
	type ToolExecutionContext,
	type ToolResult,
} from "../../../tools";

/**
 * Read-only access to the Graph Variables of the Flow an AINode is running
 * in. The caller never names a Run: the executing Turn must be the Turn of an
 * AINode NodeRun of that Flow (proved from the ModelCall lineage), which also
 * keeps Captain, spawned agents and Teammate direct chat out.
 */
export function createFlowRunVariableToolHandlers(db: StorageReader): AnyToolHandler[] {
	return [
		{
			spec: FLOW_VARIABLES_LIST_TOOL_SPEC,
			validate(input: JsonValue) {
				if (!isPlainObject(input) || Object.keys(input).length > 0) {
					throw invalidInput("tool:flow.variables.list takes no arguments; the runtime selects the current Run.");
				}
				return {};
			},
			execute(ignoredInput: Record<string, never>, context: ToolExecutionContext): ToolResult {
				const scope = resolveFlowRunVariableScope(db, context);
				if (!scope.ok) return scope.failure;
				const values = readFlowRunVariableRows(db, scope.flowRunId);
				const variables = scope.visibleVariables
					.filter((variable) => scope.canRead(variable.localName))
					.map((variable) => ({
						name: variable.localName,
						type: variable.type,
						is_set: values.get(variable.storageName)?.is_set === 1,
					}));
				return {
					ok: true,
					summary: `${variables.length} Graph Variable${variables.length === 1 ? "" : "s"} in the current Flow.`,
					structured: { kind: "flow.variables.list", flow_run_id: scope.flowRunId, variables },
				};
			},
		},
		{
			spec: FLOW_VARIABLES_GET_TOOL_SPEC,
			validate(input: JsonValue) {
				if (
					!isPlainObject(input) ||
					typeof input.name !== "string" ||
					input.name.length === 0 ||
					(input.query !== undefined && (typeof input.query !== "string" || input.query.length === 0)) ||
					Object.keys(input).some((key) => key !== "name" && key !== "query")
				) {
					throw invalidInput("tool:flow.variables.get takes {name} and an optional {query}; the runtime selects the current Run.");
				}
				return { name: input.name, ...(typeof input.query === "string" ? { query: input.query } : {}) };
			},
			execute(input: { name: string; query?: string }, context: ToolExecutionContext): ToolResult {
				const scope = resolveFlowRunVariableScope(db, context);
				if (!scope.ok) return scope.failure;
				const declaration = scope.visibleVariables.find(
					(variable) => variable.localName === input.name,
				);
				if (!declaration) {
					return failure(
						"flow_variable_not_declared",
						`Graph Variable ${input.name} is not declared in this Flow's Graph. Use tool:flow.variables.list to see the declared names.`,
					);
				}
				if (!scope.canRead(declaration.localName)) {
					return failure("variable_access_denied", `Not run: this node may not read variable ${declaration.localName}. Readable here: ${refusalList(scope.visibleVariables.filter(variable => scope.canRead(variable.localName)).map(variable => variable.localName))}.`);
				}
				const row = readFlowRunVariableRows(db, scope.flowRunId).get(declaration.storageName);
				const isSet = row?.is_set === 1 && row.value_json !== null;
				let value = isSet ? JSON.parse(row.value_json as string) as JsonValue : undefined;
				if (input.query !== undefined && value !== undefined) {
					const evaluated = runJsonQuerySync(input.query, value);
					if (!evaluated.ok) return failure("flow_variable_query_failed", `query failed on ${declaration.localName}: ${evaluated.message}`);
					value = evaluated.value;
				}
				const heading = `Graph Variable ${declaration.localName} (${declaration.type})`;
				return {
					ok: true,
					summary: isSet ? `${heading}.` : `${heading} is not set.`,
					// The value itself, not wrapped in an envelope: a string as written, anything else as JSON once.
					modelText: !isSet ? `${heading} is not set.`
						: value === undefined ? `${heading}: the query selected nothing.`
						: value === "" ? `${heading}${input.query !== undefined ? `, query ${input.query}` : ""}: the empty string.`
						: `${heading}${input.query !== undefined ? `, query ${input.query}` : ""}:\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`,
					structured: {
						kind: "flow.variables.get",
						flow_run_id: scope.flowRunId,
						name: declaration.localName,
						type: declaration.type,
						is_set: isSet,
						...(input.query !== undefined && isSet ? { query: input.query } : {}),
						...(value !== undefined ? { value } : {}),
					},
				};
			},
		},
	];
}

const FLOW_VARIABLE_SCOPE_REFUSAL = "Not run: Flow variables can be read only by a graph node's AI while that node runs. Use your own tools, or ask Captain or the user to pass the values you need.";

type FlowVariableScope =
	| {
			ok: true;
			flowRunId: string;
			graphNodeId: string;
			graph: ReturnType<typeof parseGraphSnapshot>["graph"];
			visibleVariables: ScopedVariableDecl[];
			canRead: (name: string) => boolean;
	  }
	| { ok: false; failure: ToolResult };

function resolveFlowRunVariableScope(db: StorageReader, context: ToolExecutionContext): FlowVariableScope {
	const provenance = context.provenance;
	if (
		context.surface !== "ai_node_tool_call" ||
		!provenance.flow_run_id ||
		!provenance.node_run_id ||
		!provenance.turn_id ||
		!provenance.model_call_id
	) {
		return {
			ok: false,
			failure: failure(
				"flow_variable_scope_denied",
				FLOW_VARIABLE_SCOPE_REFUSAL,
			),
		};
	}
	const owner = db.sqlite
		.prepare(`
			SELECT node.graph_node_id, snapshot.graph_json
			FROM model_calls call
			JOIN turns turn ON turn.turn_id = call.turn_id
			JOIN node_runs node ON node.node_run_id = turn.node_run_id
			JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id = flow.graph_snapshot_id
			WHERE call.model_call_id = ? AND turn.turn_id = ? AND node.node_run_id = ? AND flow.flow_run_id = ?
		`)
		.get(provenance.model_call_id, provenance.turn_id, provenance.node_run_id, provenance.flow_run_id) as
		| { graph_node_id: string; graph_json: string }
		| undefined;
	if (!owner) {
		return {
			ok: false,
			failure: failure(
				"flow_variable_scope_denied",
				FLOW_VARIABLE_SCOPE_REFUSAL,
			),
		};
	}
	const graph = parseGraphSnapshot(JSON.parse(owner.graph_json)).graph;
	const node = graph.nodes.find((candidate) => candidate.graph_node_id === owner.graph_node_id);
	if (node?.kind !== "AINode") {
		return {
			ok: false,
			failure: failure("flow_variable_scope_denied", FLOW_VARIABLE_SCOPE_REFUSAL),
		};
	}
	const flowRunId = provenance.flow_run_id;
	const nodeRunId = provenance.node_run_id;
	return {
		ok: true,
		flowRunId: flowRunId,
		graphNodeId: owner.graph_node_id,
		graph,
		visibleVariables: visibleVariablesForNode(node, graph.contract.variables),
		canRead: (name) =>
			context.effectivePolicy === undefined ||
			checkVariableAccessAllowed(
				{ action: "read", variableName: name },
				{
					effectivePolicy: context.effectivePolicy,
					surface: "flow_variable",
					flowRunId: flowRunId,
					nodeRunId,
					graphNodeId: owner.graph_node_id,
				},
			).allowed,
	};
}

function readFlowRunVariableRows(
	db: StorageReader,
	flowRunId: string,
): Map<string, { is_set: number; value_json: string | null }> {
	const rows = db.sqlite
		.prepare("SELECT variable_name, is_set, value_json FROM flow_variables WHERE flow_run_id = ?")
		.all(flowRunId) as { variable_name: string; is_set: number; value_json: string | null }[];
	return new Map(rows.map((row) => [row.variable_name, { is_set: row.is_set, value_json: row.value_json }]));
}

function isPlainObject(value: JsonValue): value is Record<string, JsonValue> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidInput(message: string): { code: string; message: string; retryable: boolean } {
	return { code: "tool_input_invalid", message, retryable: false };
}

function failure(code: string, message: string): ToolResult {
	return { ok: false, summary: message, error: { code, message, retryable: false } };
}
