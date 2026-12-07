import type { GraphDefinition } from "../graph";

export type FlowRunNodeExecutionState =
	| "not_run"
	| "ran"
	| "completed"
	| "failed";

export type FlowRunNodeExecutionRunInput = {
	node_run_id: string;
	graph_node_id: string;
	status: string;
	attempt?: number;
	selected_edge_id?: string;
	ready_event_seq?: number;
};

export type FlowRunNodeExecutionProjection<
	TRun extends FlowRunNodeExecutionRunInput = FlowRunNodeExecutionRunInput,
> = {
	by_node_run_id: ReadonlyMap<string, FlowRunNodeExecutionState>;
	by_graph_node_id: ReadonlyMap<string, FlowRunNodeExecutionState>;
	latest_node_run_by_graph_node_id: ReadonlyMap<string, TRun>;
	cyclic_graph_node_ids: ReadonlySet<string>;
};

type OrderedRun<TRun extends FlowRunNodeExecutionRunInput> = {
	run: TRun;
	input_index: number;
	order: number;
};

/**
 * Projects durable NodeRun facts into the four user-facing execution states.
 * Durable statuses are deliberately left unchanged; callers keep showing an
 * active/waiting status while using this projection for repeated-run progress.
 */
export function projectFlowRunNodeExecutionStates<
	TRun extends FlowRunNodeExecutionRunInput,
>(input: {
	graph: Pick<GraphDefinition, "nodes" | "edges">;
	flow_status: string;
	node_runs: readonly TRun[];
}): FlowRunNodeExecutionProjection<TRun> {
	const orderedRuns = input.node_runs
		.map((run, inputIndex) => ({ run, input_index: inputIndex, order: -1 }))
		.sort(compareOrderedRuns)
		.map((entry, order) => ({ ...entry, order }));
	const runsByGraphNodeId = groupRunsByGraphNodeId(orderedRuns);
	const latestNodeRunByGraphNodeId = new Map<string, TRun>();
	for (const [graphNodeId, runs] of runsByGraphNodeId) {
		const latest = runs.at(-1);
		if (latest) latestNodeRunByGraphNodeId.set(graphNodeId, latest.run);
	}

	const cycleIndex = buildExecutionCycleIndex(input.graph);
	const closedCycleOrderByComponent = selectedCycleExitOrderByComponent(
		input.graph,
		orderedRuns,
		cycleIndex.component_by_graph_node_id,
	);
	const flowRunSucceeded = input.flow_status === "succeeded";
	const byNodeRunId = new Map<string, FlowRunNodeExecutionState>();

	for (const runs of runsByGraphNodeId.values()) {
		const latest = runs.at(-1);
		let earlierExecutionObserved = false;
		for (const entry of runs) {
			const state = executionStateForRun({
				entry,
				is_latest_for_node: entry === latest,
				earlier_execution_observed: earlierExecutionObserved,
				flow_succeeded: flowRunSucceeded,
				component_id: cycleIndex.component_by_graph_node_id.get(
					entry.run.graph_node_id,
				),
				cyclic_component_ids: cycleIndex.cyclic_component_ids,
				closed_cycle_order_by_component: closedCycleOrderByComponent,
			});
			byNodeRunId.set(entry.run.node_run_id, state);
			if (nodeRunHasStarted(entry.run.status)) earlierExecutionObserved = true;
		}
	}

	const byGraphNodeId = new Map<string, FlowRunNodeExecutionState>();
	for (const node of input.graph.nodes) {
		const runs = runsByGraphNodeId.get(node.graph_node_id);
		const latest = runs?.at(-1);
		if (!runs || !latest) {
			byGraphNodeId.set(node.graph_node_id, "not_run");
			continue;
		}
		const latestState = byNodeRunId.get(latest.run.node_run_id) ?? "ran";
		if (latestState !== "not_run") {
			byGraphNodeId.set(node.graph_node_id, latestState);
			continue;
		}
		const anyEarlierExecution = runs
			.slice(0, -1)
			.some((entry) => nodeRunHasStarted(entry.run.status));
		byGraphNodeId.set(
			node.graph_node_id,
			anyEarlierExecution ? "ran" : "not_run",
		);
	}

	return {
		by_node_run_id: byNodeRunId,
		by_graph_node_id: byGraphNodeId,
		latest_node_run_by_graph_node_id: latestNodeRunByGraphNodeId,
		cyclic_graph_node_ids: cycleIndex.cyclic_graph_node_ids,
	};
}

function executionStateForRun(input: {
	entry: OrderedRun<FlowRunNodeExecutionRunInput>;
	is_latest_for_node: boolean;
	earlier_execution_observed: boolean;
	flow_succeeded: boolean;
	component_id: number | undefined;
	cyclic_component_ids: ReadonlySet<number>;
	closed_cycle_order_by_component: ReadonlyMap<number, number>;
}): FlowRunNodeExecutionState {
	const { status } = input.entry.run;
	if (isFailedNodeStatus(status)) return "failed";
	if (!nodeRunHasStarted(status)) {
		return input.earlier_execution_observed ? "ran" : "not_run";
	}
	if (status !== "succeeded" || !input.is_latest_for_node) return "ran";
	if (
		input.component_id === undefined ||
		!input.cyclic_component_ids.has(input.component_id)
	) {
		return "completed";
	}
	if (input.flow_succeeded) return "completed";
	const exitOrder = input.closed_cycle_order_by_component.get(input.component_id);
	return exitOrder !== undefined && exitOrder >= input.entry.order
		? "completed"
		: "ran";
}

function nodeRunHasStarted(status: string): boolean {
	return status !== "pending" && status !== "ready" && status !== "queued";
}

function isFailedNodeStatus(status: string): boolean {
	return (
		status === "failed" ||
		status === "needs_recovery" ||
		status === "cancelled" ||
		status === "interrupted"
	);
}

function compareOrderedRuns<TRun extends FlowRunNodeExecutionRunInput>(
	a: OrderedRun<TRun>,
	b: OrderedRun<TRun>,
): number {
	if (
		Number.isFinite(a.run.ready_event_seq) &&
		Number.isFinite(b.run.ready_event_seq) &&
		a.run.ready_event_seq !== b.run.ready_event_seq
	) {
		return (a.run.ready_event_seq ?? 0) - (b.run.ready_event_seq ?? 0);
	}
	if (
		Number.isFinite(a.run.attempt) &&
		Number.isFinite(b.run.attempt) &&
		a.run.attempt !== b.run.attempt
	) {
		return (a.run.attempt ?? 0) - (b.run.attempt ?? 0);
	}
	return a.run.node_run_id.localeCompare(b.run.node_run_id);
}

function groupRunsByGraphNodeId<TRun extends FlowRunNodeExecutionRunInput>(
	runs: readonly OrderedRun<TRun>[],
): Map<string, OrderedRun<TRun>[]> {
	const grouped = new Map<string, OrderedRun<TRun>[]>();
	for (const run of runs) {
		const existing = grouped.get(run.run.graph_node_id);
		if (existing) existing.push(run);
		else grouped.set(run.run.graph_node_id, [run]);
	}
	return grouped;
}

function selectedCycleExitOrderByComponent<
	TRun extends FlowRunNodeExecutionRunInput,
>(
	graph: Pick<GraphDefinition, "nodes" | "edges">,
	runs: readonly OrderedRun<TRun>[],
	componentByGraphNodeId: ReadonlyMap<string, number>,
): Map<number, number> {
	const edgeById = new Map(
		graph.edges
			.map((edge) => [edge.edge_id, edge]),
	);
	const exitOrderByComponent = new Map<number, number>();
	for (const entry of runs) {
		if (entry.run.status !== "succeeded" || !entry.run.selected_edge_id)
			continue;
		const edge = edgeById.get(entry.run.selected_edge_id);
		if (!edge || edge.from.graph_node_id !== entry.run.graph_node_id) continue;
		const fromComponent = componentByGraphNodeId.get(edge.from.graph_node_id);
		const toComponent = componentByGraphNodeId.get(edge.to.graph_node_id);
		if (fromComponent === undefined || fromComponent === toComponent) continue;
		const previous = exitOrderByComponent.get(fromComponent) ?? -1;
		if (entry.order > previous)
			exitOrderByComponent.set(fromComponent, entry.order);
	}
	return exitOrderByComponent;
}

function buildExecutionCycleIndex(
	graph: Pick<GraphDefinition, "nodes" | "edges">,
): {
	component_by_graph_node_id: ReadonlyMap<string, number>;
	cyclic_component_ids: ReadonlySet<number>;
	cyclic_graph_node_ids: ReadonlySet<string>;
} {
	const adjacency = new Map<string, string[]>();
	for (const node of graph.nodes) adjacency.set(node.graph_node_id, []);
	for (const edge of graph.edges) {
		adjacency.get(edge.from.graph_node_id)?.push(edge.to.graph_node_id);
	}

	let nextIndex = 0;
	const indexByNode = new Map<string, number>();
	const lowLinkByNode = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const components: string[][] = [];

	const visit = (nodeId: string) => {
		indexByNode.set(nodeId, nextIndex);
		lowLinkByNode.set(nodeId, nextIndex);
		nextIndex += 1;
		stack.push(nodeId);
		onStack.add(nodeId);

		for (const targetId of adjacency.get(nodeId) ?? []) {
			if (!indexByNode.has(targetId)) {
				visit(targetId);
				lowLinkByNode.set(
					nodeId,
					Math.min(
						lowLinkByNode.get(nodeId) ?? 0,
						lowLinkByNode.get(targetId) ?? 0,
					),
				);
			} else if (onStack.has(targetId)) {
				lowLinkByNode.set(
					nodeId,
					Math.min(
						lowLinkByNode.get(nodeId) ?? 0,
						indexByNode.get(targetId) ?? 0,
					),
				);
			}
		}

		if (lowLinkByNode.get(nodeId) !== indexByNode.get(nodeId)) return;
		const component: string[] = [];
		while (stack.length > 0) {
			const member = stack.pop();
			if (!member) break;
			onStack.delete(member);
			component.push(member);
			if (member === nodeId) break;
		}
		components.push(component);
	};

	for (const node of graph.nodes) {
		if (!indexByNode.has(node.graph_node_id)) visit(node.graph_node_id);
	}

	const componentByGraphNodeId = new Map<string, number>();
	const cyclicComponentIds = new Set<number>();
	const cyclicGraphNodeIds = new Set<string>();
	components.forEach((component, componentId) => {
		for (const nodeId of component)
			componentByGraphNodeId.set(nodeId, componentId);
		const cyclic =
			component.length > 1 ||
			(component.length === 1 &&
				(adjacency.get(component[0] ?? "") ?? []).includes(component[0] ?? ""));
		if (!cyclic) return;
		cyclicComponentIds.add(componentId);
		for (const nodeId of component) cyclicGraphNodeIds.add(nodeId);
	});

	return {
		component_by_graph_node_id: componentByGraphNodeId,
		cyclic_component_ids: cyclicComponentIds,
		cyclic_graph_node_ids: cyclicGraphNodeIds,
	};
}
