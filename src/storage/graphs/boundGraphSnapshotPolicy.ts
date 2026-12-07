import type {
	GraphNode,
	GraphDefinition,
	GraphVariableDecl,
	GraphNodeKind,
} from "../../graph";
import {
	assertFlowRunVariableValueSize,
	type JsonValue,
} from "../../core";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	graphValueMatchesType,
} from "../flowRuns/flowVariablePolicy";
import {
	parseStoredGraph,
} from "./graphSnapshotCodec";

export function assertBoundNodeKindInTx(
	tx: StorageReader,
	nodeRunId: string,
	expected: GraphNodeKind | readonly GraphNodeKind[],
): GraphNode {
	const bound = boundNodeInTx(tx, nodeRunId);
	const allowed = Array.isArray(expected) ? expected : [expected];
	if (!allowed.includes(bound.node.kind)) {
		throw new Error(
			`bound_node_kind_mismatch: ${nodeRunId}; expected=${allowed.join("|")}; actual=${bound.node.kind}`,
		);
	}
	return bound.node;
}

export function readBoundNodeKindInTx(
	tx: StorageReader,
	nodeRunId: string,
): GraphNodeKind {
	return boundNodeInTx(tx, nodeRunId).node.kind;
}

export function assertBoundFlowRunNodeInTx(
	tx: StorageReader,
	flowRunId: string,
	graphNodeId: string,
): GraphNode {
	const graph = boundGraphForFlowRunInTx(tx, flowRunId);
	const node = graph.nodes.find(
		(candidate) => candidate.graph_node_id === graphNodeId,
	);
	if (!node) throw new Error(`graph_node_not_in_snapshot: ${graphNodeId}`);
	return node;
}

export function assertBoundFlowRunVariableWriteInTx(
	tx: StorageReader,
	input: {
		flow_run_id: string;
		variable_name: string;
		is_set: boolean;
		value?: JsonValue;
	},
): GraphVariableDecl {
	const graph = boundGraphForFlowRunInTx(tx, input.flow_run_id);
	const variable = graph.contract.variables.find(
		(candidate) => candidate.name === input.variable_name,
	);
	if (!variable)
		throw new Error(`flow_variable_not_declared: ${input.variable_name}`);
	if (!input.is_set) {
		if (input.value !== undefined) {
			throw new Error(`unset_flow_variable_has_value: ${input.variable_name}`);
		}
		return variable;
	}
	if (
		input.value === undefined ||
		!graphValueMatchesType(variable.type, input.value)
	) {
		throw new Error(`flow_variable_type_mismatch: ${input.variable_name}`);
	}
	assertFlowRunVariableValueSize(input.value, input.variable_name);
	return variable;
}

export function assertBoundGuardAndPolicyInTx(
	tx: StorageReader,
	input: { node_run_id: string; guard_id: string; policy_id?: string },
): void {
	const node = boundNodeInTx(tx, input.node_run_id).node;
	const ownsGuard =
		(input.guard_id === "incoming_contract" &&
			node.incoming_contract !== undefined) ||
		(input.guard_id === "input_guard" && node.input_guard !== undefined) ||
		(input.guard_id === "output_guard" && node.output_guard !== undefined);
	if (!ownsGuard) {
		throw new Error(`guard_not_bound_to_snapshot_node: ${input.guard_id}`);
	}
	if (
		input.policy_id !== undefined &&
		(node.ability_request === undefined ||
			node.ability_request.id !== input.policy_id)
	) {
		throw new Error(`policy_not_bound_to_snapshot_node: ${input.policy_id}`);
	}
}

export function assertBoundPolicyInTx(
	tx: StorageReader,
	input: { node_run_id: string; policy_id: string },
): void {
	const node = boundNodeInTx(tx, input.node_run_id).node;
	if (
		node.ability_request === undefined ||
		node.ability_request.id !== input.policy_id
	) {
		throw new Error(`policy_not_bound_to_snapshot_node: ${input.policy_id}`);
	}
}

export function assertBoundOutputEmissionInTx(
	tx: StorageReader,
	input: {
		output_node_run_id: string;
		source_node_result_id?: string;
		producer_node_run_id: string;
	},
): void {
	assertBoundNodeKindInTx(tx, input.output_node_run_id, "OutputNode");
	const rows = tx.sqlite
		.prepare(`
			SELECT output.flow_run_id AS output_flow_run_id,
			  output.status AS output_status,
			  producer.flow_run_id AS producer_flow_run_id,
			  flow.status AS flow_status
			FROM node_runs output
			JOIN node_runs producer ON producer.node_run_id=?
			JOIN flow_runs flow ON flow.flow_run_id=output.flow_run_id
			WHERE output.node_run_id=?
		`)
		.get(input.producer_node_run_id, input.output_node_run_id) as {
		output_flow_run_id: string;
		output_status: string;
		producer_flow_run_id: string;
		flow_status: string;
	} | null;
	if (
		!rows ||
		rows.output_flow_run_id !== rows.producer_flow_run_id ||
		["succeeded", "failed", "cancelled", "interrupted"].includes(
			rows.output_status,
		) ||
		["succeeded", "failed", "cancelled", "interrupted"].includes(
			rows.flow_status,
		)
	) {
		throw new Error(
			`output_emission_owner_fenced: ${input.output_node_run_id}`,
		);
	}
	if (input.source_node_result_id) {
		const source = tx.sqlite
			.prepare(`
				SELECT producer.flow_run_id
				FROM node_results result
				JOIN node_runs producer ON producer.node_run_id=result.node_run_id
				WHERE result.node_result_id=?
			`)
			.get(input.source_node_result_id) as { flow_run_id: string } | null;
		if (!source || source.flow_run_id !== rows.output_flow_run_id) {
			throw new Error(
				`output_emission_source_fenced: ${input.source_node_result_id}`,
			);
		}
	}
}

function boundNodeInTx(
	tx: StorageReader,
	nodeRunId: string,
): { node: GraphNode; graph: GraphDefinition } {
	const row = tx.sqlite
		.prepare(`
			SELECT node.graph_node_id, snapshot.graph_json
			FROM node_runs node
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE node.node_run_id=?
		`)
		.get(nodeRunId) as {
		graph_node_id: string;
		graph_json: string;
	} | null;
	if (!row) throw new Error(`bound_node_missing: ${nodeRunId}`);
	const graph = parseStoredGraph(row.graph_json);
	const node = graph.nodes.find(
		(candidate) => candidate.graph_node_id === row.graph_node_id,
	);
	if (!node)
		throw new Error(`graph_node_not_in_snapshot: ${row.graph_node_id}`);
	return { node, graph };
}

function boundGraphForFlowRunInTx(
	tx: StorageReader,
	flowRunId: string,
): GraphDefinition {
	const row = tx.sqlite
		.prepare(`
			SELECT snapshot.graph_json
			FROM flow_runs flow
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE flow.flow_run_id=?
		`)
		.get(flowRunId) as {
		graph_json: string;
	} | null;
	if (!row) throw new Error(`flow_run_not_found: ${flowRunId}`);
	return parseStoredGraph(row.graph_json);
}
