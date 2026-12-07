import type { GraphDefinition } from "../../graph";
import {
	isTerminalFlowRunStatus,
	type FlowRunRow,
	type NodeRunRow,
	type readFlowRunAttemptLinksSync,
} from "../../storage";

type AttemptLink = ReturnType<typeof readFlowRunAttemptLinksSync>[number];

/** Shared causal ownership before either compact or detailed body materialization. */
export type FlowRunVisitGroup = {
	visit_id: string;
	visit_no: number;
	graph_node_id: string;
	label: string;
	node_kind: string;
	status: string;
	runs: NodeRunRow[];
	first_run: NodeRunRow;
	last_run: NodeRunRow;
};

export function groupFlowRunVisitRuns(
	input: { flow: FlowRunRow; graph: GraphDefinition; runs: NodeRunRow[] },
	links: AttemptLink[],
): FlowRunVisitGroup[] {
	const linkByRun = new Map(links.map((link) => [link.node_run_id, link]));
	const nodeById = new Map(
		input.graph.nodes.map((node) => [node.graph_node_id, node]),
	);
	const groupByRun = new Map<string, FlowRunVisitGroup>();
	const counts = new Map<string, number>();
	const groups: FlowRunVisitGroup[] = [];
	for (const run of [...input.runs].sort(
		(a, b) =>
			a.graph_node_id.localeCompare(b.graph_node_id) || a.attempt - b.attempt,
	)) {
		const node = nodeById.get(run.graph_node_id);
		if (!node || node.kind === "StartNode" || node.kind === "EndNode") continue;
		const link = linkByRun.get(run.node_run_id);
		let group = link ? groupByRun.get(link.previous_node_run_id) : undefined;
		if (!group) {
			const visitNo = (counts.get(run.graph_node_id) ?? 0) + 1;
			counts.set(run.graph_node_id, visitNo);
			group = {
				visit_id: run.node_run_id,
				visit_no: visitNo,
				graph_node_id: node.graph_node_id,
				label: node.label ?? node.kind,
				node_kind: node.kind,
				status: run.status,
				runs: [],
				first_run: run,
				last_run: run,
			};
			groups.push(group);
		}
		group.runs.push(run);
		group.last_run = run;
		group.status = run.status;
		groupByRun.set(run.node_run_id, group);
	}
	return groups.sort((a, b) =>
		compareFlowRunVisitFirstRuns(a.first_run, b.first_run, a.visit_id, b.visit_id),
	);
}

export function compareFlowRunVisitFirstRuns(
	a: Pick<NodeRunRow, "ready_event_seq" | "created_at">,
	b: Pick<NodeRunRow, "ready_event_seq" | "created_at">,
	idA: string,
	idB: string,
): number {
	return (
		(a.ready_event_seq ?? Number.MAX_SAFE_INTEGER) -
			(b.ready_event_seq ?? Number.MAX_SAFE_INTEGER) ||
		a.created_at.localeCompare(b.created_at) ||
		idA.localeCompare(idB)
	);
}

export function isCurrentFlowRunVisit(
	flowRunStatus: string,
	visitStatus: string,
): boolean {
	return (
		!isTerminalFlowRunStatus(flowRunStatus) &&
		[
			"ready",
			"running",
			"waiting_input",
			"waiting_agent",
			"waiting_tool",
			"waiting_interaction",
			"pausing",
			"paused",
		].includes(visitStatus)
	);
}
