import { graphNodeTeammateId } from "../../graphCanvas/nodePresentation";
import { isTerminalFlowRunStatus } from "../components/statusText";
import type { FlowRunNodeAttemptDTO, FlowRunNodeVisitDTO, FlowRunPageDTO } from "../../server";
import type { GraphRegionDTO, GraphVisualNodeDTO } from "../../graphCanvas";

/**
 * The FlowRun time-bar chart: one row per Graph node in canvas order, grouped
 * under its loops and parallel branches; one bar segment per attempt (or per part of an attempt,
 * when it waited for the user). Bar lengths use a compressed logarithmic scale with a minimum
 * interval width, so sub-second steps, minute-long AI work, and hour-long waits stay readable
 * side by side while bars that start together still line up.
 */

/** pause: the Run was paused while this attempt was open; not work, not done. */
export type ChartSegmentKind = "ok" | "rej" | "fail" | "wait" | "stop" | "run" | "pause";

export type ChartSegment = {
	key: string;
	start: number;
	/** Where the bar ends on the chart: an instant step still gets its own minimum-width slot. */
	end: number;
	/** The real duration in milliseconds (an instant step is 0 although its bar has width). */
	ms: number;
	kind: ChartSegmentKind;
	visitId: string;
	/** The attempt this piece belongs to; the pieces a wait splits one attempt into share it. */
	nodeRunId: string;
	visitNo: number;
	/** Which try within this visit (1 for the first); a Guard repair or retry adds one. */
	attempt: number;
	/** How many tries this visit took. */
	attempts: number;
	/** A loop round this segment belongs to, counted at the innermost loop's first node. */
	round?: number;
	/** Why it ended this way: the guard's reason, the error, the answer; already sanitized. */
	detail?: string;
	/** The attempt was a repair asked by a downstream guard. */
	repairFor?: string;
};

export type ChartGroupKind = GraphRegionDTO["kind"] | "subgraph";

export type ChartRollupHotspot = {
	at: number;
	kind: "fail" | "rej" | "wait";
};

export type ChartRollupSegment = {
	key: string;
	start: number;
	end: number;
	ms: number;
	kind: ChartSegmentKind;
	round?: number;
	stepCount: number;
	hotspots: ChartRollupHotspot[];
	detail?: string;
};

export type ChartNodeRow = {
	type: "node";
	key: string;
	node: GraphVisualNodeDTO;
	depth: number;
	/** Enclosing groupIds from outermost to innermost (used for collapsible Timeline groups). */
	ancestorGroupIds: string[];
	segments: ChartSegment[];
	visits: number;
	/** This node's visits in order, Start and End included (built from their NodeRuns). */
	visitList: FlowRunNodeVisitDTO[];
	/** Sum of the segments' real durations, in milliseconds. */
	totalMs: number;
	teammateId?: string;
	/** A continued Run did not run this node again: it kept the step of an earlier Run. */
	kept?: { runIndex: number; flowRunId: string; nodeRunId: string; attempt: number };
};

export type ChartGroupRow = {
	type: "group";
	key: string;
	/** Stable group identifier across live refreshes (persists collapse state). */
	groupId: string;
	groupKind: ChartGroupKind;
	region: GraphRegionDTO;
	depth: number;
	/** Enclosing parent groupIds from outermost to innermost. */
	ancestorGroupIds: string[];
	label: string;
	/** Loop rounds or subgraph visits: when each started. */
	rounds: number[];
	totalMs?: number;
	/** Number of descendant node rows contained in this group. */
	childNodeCount: number;
	/** Worst status severity observed across all descendant segments. */
	worstKind?: ChartSegmentKind;
	/** True when any descendant segment failed, waited for user, or was rejected by a guard. */
	hasIssue: boolean;
	/** True when any descendant segment is currently running or waiting for user. */
	hasActive: boolean;
	/** Per-round / per-visit summary capsules rendered when this group is collapsed. */
	rollupSegments: ChartRollupSegment[];
};

export type ChartRow = ChartNodeRow | ChartGroupRow;

export type FlowRunChartModel = {
	rows: ChartRow[];
	start: number;
	end: number;
	/** Every moment a bar starts or ends, sorted and unique. */
	moments: number[];
	summary: {
		durationMs: number;
		visits: number;
		failed: number;
		questions: number;
		slowest?: { label: string; ms: number };
	};
};

const WAIT_STATUSES = new Set(["waiting_input", "waiting_interaction", "waiting_reply", "waiting_user"]);
/** An open attempt held by a pause: it shows as paused, not as running work. */
const HELD_STATUSES = new Set(["paused"]);

const time = (value: string | undefined): number | undefined => {
	if (!value) return undefined;
	const at = Date.parse(value);
	return Number.isFinite(at) ? at : undefined;
};

/** A Start or End NodeRun's outcome from what it recorded, never assumed to be a success. */
function nodeRunSymbol(run: FlowRunPageDTO["nodes"][number]): FlowRunNodeAttemptDTO["symbol"] {
	const status = run.status.toLowerCase();
	if (!run.started_at) return "queued";
	if (run.has_error || status === "failed" || status === "crashed") return "failed";
	if (["cancelled", "canceled", "interrupted", "stopped"].includes(status)) return "stopped";
	if (!run.terminal_at) return "running";
	return "done";
}

function guardFailed(attempt: FlowRunNodeAttemptDTO): boolean {
	const guard = attempt.guard;
	return Boolean(guard && (guard.incoming_contract === "failed" || guard.input_guard === "failed" || guard.output_guard === "failed"));
}

function attemptKind(attempt: FlowRunNodeAttemptDTO, last: boolean): ChartSegmentKind {
	if (HELD_STATUSES.has(attempt.status)) return "pause";
	if (attempt.symbol === "running" || attempt.symbol === "queued") return "run";
	if (attempt.symbol === "waiting") return "wait";
	if (attempt.symbol === "stopped") return "stop";
	// A rejected attempt that was repaired is yellow; the last one failing ends the visit red.
	if (guardFailed(attempt) && !last) return "rej";
	if (attempt.symbol === "failed") return "fail";
	return "ok";
}

function attemptDetail(attempt: FlowRunNodeAttemptDTO): string | undefined {
	if (attempt.guard?.reason) return attempt.guard.reason;
	if (attempt.error?.message) return attempt.error.message;
	return attempt.detail_line || undefined;
}

/**
 * An attempt's pieces: work, then any time spent waiting for the user, then work again. Waits come
 * from the lifecycle (questionnaires, InputNodes) and, for an AINode still waiting for a reply, from
 * the blocked list's `since`. An attempt that has not started yet has no bar: queued time is not work.
 */
function attemptSegments(visit: FlowRunNodeVisitDTO, attempt: FlowRunNodeAttemptDTO, index: number, now: number, waitingSince?: number): ChartSegment[] {
	const last = index === visit.attempts.length - 1;
	const start = time(attempt.started_at);
	if (start === undefined) return [];
	const open = attempt.terminal_at === undefined;
	const end = time(attempt.terminal_at) ?? now;
	const kind = attemptKind(attempt, last);
	const keyBase = `${visit.visit_id}:${attempt.node_run_id}:${attempt.attempt}`;
	const base = { visitId: visit.visit_id, nodeRunId: attempt.node_run_id, visitNo: visit.visit_no, attempt: index + 1, attempts: visit.attempts.length, detail: attemptDetail(attempt), repairFor: attempt.repair_requested_by_label };
	const steps = (attempt.lifecycle ?? []).filter(step => step.occurred_at).map(step => ({ status: step.status, at: time(step.occurred_at) ?? start }));
	// An AINode that ended its reply in plain text keeps its NodeRun running; the blocked list says since when it waits.
	// Only a wait still open at that moment covers it; an earlier, answered wait does not.
	const lastBefore = waitingSince === undefined ? undefined : [...steps].filter(step => step.at <= waitingSince).at(-1);
	if (open && waitingSince !== undefined && waitingSince >= start && !(lastBefore && WAIT_STATUSES.has(lastBefore.status))) {
		steps.push({ status: "waiting_reply", at: waitingSince });
		steps.sort((a, b) => a.at - b.at);
	}
	const pieces: ChartSegment[] = [];
	// A step that took no measurable time still gets a bar of its own: it ends one millisecond later on the chart.
	const piece = (from: number, to: number, pieceKind: ChartSegmentKind): ChartSegment =>
		({ ...base, key: `${keyBase}:${pieces.length}`, start: from, end: Math.max(to, from + 1), ms: Math.max(0, to - from), kind: pieceKind });
	let cursor = start;
	let waitStart: number | undefined;
	for (const step of steps) {
		if (step.at < start || step.at > end) continue;
		if (WAIT_STATUSES.has(step.status)) {
			if (waitStart === undefined) {
				if (step.at > cursor) pieces.push(piece(cursor, step.at, "ok"));
				waitStart = step.at;
			}
		} else if (waitStart !== undefined) {
			pieces.push(piece(waitStart, step.at, "wait"));
			cursor = step.at;
			waitStart = undefined;
		}
	}
	if (waitStart !== undefined) {
		pieces.push(piece(waitStart, end, "wait"));
		return pieces;
	}
	pieces.push(piece(cursor, Math.max(cursor, end), open && kind === "ok" ? "run" : kind));
	// Only the last piece carries the attempt's outcome; earlier work pieces are plain work.
	return pieces;
}

type ChartGroupRegion = GraphRegionDTO & {
	groupKind: ChartGroupKind;
	/** SubgraphEnter node id for subgraph groups (counts each call visit start). */
	enterNodeId?: string;
};

const SEGMENT_SEVERITY: Record<ChartSegmentKind, number> = {
	ok: 1,
	stop: 2,
	pause: 3,
	run: 4,
	rej: 5,
	wait: 6,
	fail: 7,
};

function worseKind(a: ChartSegmentKind | undefined, b: ChartSegmentKind): ChartSegmentKind {
	if (!a) return b;
	return SEGMENT_SEVERITY[b] > SEGMENT_SEVERITY[a] ? b : a;
}

function cleanSubgraphEnterLabel(enterLabel: string | undefined, callSiteId: string): string {
	const cleaned = (enterLabel ?? "")
		.trim()
		.replace(/^Enter\s+/i, "")
		.replace(/\s*\(enter\)\s*$/i, "")
		.trim();
	return cleaned || callSiteId;
}

/**
 * Unifies canvas `GraphRegionDTO` (loop / branch) with synthesized `subgraph` call regions
 * derived from `subgraph_boundary` / `subgraph_origin` metadata.
 * When a parallel `branch` region has the exact same member set as a `subgraph` call,
 * the two merge into one `subgraph` group row to avoid redundant double-nesting.
 */
function buildChartRegions(flowRun: FlowRunPageDTO): ChartGroupRegion[] {
	const graphNodes = flowRun.graph?.nodes ?? [];
	const baseRegions: ChartGroupRegion[] = (flowRun.graph?.regions ?? [])
		.filter((region) => region.kind !== "parallel")
		.map((region) => ({ ...region, groupKind: region.kind }));

	const subgraphMembers = new Map<string, {
		callPath: string[];
		enterNode?: GraphVisualNodeDTO;
		nodeIds: string[];
	}>();
	for (const node of graphNodes) {
		const path = node.subgraph_boundary?.call_path ?? node.subgraph_origin?.call_path;
		if (!path || path.length === 0) continue;
		for (let depth = 1; depth <= path.length; depth += 1) {
			const prefix = path.slice(0, depth);
			const key = prefix.join("/");
			const entry = subgraphMembers.get(key) ?? { callPath: prefix, nodeIds: [] };
			entry.nodeIds.push(node.graph_node_id);
			if (node.subgraph_boundary?.role === "enter" && path.length === depth) {
				entry.enterNode = node;
			}
			subgraphMembers.set(key, entry);
		}
	}

	const memberSignature = (ids: readonly string[]) => [...new Set(ids)].sort().join("\0");
	const branchBySignature = new Map<string, ChartGroupRegion>();
	for (const region of baseRegions) {
		if (region.kind === "branch") {
			branchBySignature.set(memberSignature(region.node_ids), region);
		}
	}

	const combined: ChartGroupRegion[] = [...baseRegions];
	for (const [key, entry] of subgraphMembers.entries()) {
		const callSiteId = entry.callPath[entry.callPath.length - 1] ?? key;
		const targetName = entry.enterNode?.subgraph_boundary?.target_graph_name;
		const friendly = cleanSubgraphEnterLabel(entry.enterNode?.label, callSiteId);
		const title = targetName && targetName !== friendly ? `${friendly} (${targetName})` : friendly;
		const sig = memberSignature(entry.nodeIds);
		const matchingBranch = branchBySignature.get(sig);
		if (matchingBranch) {
			matchingBranch.groupKind = "subgraph";
			matchingBranch.title = title;
			matchingBranch.enterNodeId = entry.enterNode?.graph_node_id;
			continue;
		}
		combined.push({
			region_id: `subgraph:${key}`,
			kind: "branch",
			groupKind: "subgraph",
			title,
			node_ids: entry.nodeIds,
			depth: entry.callPath.length,
			...(entry.enterNode ? { enterNodeId: entry.enterNode.graph_node_id } : {}),
		});
	}
	return combined;
}

/** The groups a node sits in, outermost first (strictly by containment size, then kind/depth). */
function regionChain(nodeId: string, regions: readonly ChartGroupRegion[]): ChartGroupRegion[] {
	return regions
		.filter((region) => region.node_ids.includes(nodeId))
		.sort((a, b) => b.node_ids.length - a.node_ids.length || a.depth - b.depth);
}

/**
 * Rows in canvas order (top to bottom, then left to right), keeping each loop, branch, and subgraph together:
 * a group's nodes and inner groups are listed as one block where its first member sits.
 */
function orderedNodes(
	flowRun: FlowRunPageDTO,
	regions: readonly ChartGroupRegion[],
): { node: GraphVisualNodeDTO; chain: ChartGroupRegion[] }[] {
	const place = new Map((flowRun.graph?.layout?.nodes ?? []).map(node => [node.graph_node_id, node]));
	const rank = (id: string) => {
		const at = place.get(id);
		return (at?.y ?? 0) * 100_000 + (at?.x ?? 0);
	};
	const graphNodes = flowRun.graph?.nodes ?? [];
	const chains = new Map(graphNodes.map(node => [node.graph_node_id, regionChain(node.graph_node_id, regions)]));
	const out: { node: GraphVisualNodeDTO; chain: ChartGroupRegion[] }[] = [];
	const placeMembers = (members: readonly GraphVisualNodeDTO[], depth: number) => {
		// Direct members at this depth, and the next-level groups, each placed at its earliest member.
		const items: { rank: number; node?: GraphVisualNodeDTO; region?: ChartGroupRegion; members?: GraphVisualNodeDTO[] }[] = [];
		const byRegion = new Map<string, { region: ChartGroupRegion; members: GraphVisualNodeDTO[] }>();
		for (const node of members) {
			const region = chains.get(node.graph_node_id)?.[depth];
			if (!region) items.push({ rank: rank(node.graph_node_id), node });
			else {
				const entry = byRegion.get(region.region_id) ?? { region, members: [] as GraphVisualNodeDTO[] };
				entry.members.push(node);
				byRegion.set(region.region_id, entry);
			}
		}
		for (const entry of byRegion.values()) items.push({ rank: Math.min(...entry.members.map(node => rank(node.graph_node_id))), region: entry.region, members: entry.members });
		items.sort((a, b) => a.rank - b.rank);
		for (const item of items) {
			if (item.node) out.push({ node: item.node, chain: chains.get(item.node.graph_node_id) ?? [] });
			else if (item.members) placeMembers(item.members, depth + 1);
		}
	};
	placeMembers(graphNodes, 0);
	return out;
}

function findBucketIndex(boundaries: readonly number[], at: number, visitNo: number): number {
	if (boundaries.length <= 1) return 0;
	let low = 0;
	let high = boundaries.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (boundaries[mid]! <= at) low = mid;
		else high = mid - 1;
	}
	// If multiple rounds/visits share the exact same millisecond start timestamp,
	// disambiguate using the segment's visit ordinal within that equal-timestamp run.
	const matchedAt = boundaries[low]!;
	let firstEqual = low;
	while (firstEqual > 0 && boundaries[firstEqual - 1] === matchedAt) firstEqual -= 1;
	if (firstEqual < low) {
		const span = low - firstEqual;
		return firstEqual + Math.max(0, Math.min(span, visitNo - 1 - firstEqual));
	}
	return low;
}

function mergedIntervalDurationMs(intervals: readonly { start: number; end: number }[]): number {
	if (intervals.length === 0) return 0;
	const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
	let total = 0;
	let curStart = sorted[0]!.start;
	let curEnd = sorted[0]!.end;
	for (let i = 1; i < sorted.length; i += 1) {
		const next = sorted[i]!;
		if (next.start <= curEnd) {
			if (next.end > curEnd) curEnd = next.end;
		} else {
			total += Math.max(0, curEnd - curStart);
			curStart = next.start;
			curEnd = next.end;
		}
	}
	total += Math.max(0, curEnd - curStart);
	return total;
}

export function buildFlowRunChart(flowRun: FlowRunPageDTO, now: number): FlowRunChartModel {
	const terminal = isTerminalFlowRunStatus(flowRun.flow_status);
	const visits = flowRun.presentation?.visits ?? [];
	const regions = buildChartRegions(flowRun);
	const blockedSince = new Map((flowRun.presentation?.blocked_ai_nodes ?? []).flatMap(blocked => {
		if (blocked.reason === "interrupting") return [];
		const since = time(blocked.since);
		return since === undefined ? [] : [[blocked.node_run_id, since] as const];
	}));
	const byNode = new Map<string, FlowRunNodeVisitDTO[]>();
	for (const visit of visits) {
		let list = byNode.get(visit.graph_node_id);
		if (!list) {
			list = [];
			byNode.set(visit.graph_node_id, list);
		}
		list.push(visit);
	}
	// Progress lists no visits for Start and End; their NodeRuns still say when they ran.
	const runsByNodeId = new Map<string, NonNullable<FlowRunPageDTO["nodes"]>[number][]>();
	for (const run of flowRun.nodes ?? []) {
		if (!run.started_at && !run.terminal_at) continue;
		let list = runsByNodeId.get(run.graph_node_id);
		if (!list) {
			list = [];
			runsByNodeId.set(run.graph_node_id, list);
		}
		list.push(run);
	}
	for (const graphNode of flowRun.graph?.nodes ?? []) {
		if (byNode.has(graphNode.graph_node_id)) continue;
		const runs = runsByNodeId.get(graphNode.graph_node_id);
		if (!runs?.length) continue;
		byNode.set(graphNode.graph_node_id, runs.map((run, index) => ({
			visit_id: `run:${run.node_run_id}`,
			graph_node_id: run.graph_node_id,
			visit_no: index + 1,
			label: graphNode.label,
			node_kind: graphNode.node_kind,
			status: run.status,
			execution_state: run.execution_state,
			started_at: run.started_at,
			ended_at: run.terminal_at,
			summary: "",
			attempts: [{ ...run, cause: "arrival", summary: "", symbol: nodeRunSymbol(run), detail_line: "" }],
		})));
	}
	// Loop rounds start at each visit of the loop's first node; subgraph visits start at SubgraphEnter.
	const roundStarts = new Map<string, number[]>();
	for (const region of regions) {
		const anchorId = region.groupKind === "loop" ? region.first_node_id : region.enterNodeId;
		if (!anchorId) continue;
		const starts = (byNode.get(anchorId) ?? [])
			.map(visit => time(visit.started_at) ?? time(visit.attempts[0]?.created_at))
			.filter((at): at is number => at !== undefined)
			.sort((a, b) => a - b);
		roundStarts.set(region.region_id, starts);
	}
	const roundAt = (chain: readonly ChartGroupRegion[], at: number, visitNo: number): number | undefined => {
		const loop = [...chain].reverse().find(region => region.groupKind === "loop" && roundStarts.has(region.region_id));
		const starts = loop ? roundStarts.get(loop.region_id) ?? [] : [];
		if (!starts.length) return undefined;
		return findBucketIndex(starts, at, visitNo) + 1;
	};
	const rows: ChartRow[] = [];
	let openChain: ChartGroupRegion[] = [];
	const groupRows = new Map<string, ChartGroupRow>();
	const descendantNodesByGroupId = new Map<string, ChartNodeRow[]>();
	for (const { node, chain } of orderedNodes(flowRun, regions)) {
		let shared = 0;
		while (shared < chain.length && shared < openChain.length && chain[shared]!.region_id === openChain[shared]!.region_id) shared += 1;
		for (let depth = shared; depth < chain.length; depth += 1) {
			const region = chain[depth]!;
			const rounds = roundStarts.get(region.region_id) ?? [];
			const label = region.groupKind === "loop"
				? `↻ ${region.title}${rounds.length > 1 ? ` · ${rounds.length} rounds` : ""}`
				: region.groupKind === "subgraph"
					? `⊞ ${region.title}${rounds.length > 1 ? ` · ${rounds.length} visits` : ""}`
					: `∥ ${region.title}`;
			const ancestorGroupIds = chain.slice(0, depth).map((parent) => parent.region_id);
			const group: ChartGroupRow = {
				type: "group",
				key: `group:${region.region_id}:${rows.length}`,
				groupId: region.region_id,
				groupKind: region.groupKind,
				region,
				depth,
				ancestorGroupIds,
				label,
				rounds,
				childNodeCount: 0,
				hasIssue: false,
				hasActive: false,
				rollupSegments: [],
			};
			groupRows.set(region.region_id, group);
			rows.push(group);
		}
		openChain = chain;
		const nodeVisits = byNode.get(node.graph_node_id) ?? [];
		const segments = nodeVisits.flatMap(visit => visit.attempts.flatMap((attempt, index) => attemptSegments(visit, attempt, index, now, blockedSince.get(attempt.node_run_id))))
			// A key per piece of this row, even when a read repeats an attempt.
			.map((segment, index) => ({ ...segment, key: `${segment.key}#${index}`, round: roundAt(chain, segment.start, segment.visitNo) }));
		const teammateId = graphNodeTeammateId(node);
		const keptStep = nodeVisits.length ? undefined : flowRun.continued_from?.kept.find(step => step.graph_node_id === node.graph_node_id);
		const ancestorGroupIds = chain.map((parent) => parent.region_id);
		const nodeRowItem: ChartNodeRow = {
			type: "node",
			key: `node:${node.graph_node_id}`,
			node,
			depth: chain.length,
			ancestorGroupIds,
			segments,
			visits: nodeVisits.length,
			visitList: nodeVisits,
			totalMs: segments.reduce((sum, segment) => sum + segment.ms, 0),
			...(teammateId ? { teammateId: teammateId } : {}),
			...(keptStep && flowRun.continued_from ? { kept: { runIndex: flowRun.continued_from.run_index, flowRunId: keptStep.flow_run_id, nodeRunId: keptStep.node_run_id, attempt: keptStep.attempt } } : {}),
		};
		for (const groupId of ancestorGroupIds) {
			let list = descendantNodesByGroupId.get(groupId);
			if (!list) {
				list = [];
				descendantNodesByGroupId.set(groupId, list);
			}
			list.push(nodeRowItem);
		}
		rows.push(nodeRowItem);
	}
	const isOpenSegment = (segment: ChartSegment) =>
		!terminal && segment.end >= now - 1 && (segment.kind === "run" || segment.kind === "wait" || segment.kind === "pause");
	// A wait that has already been answered and closed is history (shown as an amber hotspot pip),
	// not an active "Waiting" state on a completed capsule.
	const rollupStatusKind = (segment: ChartSegment): ChartSegmentKind =>
		segment.kind === "wait" && !isOpenSegment(segment) ? "ok" : segment.kind;

	// Compute each group's active elapsed time, severity summary, and per-round/per-visit rollup capsules.
	for (const row of rows) {
		if (row.type !== "group") continue;
		const inside = descendantNodesByGroupId.get(row.groupId) ?? [];
		row.childNodeCount = inside.length;
		const taggedSegments: Array<{ row: ChartNodeRow; segment: ChartSegment }> = [];
		for (const other of inside) {
			for (const segment of other.segments) {
				taggedSegments.push({ row: other, segment });
			}
		}
		if (taggedSegments.length === 0) continue;
		for (const { segment } of taggedSegments) {
			const effectiveKind = rollupStatusKind(segment);
			row.worstKind = worseKind(row.worstKind, effectiveKind);
			if (effectiveKind === "fail" || effectiveKind === "wait" || effectiveKind === "rej") {
				row.hasIssue = true;
			}
			if (isOpenSegment(segment)) {
				row.hasActive = true;
			}
		}

		// Partition descendant segments into distinct round/visit rollup capsules so idle gaps
		// between outer rounds never smear into one misleading solid bar.
		const outerLoopRounds = [...row.ancestorGroupIds]
			.reverse()
			.map((id) => groupRows.get(id))
			.find((parent) => parent?.groupKind === "loop" && parent.rounds.length > 1)?.rounds;
		const boundaries = row.rounds.length > 1 ? row.rounds : outerLoopRounds ?? [];
		const buckets = new Map<number, Array<{ row: ChartNodeRow; segment: ChartSegment }>>();
		for (const item of taggedSegments) {
			const bucketIndex = findBucketIndex(boundaries, item.segment.start, item.segment.visitNo);
			let list = buckets.get(bucketIndex);
			if (!list) {
				list = [];
				buckets.set(bucketIndex, list);
			}
			list.push(item);
		}
		const orderedBuckets = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
		row.rollupSegments = orderedBuckets.map(([bucketIndex, items]) => {
			let segStart = Number.POSITIVE_INFINITY;
			let segEnd = Number.NEGATIVE_INFINITY;
			let realEnd = Number.NEGATIVE_INFINITY;
			let bucketKind: ChartSegmentKind = "ok";
			let worstItem = items[0]!;
			const hotspots: ChartRollupHotspot[] = [];
			for (const item of items) {
				const seg = item.segment;
				if (seg.start < segStart) segStart = seg.start;
				if (seg.end > segEnd) segEnd = seg.end;
				const segRealEnd = seg.start + seg.ms;
				if (segRealEnd > realEnd) realEnd = segRealEnd;
				const effectiveKind = rollupStatusKind(seg);
				if (SEGMENT_SEVERITY[effectiveKind] >= SEGMENT_SEVERITY[bucketKind]) {
					bucketKind = effectiveKind;
					worstItem = item;
				}
				if (seg.kind === "fail" || seg.kind === "rej" || seg.kind === "wait") {
					hotspots.push({ at: seg.start, kind: seg.kind });
				}
			}
			const detail =
				bucketKind === "fail" || bucketKind === "wait" || bucketKind === "rej"
					? `${worstItem.row.node.label}${worstItem.segment.detail ? `: ${worstItem.segment.detail}` : ""}`
					: undefined;
			return {
				key: `${row.key}:rollup:${bucketIndex}`,
				start: segStart,
				end: Math.max(segEnd, segStart + 1),
				ms: Math.max(0, realEnd - segStart),
				kind: bucketKind,
				...(orderedBuckets.length > 1 ? { round: bucketIndex + 1 } : {}),
				stepCount: items.length,
				hotspots,
				...(detail ? { detail } : {}),
			};
		});
		// Group duration sums active merged rollup intervals rather than wall-clock idle gaps between rounds.
		row.totalMs = mergedIntervalDurationMs(
			row.rollupSegments.map((seg) => ({ start: seg.start, end: seg.start + seg.ms })),
		);
	}
	const all = rows.flatMap(row => row.type === "node" ? row.segments : []);
	const flowRunStart = time(flowRun.started_at) ?? time(flowRun.created_at) ?? now;
	const flowRunEnd = time(flowRun.terminal_at) ?? (terminal ? Math.max(flowRunStart, ...all.map(segment => segment.start + segment.ms)) : now);
	const moments = [...new Set([flowRunStart, ...all.flatMap(segment => [segment.start, segment.end])])].sort((a, b) => a - b);
	const nodeRows = rows.filter((row): row is ChartNodeRow => row.type === "node");
	// A paused/reopened questionnaire has no room. Reuse the open wait that the step details
	// call "Waiting for you"; answered waits and ended attempts are history, not current questions.
	const waitingAttempts = terminal ? [] : nodeRows.flatMap(row => row.visitList.flatMap(visit => {
		const attempt = visit.attempts.at(-1);
		if (!attempt || attempt.terminal_at) return [];
		const lastPiece = row.segments.filter(segment => segment.visitId === visit.visit_id && segment.nodeRunId === attempt.node_run_id).at(-1);
		return lastPiece?.kind === "wait" ? [attempt.node_run_id] : [];
	}));
	// The slowest step is the longest piece of work; time spent waiting for the user is not slowness.
	const slowest = nodeRows.flatMap(row => row.segments.filter(segment => segment.kind !== "wait").map(segment => ({ label: row.node.label, ms: segment.ms }))).sort((a, b) => b.ms - a.ms)[0];
	return {
		rows,
		start: flowRunStart,
		end: Math.max(flowRunEnd, moments.at(-1) ?? flowRunStart),
		moments,
		summary: {
			durationMs: Math.max(0, flowRunEnd - flowRunStart),
			visits: visits.length,
			failed: all.filter(segment => segment.kind === "fail").length,
			// Count the page's attention lists and open questionnaire waits once per NodeRun.
			questions: new Set([
				...(flowRun.presentation?.input_requests ?? []).filter(input => input.status === "pending" && input.asked_by.kind === "input_node").map(input => input.node_run_id),
				...(flowRun.presentation?.blocked_ai_nodes ?? []).map(room => room.node_run_id),
				...waitingAttempts,
			]).size,
			...(slowest && slowest.ms > 0 ? { slowest } : {}),
		},
	};
}

/** Smart default: keep small graphs fully open; fold deep healthy subgraphs (depth >= 2) while leaving running/waiting/failed paths open. */
export function defaultCollapsedGroupIds(chart: FlowRunChartModel): Set<string> {
	const nodeCount = chart.rows.filter((row) => row.type === "node").length;
	if (nodeCount <= 15) return new Set();
	const collapsed = new Set<string>();
	for (const row of chart.rows) {
		if (row.type !== "group") continue;
		if (row.groupKind === "subgraph" && row.depth >= 2 && !row.hasIssue && !row.hasActive) {
			collapsed.add(row.groupId);
		}
	}
	return collapsed;
}

/** Collapse every group that has no failures, waits, or guard rejections, leaving only issue paths expanded. */
export function errorAndWaitCollapsedGroupIds(chart: FlowRunChartModel): Set<string> {
	const collapsed = new Set<string>();
	for (const row of chart.rows) {
		if (row.type !== "group") continue;
		if (!row.hasIssue) collapsed.add(row.groupId);
	}
	return collapsed;
}

/** Filter rows to only those not hidden under any collapsed ancestor group. */
export function visibleChartRows(
	chart: FlowRunChartModel,
	collapsedGroupIds: ReadonlySet<string>,
): ChartRow[] {
	if (collapsedGroupIds.size === 0) return chart.rows;
	return chart.rows.filter(
		(row) => !row.ancestorGroupIds.some((id) => collapsedGroupIds.has(id)),
	);
}

/** Which step is shown in the detail area under the chart: one attempt of one visit. */
export type ChartSelection = { visitId: string; nodeRunId: string };

/** Every piece of work in time order (ties keep the rows' order), for stepping through the Run. */
function segmentsInOrder(chart: FlowRunChartModel): { row: ChartNodeRow; segment: ChartSegment }[] {
	const items = chart.rows.flatMap((row, rowIndex) => row.type === "node" ? row.segments.map(segment => ({ row, segment, rowIndex })) : []);
	items.sort((a, b) => a.segment.start - b.segment.start || a.rowIndex - b.rowIndex);
	return items.map(({ row, segment }) => ({ row, segment }));
}

/**
 * Work happening now: per row, an open piece that is running, waiting for the user or paused.
 * Newest first, so the first one is the step most recently started.
 */
export function currentSegments(chart: FlowRunChartModel, now: number, terminal: boolean): { row: ChartNodeRow; segment: ChartSegment }[] {
	if (terminal) return [];
	const out: { row: ChartNodeRow; segment: ChartSegment }[] = [];
	for (const row of chart.rows) {
		if (row.type !== "node") continue;
		// The newest open piece of the row, whatever order its visits are listed in.
		const open = row.segments.filter(segment => segment.end >= now - 1 && (segment.kind === "run" || segment.kind === "wait" || segment.kind === "pause"));
		const newest = open.sort((a, b) => b.start - a.start)[0];
		if (newest) out.push({ row, segment: newest });
	}
	return out.sort((a, b) => b.segment.start - a.segment.start);
}

/**
 * The step to show when the user has not picked one: a question for the user first; then the newest
 * running step; when the Run ended by failing or being stopped, the step that ended it; nothing for
 * a Run that succeeded (the detail area then only says how to pick a step).
 */
export function defaultChartSelection(chart: FlowRunChartModel, flowRunStatus: string, now: number): ChartSelection | undefined {
	const terminal = isTerminalFlowRunStatus(flowRunStatus);
	const current = currentSegments(chart, now, terminal);
	const pick = current.find(item => item.segment.kind === "wait") ?? current[0];
	if (pick) return { visitId: pick.segment.visitId, nodeRunId: pick.segment.nodeRunId };
	if (flowRunStatus === "succeeded" || !terminal) return undefined;
	const ended = segmentsInOrder(chart).filter(item => item.segment.kind === "fail" || item.segment.kind === "stop").at(-1);
	return ended ? { visitId: ended.segment.visitId, nodeRunId: ended.segment.nodeRunId } : undefined;
}

/**
 * Keyboard movement from the selected piece: ←/→ along its row, ↑/↓ to the nearest piece in time on
 * the row above or below, [ and ] through the whole Run in time order, Home/End to its first or last.
 */
export function moveChartSelection(chart: FlowRunChartModel, from: ChartSelection | undefined, key: string): ChartSelection | undefined {
	const ordered = segmentsInOrder(chart);
	if (!ordered.length) return undefined;
	const pick = (item: { segment: ChartSegment } | undefined) => item ? { visitId: item.segment.visitId, nodeRunId: item.segment.nodeRunId } : from;
	if (key === "Home") return pick(ordered[0]);
	if (key === "End") return pick(ordered.at(-1));
	const at = from ? ordered.findIndex(item => item.segment.nodeRunId === from.nodeRunId && item.segment.visitId === from.visitId) : -1;
	if (at < 0) return pick(ordered[0]);
	const here = ordered[at]!;
	if (key === "[") return pick(ordered[Math.max(0, at - 1)]);
	if (key === "]") return pick(ordered[Math.min(ordered.length - 1, at + 1)]);
	if (key === "ArrowLeft" || key === "ArrowRight") {
		// Pieces of one attempt count as one step.
		const steps = here.row.segments.filter((segment, index, all) => all.findIndex(other => other.nodeRunId === segment.nodeRunId) === index);
		const i = steps.findIndex(segment => segment.nodeRunId === here.segment.nodeRunId);
		return pick({ segment: steps[key === "ArrowLeft" ? Math.max(0, i - 1) : Math.min(steps.length - 1, i + 1)]! });
	}
	if (key === "ArrowUp" || key === "ArrowDown") {
		const rows = chart.rows.filter((row): row is ChartNodeRow => row.type === "node" && row.segments.length > 0);
		const r = rows.indexOf(here.row);
		for (let next = r + (key === "ArrowUp" ? -1 : 1); next >= 0 && next < rows.length; next += key === "ArrowUp" ? -1 : 1) {
			const nearest = [...rows[next]!.segments].sort((a, b) => Math.abs(a.start - here.segment.start) - Math.abs(b.start - here.segment.start))[0];
			if (nearest) return pick({ segment: nearest });
		}
		return from;
	}
	return from;
}

/** Pixels per piece: at least `minInterval`, with extra width distributed logarithmically by `log1p(seconds)`. */
export const CHART_MIN_INTERVAL_PX = 12;
const NATURAL_PX_PER_LOG = 8;

export type ChartScale = {
	/** Content width in pixels (never less than every piece at its minimum). */
	width: number;
	x: (at: number) => number;
	/** The moment at a pixel, for the ruler. */
	at: (x: number) => number;
};

export function chartScale(moments: readonly number[], width: number, minInterval = CHART_MIN_INTERVAL_PX): ChartScale {
	const points = moments.length ? [...moments] : [0];
	if (points.length === 1) points.push(points[0]! + 1000);
	const gaps = points.slice(1).map((value, index) => Math.max(0, value - points[index]!) / 1000);
	const weights = gaps.map(seconds => Math.log1p(seconds));
	const minWeight = Math.min(...weights);
	const sumWeights = weights.reduce((sum, weight) => sum + weight, 0);
	// Every interval starts at its natural readable width (at least minInterval, growing smoothly with log1p(seconds)).
	// When the run is shorter than the viewport, leftover pixels expand intervals proportionally to log1p(seconds);
	// when crowded, longer intervals still keep visibly more room instead of collapsing to minInterval.
	const natural = weights.map(weight => minInterval + (weight - minWeight) * NATURAL_PX_PER_LOG);
	const naturalTotal = natural.reduce((sum, piece) => sum + piece, 0);
	const intervalWidths = naturalTotal >= width
		? natural
		: sumWeights > 0
			? natural.map((piece, index) => piece + (width - naturalTotal) * (weights[index]! / sumWeights))
			: natural.map(piece => piece + (width - naturalTotal) / gaps.length);
	const offsets = [0];
	for (const piece of intervalWidths) offsets.push(offsets.at(-1)! + piece);
	const total = offsets.at(-1)!;
	const index = (at: number) => {
		let lowIndex = 0;
		let highIndex = points.length - 1;
		while (lowIndex < highIndex) {
			const middle = (lowIndex + highIndex + 1) >> 1;
			if (points[middle]! <= at) lowIndex = middle;
			else highIndex = middle - 1;
		}
		return lowIndex;
	};
	return {
		width: total,
		x: (at: number) => {
			if (at <= points[0]!) return 0;
			if (at >= points.at(-1)!) return total;
			const i = index(at);
			const span = points[i + 1]! - points[i]!;
			return offsets[i]! + (span > 0 ? (at - points[i]!) / span : 0) * intervalWidths[i]!;
		},
		at: (x: number) => {
			if (x <= 0) return points[0]!;
			if (x >= total) return points.at(-1)!;
			let i = 0;
			while (i < intervalWidths.length - 1 && offsets[i + 1]! <= x) i += 1;
			return points[i]! + ((x - offsets[i]!) / (intervalWidths[i]! || 1)) * (points[i + 1]! - points[i]!);
		},
	};
}

/** A duration in the product's short form: `400ms`, `9.6s`, `1m 32s`, `5h 23m 53s`. */
export function chartDuration(ms: number): string {
	const duration = Math.max(0, Math.round(ms));
	if (duration < 1000) return duration === 0 ? "0s" : `${duration}ms`;
	if (duration < 60_000) return `${(duration / 1000).toFixed(duration >= 10_000 ? 0 : 1)}s`;
	const total = Math.round(duration / 1000);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	return [hours ? `${hours}h` : "", minutes || hours ? `${minutes}m` : "", `${seconds}s`].filter(Boolean).join(" ");
}

/** A ruler label: time since the Run started, rounded to whole seconds after the first ten. */
export function chartRulerLabel(ms: number): string {
	if (ms < 1000) return "0s";
	return chartDuration(ms < 10_000 ? Math.round(ms / 100) * 100 : Math.round(ms / 1000) * 1000);
}
