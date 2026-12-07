import type { FlowRunPageDTO } from "../../server";
import { displayRunStatus } from "../../core";
import type { GraphCanvasDTO } from "../../graphCanvas";

type NodeRunSummaryDTO = FlowRunPageDTO["nodes"][number];
type FlowRunNodeVisitDTO = NonNullable<FlowRunPageDTO["presentation"]>["visits"][number];
type PlaybackSource = Pick<FlowRunPageDTO, "flow_status" | "presentation" | "terminal_at" | "nodes">;

/**
 * Visual playback of a FlowRun. Each step is one NodeRun (attempt) of the Run, Start and End included,
 * with its own start/end time; nothing here sends commands.
 */

export const PLAYBACK_SPEEDS = [0.5, 1, 2, 3, 5] as const;

/**
 * How long one edge or node step stays on screen. The user set two points: 1× is 2 seconds and 5× is
 * about 0.2 seconds; the other speeds follow the same power curve (0.5× ≈ 5.4 s, 2× ≈ 0.74 s, 3× ≈ 0.41 s).
 */
export function playbackStepMs(speed: number): number {
	return 2000 * speed ** -(Math.log(10) / Math.log(5));
}

export type PlaybackEdgeStep = {
	edge_id: string;
	/** How long the node the token leaves ran, e.g. "41s". */
	ran_label?: string;
};

export type PlaybackStep =
	| { kind: "edge"; run_index: number; edges: PlaybackEdgeStep[]; caption: string }
	| { kind: "node"; run_index: number; caption: string }
	| { kind: "end"; caption: string };

type PlaybackNodeRun = {
	node_run_id: string;
	graph_node_id: string;
	/** Which time the Run reached this node; a Guard repair or retry keeps its visit's number. */
	visit_no: number;
	status: string;
	start: number;
	end?: number;
	duration_ms?: number;
	selected_edge_id?: string;
};

/** A parallel branch's execution edge into its join, from the Graph's branch regions. */
type PlaybackJoinEdge = { edge_id: string; fork_node_id: string; join_node_id: string; exit_node_id: string; node_ids: ReadonlySet<string> };

export type FlowRunPlayback = { runs: PlaybackNodeRun[]; steps: PlaybackStep[]; terminal: boolean; joins: PlaybackJoinEdge[] };

/** A branch that delivered to its join by this step and waits at its door; gone once the join starts. */
export type PlaybackJoinArrival = { outcome: "succeeded" | "failed" };

export type PlaybackNodeState = {
	/** The attempt shown at this step; the Inspector reads this attempt during playback. */
	node_run_id: string;
	state: "running" | "done" | "failed";
	/** Status of the visit shown, e.g. waiting_input while an unfinished Run waits. */
	status: string;
	visit_no: number;
};

export type PlaybackFrame = {
	nodes: Map<string, PlaybackNodeState>;
	/** Edges a token travels along in this step. */
	moving: PlaybackEdgeStep[];
	/** Edges already travelled before this step. */
	travelled: Set<string>;
	/** Join edges whose branch has delivered by this step, by edge ID. */
	arrivals: Map<string, PlaybackJoinArrival>;
	caption: string;
};

const FAILED = new Set(["failed", "cancelled", "canceled", "interrupted"]);
const TERMINAL_FLOW = new Set(["succeeded", "failed", "cancelled", "canceled", "interrupted"]);

export function buildFlowRunPlayback(graph: GraphCanvasDTO, runtime: PlaybackSource): FlowRunPlayback {
	const runs = playbackNodeRuns(runtime);
	const labels = new Map(graph.nodes.map(node => [node.graph_node_id, node.label]));
	const incoming = new Map<string, GraphCanvasDTO["edges"]>();
	for (const edge of graph.edges) incoming.set(edge.to_node_id, [...incoming.get(edge.to_node_id) ?? [], edge]);
	const steps: PlaybackStep[] = [];
	runs.forEach((run, index) => {
		const previousSameNode = runs.slice(0, index).reverse().find(other => other.graph_node_id === run.graph_node_id);
		const edges: PlaybackEdgeStep[] = (incoming.get(run.graph_node_id) ?? []).flatMap(edge => {
			// The latest run of the source that had ended when this run began.
			const source = runs.slice(0, index).reverse().find(other =>
				other.graph_node_id === edge.from_node_id && other.end !== undefined && other.end <= run.start);
			if (!source || source.end === undefined) return [];
			if (source.selected_edge_id && source.selected_edge_id !== edge.edge_id) return [];
			// An arrival already used by an earlier run of this node is not this run's.
			if (previousSameNode && source.end < previousSameNode.start) return [];
			return [{ edge_id: edge.edge_id, ran_label: `ran ${formatRunTime(source.end - source.start)}` }];
		});
		const name = labels.get(run.graph_node_id) ?? run.graph_node_id;
		if (edges.length) {
			const from = edges.map(step => {
				const edge = graph.edges.find(candidate => candidate.edge_id === step.edge_id);
				const sourceName = edge ? labels.get(edge.from_node_id) ?? edge.from_node_id : "";
				return step.ran_label ? `${sourceName} ${step.ran_label}` : sourceName;
			}).join(", ");
			steps.push({ kind: "edge", run_index: index, edges, caption: `${from} → ${name}` });
		}
		const again = previousSameNode?.visit_no === run.visit_no;
		steps.push({ kind: "node", run_index: index, caption: again ? `Running again: ${name}` : run.visit_no > 1 ? `Started (visit ${run.visit_no}): ${name}` : `Started: ${name}` });
	});
	const terminal = Boolean(runtime.terminal_at) || TERMINAL_FLOW.has(runtime.flow_status);
	if (terminal && runs.length) steps.push({ kind: "end", caption: `FlowRun ${runtime.flow_status}` });
	const joins = (graph.regions ?? []).flatMap(region =>
		region.kind === "branch" && region.join_edge_id && region.fork_node_id && region.join_node_id && region.exit_node_id
			? [{ edge_id: region.join_edge_id, fork_node_id: region.fork_node_id, join_node_id: region.join_node_id, exit_node_id: region.exit_node_id, node_ids: new Set(region.node_ids) }]
			: []);
	return { runs, steps, terminal, joins };
}

/** What the canvas shows after `index` steps of the playback. */
export function playbackFrame(playback: FlowRunPlayback, index: number): PlaybackFrame {
	const nodes = new Map<string, PlaybackNodeState>();
	const travelled = new Set<string>();
	const step = playback.steps[index];
	if (!step) return { nodes, moving: [], travelled, arrivals: new Map(), caption: "" };
	let startedThrough = -1;
	for (let k = 0; k <= index; k++) {
		const earlier = playback.steps[k];
		if (earlier.kind === "node") startedThrough = earlier.run_index;
		if (earlier.kind === "edge" && k < index) for (const edge of earlier.edges) travelled.add(edge.edge_id);
	}
	const now = step.kind === "end" ? Infinity : playback.runs[step.run_index].start;
	for (let v = 0; v <= startedThrough; v++) {
		const run = playback.runs[v];
		const ended = run.end !== undefined && run.end <= now;
		nodes.set(run.graph_node_id, {
			node_run_id: run.node_run_id,
			state: !ended ? "running" : FAILED.has(run.status) ? "failed" : "done",
			// Every displayed NodeRun has started: until it ends it reads running, unless it waits for the user.
			status: !ended ? (run.end === undefined ? displayRunStatus(run.status, { started: true }) : "running") : run.status,
			visit_no: run.visit_no,
		});
	}
	const arrivals = playbackJoinArrivals(playback, playback.runs.slice(0, startedThrough + 1), now);
	return { nodes, moving: step.kind === "edge" ? step.edges : [], travelled, arrivals, caption: step.caption };
}

/**
 * The same rule as the live canvas, read from the recorded attempts: in the fork's latest round (its
 * latest attempt started by now, which must have succeeded by now), a branch has arrived once its last
 * step succeeded, or once a node of the branch failed (not cancelled or interrupted) and nothing in the
 * branch runs after it. Once the join began after that round's fork, nothing is marked.
 */
function playbackJoinArrivals(playback: FlowRunPlayback, started: readonly PlaybackNodeRun[], now: number): Map<string, PlaybackJoinArrival> {
	const arrivals = new Map<string, PlaybackJoinArrival>();
	const endedBy = (run: PlaybackNodeRun) => run.end !== undefined && run.end <= now;
	for (const join of playback.joins) {
		// The fork's latest round: a new round that has started but not handed out its shares yet shows nothing.
		const fork = started.filter(run => run.graph_node_id === join.fork_node_id).at(-1);
		if (!fork || !endedBy(fork) || FAILED.has(fork.status) || fork.end === undefined) continue;
		const forkEnd = fork.end;
		const branchRuns = started.filter(run => join.node_ids.has(run.graph_node_id) && run.start >= forkEnd);
		if (branchRuns.length === 0 || branchRuns.some(run => !endedBy(run))) continue;
		const last = branchRuns.at(-1)!;
		const exit = branchRuns.filter(run => run.graph_node_id === join.exit_node_id).at(-1);
		// A cancelled or interrupted branch did not deliver anything to the join.
		const outcome = exit && exit === last && !FAILED.has(exit.status) ? "succeeded"
			: last.status === "failed" ? "failed" : undefined;
		if (!outcome) continue;
		if (started.some(run => run.graph_node_id === join.join_node_id && run.start >= forkEnd)) continue;
		arrivals.set(join.edge_id, { outcome });
	}
	return arrivals;
}

/** How many times the Run has reached each node so far, Start and End included. */
export function graphVisitCounts(runtime: Pick<FlowRunPageDTO, "nodes" | "presentation"> | undefined): Map<string, number> {
	const counts = new Map<string, number>();
	for (const run of runtime ? playbackRunsInOrder(runtime) : []) counts.set(run.graph_node_id, Math.max(counts.get(run.graph_node_id) ?? 0, run.visit_no));
	return counts;
}

export function formatRunTime(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The middle of all given boxes' centres; undefined when there are none. */
export function geometricCenter(boxes: readonly { x: number; y: number; width: number; height: number }[]): { x: number; y: number } | undefined {
	if (!boxes.length) return undefined;
	const sum = boxes.reduce((total, box) => ({ x: total.x + box.x + box.width / 2, y: total.y + box.y + box.height / 2 }), { x: 0, y: 0 });
	return { x: sum.x / boxes.length, y: sum.y / boxes.length };
}

/**
 * Focus view for the running nodes: centred on their geometric centre, zoomed to at least a readable
 * 85% (or the current zoom when larger), and out again only as far as needed to fit all of them.
 */
export function followViewport(
	boxes: readonly { x: number; y: number; width: number; height: number }[],
	view: { width: number; height: number },
	currentZoom: number,
): { x: number; y: number; zoom: number } | undefined {
	const center = geometricCenter(boxes);
	if (!center) return undefined;
	const margin = 60;
	const halfWidth = Math.max(...boxes.map(box => Math.max(Math.abs(box.x - center.x), Math.abs(box.x + box.width - center.x))));
	const halfHeight = Math.max(...boxes.map(box => Math.max(Math.abs(box.y - center.y), Math.abs(box.y + box.height - center.y))));
	const fits = Math.min(view.width / (2 * halfWidth + 2 * margin), view.height / (2 * halfHeight + 2 * margin));
	return { ...center, zoom: Math.max(0.05, Math.min(Math.max(currentZoom, 0.85), fits)) };
}

function playbackNodeRuns(runtime: Pick<FlowRunPageDTO, "nodes" | "presentation">): PlaybackNodeRun[] {
	return playbackRunsInOrder(runtime).flatMap(({ run, visit_no: visitNo }) => {
		if (!run.started_at) return [];
		return [{
			node_run_id: run.node_run_id,
			graph_node_id: run.graph_node_id,
			visit_no: visitNo,
			status: run.status,
			start: Date.parse(run.started_at),
			end: run.terminal_at ? Date.parse(run.terminal_at) : undefined,
			selected_edge_id: run.selected_edge_id,
		}];
	});
}

/** NodeRuns by start time, each with its visit number: from the Progress visits, or counted for Start/End. */
function playbackRunsInOrder(runtime: Pick<FlowRunPageDTO, "nodes" | "presentation">): { run: NodeRunSummaryDTO; visit_no: number; graph_node_id: string }[] {
	const visitNoByRun = new Map<string, number>();
	for (const visit of runtime.presentation?.visits ?? [] as FlowRunNodeVisitDTO[]) {
		for (const attempt of visit.attempts) visitNoByRun.set(attempt.node_run_id, visit.visit_no);
	}
	const time = (run: NodeRunSummaryDTO) => Date.parse(run.started_at ?? run.created_at);
	const ordered = [...runtime.nodes].sort((a, b) => time(a) - time(b) || (a.ready_event_seq ?? 0) - (b.ready_event_seq ?? 0));
	const counted = new Map<string, number>();
	return ordered.map(run => {
		const visitNo = visitNoByRun.get(run.node_run_id) ?? (counted.get(run.graph_node_id) ?? 0) + 1;
		counted.set(run.graph_node_id, visitNo);
		return { run, visit_no: visitNo, graph_node_id: run.graph_node_id };
	});
}
