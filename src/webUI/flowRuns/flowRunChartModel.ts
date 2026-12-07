import { graphNodeTeammateId } from "../../graphCanvas/nodePresentation";
import { isTerminalFlowRunStatus } from "../components/statusText";
import type { FlowRunNodeAttemptDTO, FlowRunNodeVisitDTO, FlowRunPageDTO } from "../../server";
import type { GraphRegionDTO, GraphVisualNodeDTO } from "../../graphCanvas";

/**
 * The FlowRun time-bar chart: one row per Graph node in canvas order, grouped
 * under its loops and parallel branches; one bar segment per attempt (or per part of an attempt,
 * when it waited for the user). Bar lengths are not proportional to time: every interval between
 * two consecutive moments gets max(minimum, k · seconds^0.7) pixels, so short steps stay visible,
 * long ones are shortened, and bars that start together still line up.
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

export type ChartNodeRow = {
	type: "node";
	key: string;
	node: GraphVisualNodeDTO;
	depth: number;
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
	region: GraphRegionDTO;
	depth: number;
	label: string;
	/** Loop rounds: when each started, counted at the loop's first node. */
	rounds: number[];
	totalMs?: number;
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

/** The regions a node sits in, outermost first; a parallel section shows only through its branches. */
function regionChain(nodeId: string, regions: readonly GraphRegionDTO[]): GraphRegionDTO[] {
	return regions
		.filter(region => region.kind !== "parallel" && region.node_ids.includes(nodeId))
		.sort((a, b) => a.depth - b.depth || b.node_ids.length - a.node_ids.length);
}

/**
 * Rows in canvas order (top to bottom, then left to right), keeping each loop and branch together:
 * a region's nodes and inner regions are listed as one block where its first member sits.
 */
function orderedNodes(flowRun: FlowRunPageDTO): { node: GraphVisualNodeDTO; chain: GraphRegionDTO[] }[] {
	const place = new Map((flowRun.graph?.layout?.nodes ?? []).map(node => [node.graph_node_id, node]));
	const rank = (id: string) => {
		const at = place.get(id);
		return (at?.y ?? 0) * 100_000 + (at?.x ?? 0);
	};
	const regions = (flowRun.graph?.regions ?? []).filter(region => region.kind !== "parallel");
	const graphNodes = flowRun.graph?.nodes ?? [];
	const chains = new Map(graphNodes.map(node => [node.graph_node_id, regionChain(node.graph_node_id, regions)]));
	const out: { node: GraphVisualNodeDTO; chain: GraphRegionDTO[] }[] = [];
	const placeMembers = (members: readonly GraphVisualNodeDTO[], depth: number) => {
		// Direct members at this depth, and the next-level regions, each placed at its earliest member.
		const items: { rank: number; node?: GraphVisualNodeDTO; region?: GraphRegionDTO; members?: GraphVisualNodeDTO[] }[] = [];
		const byRegion = new Map<string, { region: GraphRegionDTO; members: GraphVisualNodeDTO[] }>();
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

export function buildFlowRunChart(flowRun: FlowRunPageDTO, now: number): FlowRunChartModel {
	const visits = flowRun.presentation?.visits ?? [];
	const regions = flowRun.graph?.regions ?? [];
	const blockedSince = new Map((flowRun.presentation?.blocked_ai_nodes ?? []).flatMap(blocked => {
		if (blocked.reason === "interrupting") return [];
		const since = time(blocked.since);
		return since === undefined ? [] : [[blocked.node_run_id, since] as const];
	}));
	const byNode = new Map<string, FlowRunNodeVisitDTO[]>();
	for (const visit of visits) byNode.set(visit.graph_node_id, [...byNode.get(visit.graph_node_id) ?? [], visit]);
	// Progress lists no visits for Start and End; their NodeRuns still say when they ran.
	for (const graphNode of flowRun.graph?.nodes ?? []) {
		if (byNode.has(graphNode.graph_node_id)) continue;
		const runs = (flowRun.nodes ?? []).filter(run => run.graph_node_id === graphNode.graph_node_id && (run.started_at || run.terminal_at));
		if (!runs.length) continue;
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
	// Loop rounds start at each visit of the loop's first node.
	const roundStarts = new Map<string, number[]>();
	for (const region of regions) {
		if (region.kind !== "loop" || !region.first_node_id) continue;
		const starts = (byNode.get(region.first_node_id) ?? []).map(visit => time(visit.started_at) ?? time(visit.attempts[0]?.created_at)).filter((at): at is number => at !== undefined).sort((a, b) => a - b);
		roundStarts.set(region.region_id, starts);
	}
	const roundAt = (chain: readonly GraphRegionDTO[], at: number): number | undefined => {
		const loop = [...chain].reverse().find(region => region.kind === "loop" && roundStarts.has(region.region_id));
		const starts = loop ? roundStarts.get(loop.region_id) ?? [] : [];
		if (!starts.length) return undefined;
		let round = 0;
		for (const start of starts) if (start <= at) round += 1;
		return Math.max(1, round);
	};
	const rows: ChartRow[] = [];
	let openChain: GraphRegionDTO[] = [];
	const groupRows = new Map<string, ChartGroupRow>();
	for (const { node, chain } of orderedNodes(flowRun)) {
		let shared = 0;
		while (shared < chain.length && shared < openChain.length && chain[shared]!.region_id === openChain[shared]!.region_id) shared += 1;
		for (let depth = shared; depth < chain.length; depth += 1) {
			const region = chain[depth]!;
			const rounds = roundStarts.get(region.region_id) ?? [];
			const label = region.kind === "loop"
				? `↻ ${region.title}${rounds.length > 1 ? ` · ${rounds.length} rounds` : ""}`
				: `∥ ${region.title}`;
			const group: ChartGroupRow = { type: "group", key: `group:${region.region_id}:${rows.length}`, region, depth, label, rounds };
			groupRows.set(region.region_id, group);
			rows.push(group);
		}
		openChain = chain;
		const nodeVisits = byNode.get(node.graph_node_id) ?? [];
		const segments = nodeVisits.flatMap(visit => visit.attempts.flatMap((attempt, index) => attemptSegments(visit, attempt, index, now, blockedSince.get(attempt.node_run_id))))
			// A key per piece of this row, even when a read repeats an attempt.
			.map((segment, index) => ({ ...segment, key: `${segment.key}#${index}`, round: roundAt(chain, segment.start) }));
		const teammateId = graphNodeTeammateId(node);
		const keptStep = nodeVisits.length ? undefined : flowRun.continued_from?.kept.find(step => step.graph_node_id === node.graph_node_id);
		rows.push({
			type: "node",
			key: `node:${node.graph_node_id}`,
			node,
			depth: chain.length,
			segments,
			visits: nodeVisits.length,
			visitList: nodeVisits,
			totalMs: segments.reduce((sum, segment) => sum + segment.ms, 0),
			...(teammateId ? { teammateId: teammateId } : {}),
			...(keptStep && flowRun.continued_from ? { kept: { runIndex: flowRun.continued_from.run_index, flowRunId: keptStep.flow_run_id, nodeRunId: keptStep.node_run_id, attempt: keptStep.attempt } } : {}),
		});
	}
	// A loop's own time: from its first round's start to the last bar inside it.
	for (const row of rows) {
		if (row.type !== "group") continue;
		const inside = rows.filter((other): other is ChartNodeRow => other.type === "node" && row.region.node_ids.includes(other.node.graph_node_id));
		// Durations use the real end (start + ms); `end` is only where the bar stops on the chart.
		const ends = inside.flatMap(other => other.segments.map(segment => segment.start + segment.ms));
		const starts = inside.flatMap(other => other.segments.map(segment => segment.start));
		if (starts.length) row.totalMs = Math.max(...ends) - Math.min(...starts);
	}
	const all = rows.flatMap(row => row.type === "node" ? row.segments : []);
	const flowRunStart = time(flowRun.started_at) ?? time(flowRun.created_at) ?? now;
	const terminal = isTerminalFlowRunStatus(flowRun.flow_status);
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

/** Pixels per piece: at least `minInterval`, the rest shared as k · seconds^0.7 so the total is `width`. */
export const CHART_MIN_INTERVAL_PX = 12;
const EXPONENT = 0.7;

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
	const build = (k: number) => gaps.map(seconds => Math.max(minInterval, k * seconds ** EXPONENT));
	const floor = gaps.length * minInterval;
	const target = Math.max(width, floor);
	let low = 0;
	let high = 1;
	while (build(high).reduce((sum, piece) => sum + piece, 0) < target && high < 1e9) high *= 2;
	for (let step = 0; step < 50; step += 1) {
		const middle = (low + high) / 2;
		if (build(middle).reduce((sum, piece) => sum + piece, 0) > target) high = middle;
		else low = middle;
	}
	const intervalWidths = build(low);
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
