import type { FlowRunPageDTO } from "../../server";
import type { GraphVisualNodeDTO } from "../../graphCanvas";
import type { GraphGuardSelection } from "./graphFocus";

type NodeRunDetails = {
	nodeRuns: FlowRunPageDTO["nodes"];
	latestNodeRun?: FlowRunPageDTO["nodes"][number];
	nodeResults: FlowRunPageDTO["node_results"];
	latestNodeResult?: FlowRunPageDTO["node_results"][number];
	outputs: FlowRunPageDTO["output_node_emissions"];
	guardChecks: FlowRunPageDTO["guard_checks"];
};

export function nodeRunDetails(
	runtime: FlowRunPageDTO | undefined,
	node: GraphVisualNodeDTO,
	selectedNodeRunId?: string,
): NodeRunDetails {
	if (!runtime) {
		return {
			nodeRuns: [],
			nodeResults: [],
			outputs: [],
			guardChecks: [],
		};
	}
	const nodeRuns = runtime.nodes.filter(
		(run) =>
			run.graph_node_id === node.graph_node_id &&
			(selectedNodeRunId === undefined ||
				run.node_run_id === selectedNodeRunId),
	);
	const latestNodeRun = latestByAttempt(nodeRuns);
	const nodeRunIds = new Set(nodeRuns.map((run) => run.node_run_id));
	const nodeResults = runtime.node_results.filter(
		(result) =>
			(selectedNodeRunId === undefined &&
				result.graph_node_id === node.graph_node_id) ||
			nodeRunIds.has(result.node_run_id),
	);
	const latestNodeResult =
		(latestNodeRun?.result_node_result_id
			? nodeResults.find(
					(result) =>
						result.node_result_id === latestNodeRun.result_node_result_id,
				)
			: undefined) ?? latestByCreatedAt(nodeResults.filter(result => result.node_run_id === latestNodeRun?.node_run_id));
	return {
		nodeRuns,
		latestNodeRun,
		nodeResults,
		latestNodeResult,
		outputs: runtime.output_node_emissions.filter(
			(output) =>
				(selectedNodeRunId === undefined &&
					output.graph_node_id === node.graph_node_id) ||
				nodeRunIds.has(output.node_run_id),
		),
		guardChecks: runtime.guard_checks.filter(
			(check) =>
				(selectedNodeRunId === undefined &&
					check.graph_node_id === node.graph_node_id) ||
				(check.node_run_id ? nodeRunIds.has(check.node_run_id) : false),
		),
	};
}

export function nodeDetailOperationId(
	node: GraphVisualNodeDTO,
	runtime: NodeRunDetails,
): string | undefined {
	const selectedNodeRunId = node.runtime?.node_run_id;
	const selectedNodeRun = selectedNodeRunId
		? runtime.nodeRuns.find((run) => run.node_run_id === selectedNodeRunId)
		: runtime.latestNodeRun;
	return selectedNodeRun?.execution_operation_ref?.operation_id;
}

export function guardChecksForSelection(
	runtime: FlowRunPageDTO | undefined,
	selection: GraphGuardSelection,
	selectedNodeRunId?: string,
): FlowRunPageDTO["guard_checks"] {
	if (!runtime) return [];
	return runtime.guard_checks.filter(
		(check) =>
			check.graph_node_id === selection.nodeId &&
			(selectedNodeRunId === undefined || check.node_run_id === selectedNodeRunId) &&
			(selection.port === "in"
				? check.guard_id === "incoming_contract" ||
					check.guard_id === "input_guard"
				: selection.port === "out"
					? check.guard_id === "output_guard"
					: true),
	);
}

function latestByAttempt<T extends { attempt: number; node_run_id: string }>(
	items: readonly T[],
): T | undefined {
	return [...items]
		.sort(
			(left, right) =>
				left.attempt - right.attempt ||
				left.node_run_id.localeCompare(right.node_run_id),
		)
		.at(-1);
}

export function latestByCreatedAt<T extends { created_at: string }>(
	items: readonly T[],
): T | undefined {
	return [...items]
		.sort((left, right) => left.created_at.localeCompare(right.created_at))
		.at(-1);
}
