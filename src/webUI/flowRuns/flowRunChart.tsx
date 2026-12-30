import { isTerminalFlowRunStatus } from "../components/statusText";
import {
	AlertTriangle,
	ChevronDown,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	CircleHelp,
	LocateFixed,
	Maximize2,
	Minus,
	Plus,
	Radio,
} from "lucide-react";
import { type CSSProperties, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FlowRunPageDTO } from "../../server";
import {
	type ChartGroupRow,
	type ChartNodeRow,
	type ChartRollupSegment,
	type ChartSegment,
	type ChartSegmentKind,
	type ChartSelection,
	type FlowRunChartModel as FlowRunChartData,
	chartDuration,
	chartRulerLabel,
	chartScale,
	currentSegments,
	defaultCollapsedGroupIds,
	errorAndWaitCollapsedGroupIds,
	moveChartSelection,
	visibleChartRows,
} from "./flowRunChartModel";
import { IdentityAvatar } from "../identityAvatar";
import { NodeKindIcon } from "../graphs/nodeKindVisual";
import { formatRelativeTime, fullTimeText } from "../components/relativeTime";
import "./graph-run-chart.css";

const KIND_WORD: Record<ChartSegmentKind, string> = {
	ok: "Succeeded",
	rej: "Rejected by Guard",
	fail: "Failed",
	wait: "Waiting for your answer",
	stop: "Stopped",
	run: "Running",
	pause: "Paused",
	};

/** The few words that may sit inside a bar wide enough for them. */
const KIND_SHORT: Partial<Record<ChartSegmentKind, string>> = { rej: "Rejected", fail: "Failed", wait: "Waiting", stop: "Stopped", run: "Running", pause: "Paused" };

const MAX_ZOOM = 40;
const RULER_STEP_PX = 110;

/** Which bar the tip is for; its data is looked up on every render so live durations keep counting. */
type Tip =
	| { kind: "node"; segmentKey: string; rowKey: string; x: number; y: number }
	| { kind: "rollup"; rollupKey: string; groupId: string; x: number; y: number };

/**
 * FlowRun time bars (docs/webui-layout-and-interaction.md, FlowRun): what ran when, what ran in
 * parallel, where it waited, failed or was sent back. The chart shows bars only; each bar's story is
  * in its hover tip; clicking a bar (or moving with the arrow keys) selects that step, and the
  * detail area under the chart shows it.
  * Long runs zoom and pan like Chrome's Performance panel: Ctrl/⌘ + wheel zooms at the pointer,
  * Shift + wheel or dragging pans, W/S/A/D from the keyboard, and the overview strip shows where the
  * view is. Follow keeps the newest work in view and the detail area on it, until the user pans,
  * zooms or picks another step.
  */
 export function FlowRunChart(props: {
 	flow: FlowRunPageDTO;
 	chart: FlowRunChartData;
 	now: number;
 	selection?: ChartSelection;
 	onSelect: (selection: ChartSelection | undefined) => void;
 	follow: boolean;
 	onFollowChange: (follow: boolean) => void;
 	onOpenKept?: (flowRunId: string) => void;
 }) {
 	const chart = props.chart;
	const helpId = useId();
	const frame = useRef<HTMLDivElement>(null);
	const [trackWidth, setTrackWidth] = useState(0);
	const [view, setView] = useState({ zoom: 1, offset: 0 });
	const [tip, setTip] = useState<Tip>();
	const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() =>
		defaultCollapsedGroupIds(chart),
	);
	const lastFlowRunIdRef = useRef(props.flow.flow_run_id);
	useEffect(() => {
		if (lastFlowRunIdRef.current === props.flow.flow_run_id) return;
		lastFlowRunIdRef.current = props.flow.flow_run_id;
		setCollapsedGroups(defaultCollapsedGroupIds(chart));
	}, [props.flow.flow_run_id, chart]);
	const allGroupRows = useMemo(
		() => chart.rows.filter((row): row is ChartGroupRow => row.type === "group"),
		[chart.rows],
	);
	const hasGroups = allGroupRows.length > 0;
	const hasIssueGroups = allGroupRows.some((group) => group.hasIssue);
	const allGroupsCollapsed =
		hasGroups && allGroupRows.every((group) => collapsedGroups.has(group.groupId));
	const toggleGroupCollapse = useCallback((groupId: string) => {
		setTip(undefined);
		setCollapsedGroups((current) => {
			const next = new Set(current);
			if (next.has(groupId)) next.delete(groupId);
			else next.add(groupId);
			return next;
		});
	}, []);
	const toggleCollapseAll = useCallback(() => {
		setTip(undefined);
		setCollapsedGroups(
			allGroupsCollapsed ? new Set() : new Set(allGroupRows.map((group) => group.groupId)),
		);
	}, [allGroupsCollapsed, allGroupRows]);
	const focusErrorsAndWaits = useCallback(() => {
		setTip(undefined);
		setCollapsedGroups(errorAndWaitCollapsedGroupIds(chart));
	}, [chart]);
	const displayedRows = useMemo(
		() => visibleChartRows(chart, collapsedGroups),
		[chart, collapsedGroups],
	);
	const visibleChart = useMemo<FlowRunChartData>(
		() => ({ ...chart, rows: displayedRows }),
		[chart, displayedRows],
	);
	useLayoutEffect(() => {
		const element = frame.current?.querySelector<HTMLElement>(".flow-chart-ruler");
		if (!element) return;
		const measure = () => setTrackWidth(element.clientWidth);
		measure();
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
		observer?.observe(element);
		return () => observer?.disconnect();
	}, []);
	// Zoom 1 is the readable layout: every piece at least 12px, so a long Run is wider than the view
	// and scrolls. Zooming scales that layout as a whole; zooming out goes down to the whole Run in view.
	const base = useMemo(() => chartScale(chart.moments, Math.max(1, trackWidth)), [chart.moments, trackWidth]);
	const minZoom = trackWidth > 0 ? Math.min(1, trackWidth / base.width) : 1;
	const zoom = Math.min(MAX_ZOOM, Math.max(minZoom, view.zoom));
	const scale = useMemo(() => ({ width: base.width * zoom, x: (at: number) => base.x(at) * zoom, at: (px: number) => base.at(px / zoom) }), [base, zoom]);
	const maxOffset = Math.max(0, scale.width - trackWidth);
	const offset = Math.min(Math.max(0, view.offset), maxOffset);
	const x = (at: number) => scale.x(at) - offset;
	const zoomAt = useCallback((factor: number, anchor: number) => {
		setView(current => {
			const from = Math.min(MAX_ZOOM, Math.max(minZoom, current.zoom));
			const next = Math.min(MAX_ZOOM, Math.max(minZoom, from * factor));
			// Anchor on what is visible: the stored offset may lie past the end after zooming out.
			const shown = Math.min(Math.max(0, current.offset), Math.max(0, base.width * from - trackWidth));
			const moment = base.at((shown + anchor) / from);
			return { zoom: next, offset: Math.min(Math.max(0, base.x(moment) * next - anchor), Math.max(0, base.width * next - trackWidth)) };
		});
	}, [base, minZoom, trackWidth]);
	const stopFollowing = () => { if (props.follow) props.onFollowChange(false); };
	const fitAll = () => { stopFollowing(); setView({ zoom: minZoom, offset: 0 }); };
	const pan = useCallback((dx: number) => setView(current => ({ ...current, offset: Math.min(Math.max(0, current.offset + dx), Math.max(0, scale.width - trackWidth)) })), [scale.width, trackWidth]);
	// Wheel handling needs a non-passive listener so Ctrl/⌘ + wheel zooms the chart, not the page.
	const wheel = useRef<(event: WheelEvent) => void>(() => undefined);
	wheel.current = (event: WheelEvent) => {
		if (event.ctrlKey || event.metaKey) {
			event.preventDefault();
			stopFollowing();
			zoomAt(event.deltaY < 0 ? 1.25 : 0.8, event.clientX - trackLeft());
		} else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
			if (scale.width > trackWidth) event.preventDefault();
			stopFollowing();
			pan(event.shiftKey ? event.deltaY || event.deltaX : event.deltaX);
		}
		setTip(undefined);
	};
	useLayoutEffect(() => {
		const element = frame.current;
		if (!element) return;
		const listener = (event: WheelEvent) => wheel.current(event);
		element.addEventListener("wheel", listener, { passive: false });
		return () => element.removeEventListener("wheel", listener);
	}, []);
	const trackLeft = () => frame.current?.querySelector<HTMLElement>(".flow-chart-ruler")?.getBoundingClientRect().left ?? 0;
	const drag = useRef<{ x: number; offset: number } | undefined>(undefined);
	const onPointerDown = (event: ReactPointerEvent) => {
		if (
			event.button !== 0 ||
			(event.target as HTMLElement).closest(".flow-chart-seg, .flow-chart-rollup, .flow-chart-group-toggle")
		)
			return;
		drag.current = { x: event.clientX, offset };
		stopFollowing();
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	};
	const onPointerMove = (event: ReactPointerEvent) => {
		if (!drag.current) return;
		const start = drag.current;
		setView(current => ({ ...current, offset: Math.min(Math.max(0, start.offset - (event.clientX - start.x)), maxOffset) }));
	};
	const onPointerUp = () => { drag.current = undefined; };
	const onKeyDown = (event: React.KeyboardEvent) => {
		if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "[", "]", "Home", "End"].includes(event.key)) {
			const next = moveChartSelection(visibleChart, props.selection, event.key);
			if (next) { stopFollowing(); props.onSelect(next); revealOnNext.current = true; }
			event.preventDefault();
			return;
		}
		if (event.key === "Escape") { if (props.selection) { stopFollowing(); props.onSelect(undefined); event.preventDefault(); } return; }
		const key = event.key.toLowerCase();
		if (key === "w") zoomAt(1.25, trackWidth / 2);
		else if (key === "s") zoomAt(0.8, trackWidth / 2);
		else if (key === "a") pan(-trackWidth / 6);
		else if (key === "d") pan(trackWidth / 6);
		else return;
		stopFollowing();
		event.preventDefault();
	};
	const terminalRun = Boolean(props.flow.terminal_at) || isTerminalFlowRunStatus(props.flow.flow_status);
	const current = useMemo(() => currentSegments(chart, props.now, terminalRun), [chart, props.now, terminalRun]);
	const [currentIndex, setCurrentIndex] = useState(0);
	// Follow: the newest moment stays in view as the Run grows.
	useLayoutEffect(() => {
		if (props.follow && !terminalRun && scale.width > trackWidth) setView(currentView => ({ ...currentView, offset: scale.width - trackWidth }));
	}, [props.follow, terminalRun, scale.width, trackWidth]);
	// A step picked from the keyboard or the Current button is brought into view, sideways and down.
	const revealOnNext = useRef(false);
	useEffect(() => {
		if (!revealOnNext.current || !props.selection) return;
		revealOnNext.current = false;
		const item = chart.rows.flatMap(row => row.type === "node" ? row.segments : []).find(segment => segment.nodeRunId === props.selection!.nodeRunId);
		if (item) {
			const left = scale.x(item.start);
			const right = scale.x(item.end);
			if (left < offset || right > offset + trackWidth) setView(currentView => ({ ...currentView, offset: Math.min(Math.max(0, left - trackWidth / 3), Math.max(0, scale.width - trackWidth)) }));
		}
		// Reveal only inside the row scroller. The page's user-selection handler brings the
		// details into view; scrolling a bar's ancestors here would pull the page back up.
		const body = frame.current?.querySelector<HTMLElement>(".flow-chart-body");
		const selected = body?.querySelector<HTMLElement>(".flow-chart-seg.selected");
		if (body && selected) {
			const rowBox = selected.getBoundingClientRect(), box = body.getBoundingClientRect();
			if (rowBox.top < box.top) body.scrollTop += rowBox.top - box.top;
			else if (rowBox.bottom > box.bottom) body.scrollTop += rowBox.bottom - box.bottom;
		}
	});
	const showCurrent = () => {
		if (!current.length) return;
		const item = current[currentIndex % current.length]!;
		setCurrentIndex(index => index + 1);
		if (item.row.ancestorGroupIds.some((id) => collapsedGroups.has(id))) {
			setTip(undefined);
			setCollapsedGroups((prev) => {
				const next = new Set(prev);
				for (const id of item.row.ancestorGroupIds) next.delete(id);
				return next;
			});
		}
		stopFollowing();
		props.onSelect({ visitId: item.segment.visitId, nodeRunId: item.segment.nodeRunId });
		revealOnNext.current = true;
	};
	// Ruler: elapsed time since the Run started, at roughly even pixel steps.
	const ticks: { left: number; label: string }[] = [];
	if (trackWidth > 0) {
		for (let left = 0; left <= trackWidth - 48; left += RULER_STEP_PX) {
			const label = chartRulerLabel(scale.at(offset + left) - chart.start);
			// Several short steps can share one moment: a label is written once.
			if (ticks.at(-1)?.label !== label) ticks.push({ left, label });
		}
	}
	const nodeRows = chart.rows.filter((row): row is ChartNodeRow => row.type === "node");
	const tipNodeRow = tip?.kind === "node" ? nodeRows.find(row => row.key === tip.rowKey) : undefined;
	const tipNodeSegment = tip?.kind === "node" ? tipNodeRow?.segments.find(segment => segment.key === tip.segmentKey) : undefined;
	const tipGroupRow = tip?.kind === "rollup" ? allGroupRows.find(row => row.groupId === tip.groupId) : undefined;
	const tipRollupSegment = tip?.kind === "rollup" ? tipGroupRow?.rollupSegments.find(segment => segment.key === tip.rollupKey) : undefined;
	const terminal = terminalRun;
	const summary = chart.summary;
	const windowLeft = scale.width > 0 ? offset / scale.width : 0;
	const windowWidth = scale.width > 0 ? Math.min(1, trackWidth / scale.width) : 1;
	const overviewDrag = useRef<{ x: number; left: number; width: number } | undefined>(undefined);
	const outerLoopByNodeId = useMemo(() => {
		const map = new Map<string, ChartGroupRow>();
		for (const other of allGroupRows) {
			if (other.region.kind !== "loop" || other.rounds.length <= 1) continue;
			for (const nodeId of other.region.node_ids) {
				if (!map.has(nodeId)) map.set(nodeId, other);
			}
		}
		return map;
	}, [allGroupRows]);
	const outerLoopFor = (row: ChartNodeRow) => outerLoopByNodeId.get(row.node.graph_node_id);
	return (
		<section className="flow-chart" aria-label="FlowRun timeline">
			<div className="flow-section-heading"><h3>Timeline</h3></div>
			<dl className="flow-chart-stats">
				<div><dt>duration</dt><dd>{chartDuration(summary.durationMs)}{terminal ? "" : "+"}</dd></div>
				<div><dt>node visits</dt><dd>{summary.visits}</dd></div>
				<div><dt>{summary.failed ? "failed" : null}</dt><dd className={summary.failed ? "flow-chart-failures" : "flow-chart-no-failures"}>{summary.failed || "No failures"}</dd></div>
				{summary.questions ? <div><dt>waiting for you</dt><dd>{summary.questions}</dd></div> : null}
				{summary.slowest ? <div><dt>slowest: <span className="flow-chart-slowest-name" title={summary.slowest.label}>{summary.slowest.label}</span></dt><dd>{chartDuration(summary.slowest.ms)}</dd></div> : null}
			</dl>
			<p className="flow-chart-lede">
				{`Started ${formatRelativeTime(props.flow.started_at ?? props.flow.created_at, props.now) ?? ""}${terminal ? ` and ran for ${chartDuration(summary.durationMs)}.` : `, running for ${chartDuration(summary.durationMs)}.`} ${summary.visits} node visit${summary.visits === 1 ? "" : "s"}, ${summary.failed ? `${summary.failed} failed` : "no failures"}, ${summary.questions ? `${summary.questions} question${summary.questions === 1 ? "" : "s"} for you` : "no questions for you"}.${summary.slowest ? ` The slowest step was “${summary.slowest.label}” at ${chartDuration(summary.slowest.ms)}.` : ""}`}
			</p>
			<div className="flow-chart-frame" ref={frame} tabIndex={0} onKeyDown={onKeyDown}
				aria-label="FlowRun timeline. Arrow keys move between steps, [ and ] step through the FlowRun in time order, Escape clears the selection, W/S/A/D zoom and pan."
				style={{ "--flow-chart-track": `${trackWidth}px` } as CSSProperties}>
				<div className="flow-chart-bar">
					<span className="flow-chart-help">
						<button type="button" className="flow-chart-btn" aria-label="Timeline help" aria-describedby={helpId} onKeyDown={event => event.stopPropagation()}><CircleHelp size={13} /> Timeline help</button>
						<span id={helpId} role="tooltip">Arrow keys move between steps · [ ] step in time order · Ctrl/⌘ + wheel zooms · Shift + wheel or drag pans</span>
					</span>
					{hasGroups ? (
						<button
							type="button"
							className="flow-chart-btn"
							onClick={toggleCollapseAll}
							title={allGroupsCollapsed ? "Expand all loops, branches, and subgraphs" : "Collapse all loops, branches, and subgraphs"}
						>
							{allGroupsCollapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
							{allGroupsCollapsed ? "Expand all" : "Collapse all"}
						</button>
					) : null}
					{hasGroups && hasIssueGroups ? (
						<button
							type="button"
							className="flow-chart-btn"
							onClick={focusErrorsAndWaits}
							title="Collapse healthy groups and keep only failures, waits, and guard rejections expanded"
						>
							<AlertTriangle size={12} /> Errors &amp; Waits
						</button>
					) : null}
					{current.length ? <button type="button" className="flow-chart-btn" onClick={showCurrent} title="Show the work happening now; press again for the next one">
						<LocateFixed size={13} /> Current{current.length > 1 ? ` (${current.length})` : ""}
					</button> : null}
					{!terminal ? <button type="button" className={`flow-chart-btn${props.follow ? " on" : ""}`} aria-pressed={props.follow}
						title="Keep the newest work in view and in the details below"
						onClick={() => props.onFollowChange(!props.follow)}><Radio size={13} /> Follow</button> : null}
					<button type="button" className="flow-chart-btn" aria-label="Zoom out" onClick={() => zoomAt(0.67, trackWidth / 2)} disabled={zoom <= minZoom}><Minus size={13} /></button>
					<button type="button" className="flow-chart-btn" aria-label="Zoom in" onClick={() => zoomAt(1.5, trackWidth / 2)} disabled={zoom >= MAX_ZOOM}><Plus size={13} /></button>
					<button type="button" className="flow-chart-btn" aria-label="Fit the whole FlowRun" onClick={fitAll} disabled={zoom <= minZoom && offset === 0}><Maximize2 size={12} /> Fit</button>
				</div>
				<div className="flow-chart-head">
					<div />
					<div className="flow-chart-overview"
						onPointerDown={event => {
							const box = event.currentTarget.getBoundingClientRect();
							const at = (event.clientX - box.left) / box.width;
							if (at < windowLeft || at > windowLeft + windowWidth) setView(current => ({ ...current, offset: Math.max(0, (at - windowWidth / 2) * scale.width) }));
							overviewDrag.current = { x: event.clientX, left: Math.max(0, Math.min(at - windowWidth / 2, 1 - windowWidth)), width: box.width };
							if (at >= windowLeft && at <= windowLeft + windowWidth) overviewDrag.current.left = windowLeft;
							event.currentTarget.setPointerCapture(event.pointerId);
						}}
						onPointerMove={event => {
							const start = overviewDrag.current;
							if (!start) return;
							const left = Math.min(Math.max(0, start.left + (event.clientX - start.x) / start.width), 1 - windowWidth);
							setView(current => ({ ...current, offset: left * scale.width }));
						}}
						onPointerUp={() => { overviewDrag.current = undefined; }}
						onDoubleClick={fitAll}>
						{nodeRows.map((row, index) => row.segments.map(segment => <i key={segment.key} className={`flow-chart-mini k-${segment.kind}`}
							style={{ left: `${(base.x(segment.start) / Math.max(1, base.width)) * 100}%`, width: `${Math.max(0.3, ((base.x(segment.end) - base.x(segment.start)) / Math.max(1, base.width)) * 100)}%`, top: `${(index / Math.max(1, nodeRows.length)) * 100}%` }} />))}
						{scale.width > trackWidth + 1 ? <span className="flow-chart-window" style={{ left: `${windowLeft * 100}%`, width: `${windowWidth * 100}%` }} /> : null}
					</div>
					<div />
				</div>
				<div className="flow-chart-head">
					<div className="flow-chart-colname">Node</div>
					<div className="flow-chart-ruler">
						{ticks.map(tick => <span key={tick.left} className="flow-chart-tick" style={{ left: tick.left }}>{tick.label}</span>)}
					</div>
					<div className="flow-chart-colname num">Duration</div>
				</div>
				<div className="flow-chart-body" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
					{displayedRows.map(row => {
						if (row.type === "group") {
							const isCollapsed = collapsedGroups.has(row.groupId);
							const labels = !isCollapsed && row.groupKind === "loop" && row.rounds.length > 1
								? row.rounds.map((at, index) => ({ at, index, left: x(at) }))
								: [];
							let lastLabelEnd = -Infinity;
							return <div
								key={row.key}
								className={`flow-chart-row flow-chart-group kind-${row.groupKind}${isCollapsed ? " collapsed" : ""}`}
								data-group-id={row.groupId}
								data-group-kind={row.groupKind}
								data-collapsed={isCollapsed ? "true" : "false"}
								style={{ "--depth": row.depth } as CSSProperties}
								onDoubleClick={() => toggleGroupCollapse(row.groupId)}
							>
								<div className="flow-chart-name" title={row.label}>
									<button
										type="button"
										className="flow-chart-group-toggle"
										aria-expanded={!isCollapsed}
										aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${row.label}`}
										onClick={() => toggleGroupCollapse(row.groupId)}
										onKeyDown={(event) => {
											if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
												event.stopPropagation();
												event.preventDefault();
												if (event.key === "ArrowLeft" && !isCollapsed) toggleGroupCollapse(row.groupId);
												else if (event.key === "ArrowRight" && isCollapsed) toggleGroupCollapse(row.groupId);
											}
										}}
									>
										{isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
									</button>
									<span className="flow-chart-group-label">{row.label}</span>
									{isCollapsed && row.worstKind && row.worstKind !== "ok" ? (
										<span className={`flow-chart-group-status k-${row.worstKind}`}>
											{KIND_SHORT[row.worstKind] ?? KIND_WORD[row.worstKind]}
										</span>
									) : null}
								</div>
								<div className="flow-chart-track">
									{isCollapsed ? (
										row.rollupSegments.map((seg) => {
											const left = x(seg.start);
											const width = Math.max(6, x(seg.end) - left);
											if (left > trackWidth + 4 || left + width < -4) return null;
											const shortStatus = KIND_SHORT[seg.kind];
											const capsuleText = seg.round
												? width >= 72 && shortStatus
													? `R${seg.round} · ${shortStatus}`
													: width >= 26
														? `R${seg.round}`
														: ""
												: width >= 54 && shortStatus
													? shortStatus
													: "";
											return (
												<button
													key={seg.key}
													type="button"
													className={`flow-chart-rollup k-${seg.kind}`}
													style={{ left, width }}
													tabIndex={-1}
													aria-label={`${row.label}${seg.round ? `, round ${seg.round}` : ""}: ${KIND_WORD[seg.kind]}, ${chartDuration(seg.ms)}. Click to expand.`}
													onClick={() => toggleGroupCollapse(row.groupId)}
													onMouseEnter={(event) => setTip({ kind: "rollup", rollupKey: seg.key, groupId: row.groupId, x: event.clientX, y: event.clientY })}
													onMouseMove={(event) => setTip({ kind: "rollup", rollupKey: seg.key, groupId: row.groupId, x: event.clientX, y: event.clientY })}
													onMouseLeave={() => setTip(undefined)}
												>
													{capsuleText ? <span className="flow-chart-rollup-text">{capsuleText}</span> : null}
													{seg.hotspots.map((spot, spotIdx) => {
														const spotPx = Math.max(1, Math.min(width - 3, x(spot.at) - left));
														return <i key={`${spot.at}:${spotIdx}`} className={`flow-chart-rollup-pip k-${spot.kind}`} style={{ left: spotPx }} />;
													})}
												</button>
											);
										})
									) : (
										<>
											{row.rollupSegments.map((seg) => {
												const left = x(seg.start);
												const width = Math.max(4, x(seg.end) - left);
												if (left > trackWidth + 4 || left + width < -4) return null;
												return <span key={seg.key} className={`flow-chart-group-span k-${seg.kind}`} style={{ left, width }} aria-hidden="true" />;
											})}
											{labels.map(label => {
												if (label.left < -40 || label.left > trackWidth) return null;
												// A label is written only where it fits whole: clear of the one before, and inside the track.
												// With its time when that fits, else just "Round N".
												const room = Math.min(trackWidth, labels[label.index + 1]?.left ?? Infinity) - 4 - label.left;
												const full = `Round ${label.index + 1} · ${formatRelativeTime(new Date(label.at).toISOString(), props.now) ?? ""}`;
												const fits = (text: string) => text.length * 6.6 + 14 <= room;
												const form = label.left < lastLabelEnd + 6 ? undefined : fits(full) ? "full" : fits(`Round ${label.index + 1}`) ? "short" : undefined;
												if (form) lastLabelEnd = label.left + (form === "full" ? full : `Round ${label.index + 1}`).length * 6.6 + 14;
												return <span key={label.index} className="flow-chart-round" style={{ left: Math.max(0, label.left) }}>
													{form === "full" ? <>Round {label.index + 1} · <time dateTime={new Date(label.at).toISOString()} title={fullTimeText(new Date(label.at).toISOString())}>{formatRelativeTime(new Date(label.at).toISOString(), props.now)}</time></>
														: form === "short" ? <span title={fullTimeText(new Date(label.at).toISOString())}>Round {label.index + 1}</span> : null}
												</span>;
											})}
										</>
									)}
								</div>
								<div className="flow-chart-num">
									{isCollapsed && row.childNodeCount > 0 ? `${row.childNodeCount} nodes${row.totalMs !== undefined ? ` · ${chartDuration(row.totalMs)}` : ""}` : row.totalMs !== undefined ? chartDuration(row.totalMs) : ""}
								</div>
							</div>;
						}
						const outer = outerLoopFor(row);
						const dividers = outer?.type === "group" ? outer.rounds.slice(1).map(at => x(at)).filter(left => left > 0 && left < trackWidth) : [];
						const live = current.find(item => item.row.key === row.key)?.segment.kind;
						return <div key={row.key} className={`flow-chart-row${row.visits ? "" : " not-run"}${row.kept ? " kept" : ""}`} style={{ "--depth": row.depth } as CSSProperties}>
							<div className="flow-chart-name" data-glow={live === "wait" ? "input" : live === "run" ? "running" : undefined}>
								<NodeKindIcon kind={row.node.node_kind} className="flow-chart-icon" />
								{row.teammateId ? <IdentityAvatar teammateId={row.teammateId} className="flow-chart-avatar" /> : null}
								<span className="flow-chart-label" title={row.node.label}>{row.node.label}</span>
							</div>
							<div className="flow-chart-track">
								{dividers.map(left => <i key={left} className="flow-chart-divider" style={{ left }} />)}
								{row.segments.map(segment => {
									const left = x(segment.start);
									const width = Math.max(2, x(segment.end) - left);
									if (left > trackWidth + 4 || left + width < -4) return null;
									const short = KIND_SHORT[segment.kind];
									const text = short && width >= 64 ? short : segment.round && width >= 20 && !short ? String(segment.round) : "";
									const selected = props.selection?.nodeRunId === segment.nodeRunId && props.selection.visitId === segment.visitId;
									return <button key={segment.key} type="button" className={`flow-chart-seg k-${segment.kind}${selected ? " selected" : ""}`} style={{ left, width }}
										tabIndex={-1}
										data-visit-id={segment.visitId}
										data-node-run-id={segment.nodeRunId}
										aria-pressed={selected}
										aria-label={`${row.node.label}${row.visits > 1 ? `, visit ${segment.visitNo}` : ""}: ${KIND_WORD[segment.kind]}, started ${fullTimeText(new Date(segment.start).toISOString())}, ${chartDuration(segment.ms)}`}
										onMouseEnter={event => setTip({ kind: "node", segmentKey: segment.key, rowKey: row.key, x: event.clientX, y: event.clientY })}
										onMouseMove={event => setTip({ kind: "node", segmentKey: segment.key, rowKey: row.key, x: event.clientX, y: event.clientY })}
										onMouseLeave={() => setTip(undefined)}
										onFocus={event => { const box = event.currentTarget.getBoundingClientRect(); setTip({ kind: "node", segmentKey: segment.key, rowKey: row.key, x: box.left, y: box.bottom }); }}
										onBlur={() => setTip(undefined)}
										onClick={() => { stopFollowing(); props.onSelect({ visitId: segment.visitId, nodeRunId: segment.nodeRunId }); frame.current?.focus({ preventScroll: true }); }}>
										{text ? <span className="flow-chart-seg-text">{text}</span> : null}
									</button>;
								})}
								{row.visits === 0 && row.kept ? <button type="button" className="flow-chart-kept" tabIndex={-1} onClick={() => props.onOpenKept?.(row.kept!.flowRunId)}
									title={`This FlowRun continued FlowRun ${row.kept.runIndex} and kept this step from it; open FlowRun ${row.kept.runIndex}`}>Kept from FlowRun {row.kept.runIndex}</button>
									: row.visits === 0 ? <span className="flow-chart-notrun">{terminal ? "Not run" : "Not started"}</span> : null}
							</div>
							<div className="flow-chart-num">{row.visits ? `${row.visits > 1 ? `${row.visits} visits · ` : ""}${chartDuration(row.totalMs)}${row.segments.some(segment => segment.end >= props.now - 1) && !terminal ? "+" : ""}` : ""}</div>
						</div>;
					})}
				</div>
				{/* Always takes its room, so the page below never jumps when the Run grows wider than the view. */}
				<div className="flow-chart-head" aria-hidden={scale.width > trackWidth + 1 ? undefined : true}>
					<div />
					<div className="flow-chart-scroll" style={scale.width > trackWidth + 1 ? undefined : { visibility: "hidden" }}><span className="flow-chart-thumb" style={{ left: `${windowLeft * 100}%`, width: `${windowWidth * 100}%` }} /></div>
					<div />
				</div>
			</div>
			{tip?.kind === "node" && tipNodeRow && tipNodeSegment ? createPortal(<ChartTip row={tipNodeRow} segment={tipNodeSegment} x={tip.x} y={tip.y} start={chart.start} now={props.now} />, document.body) : null}
			{tip?.kind === "rollup" && collapsedGroups.has(tip.groupId) && tipGroupRow && tipRollupSegment ? createPortal(<RollupTip row={tipGroupRow} segment={tipRollupSegment} x={tip.x} y={tip.y} start={chart.start} now={props.now} />, document.body) : null}
		</section>
	);
}

function clampTipPosition(x: number, y: number): { left: number; top: number } {
	const vw = typeof window === "undefined" ? 1200 : window.innerWidth;
	const vh = typeof window === "undefined" ? 800 : window.innerHeight;
	const left = Math.max(8, Math.min(x + 14, vw - 340));
	const top = y + 140 > vh ? Math.max(8, y - 120) : y + 18;
	return { left, top };
}

function RollupTip(props: { row: ChartGroupRow; segment: ChartRollupSegment; x: number; y: number; start: number; now: number }) {
	const { row, segment } = props;
	const pos = clampTipPosition(props.x, props.y);
	const rejCount = segment.hotspots.filter((h) => h.kind === "rej").length;
	const failCount = segment.hotspots.filter((h) => h.kind === "fail").length;
	return <div className="flow-chart-tip" role="tooltip" style={pos}>
		<div><b>{row.label}</b>{segment.round ? ` · Round ${segment.round}` : ""}</div>
		<div>{segment.stepCount} step{segment.stepCount === 1 ? "" : "s"} · {chartDuration(segment.start - props.start)} into the run · took {chartDuration(segment.ms)}</div>
		<div>
			<span className={`flow-chart-tip-kind k-${segment.kind}`}>{KIND_WORD[segment.kind]}</span>
			{rejCount ? ` · ${rejCount} guard reject${rejCount === 1 ? "" : "s"}` : ""}
			{failCount ? ` · ${failCount} failure${failCount === 1 ? "" : "s"}` : ""}
			{segment.detail ? `: ${segment.detail}` : ""}
		</div>
		<div className="flow-chart-tip-more">Click to expand group</div>
	</div>;
}

function ChartTip(props: { row: ChartNodeRow; segment: ChartSegment; x: number; y: number; start: number; now: number }) {
	const { segment, row } = props;
	const where = [
		segment.round ? `Round ${segment.round}` : row.visits > 1 ? `Visit ${segment.visitNo}` : "",
		segment.attempts > 1 ? `Attempt ${segment.attempt} of ${segment.attempts}` : "",
	].filter(Boolean).join(" · ");
	const started = new Date(segment.start).toISOString();
	// Still going when it reaches the page clock: running work, or a wait not answered yet.
	const open = segment.end >= props.now - 1;
	const pos = clampTipPosition(props.x, props.y);
	return <div className="flow-chart-tip" role="tooltip" style={pos}>
		<div><b>{row.node.label}</b>{where ? ` · ${where}` : ""}</div>
		<div>Started <span title={fullTimeText(started)}>{formatRelativeTime(started, props.now)}</span> ({chartDuration(segment.start - props.start)} into the run) · {open ? segment.kind === "wait" ? "waiting for" : "running for" : "took"} {chartDuration(segment.ms)}</div>
		<div><span className={`flow-chart-tip-kind k-${segment.kind}`}>{KIND_WORD[segment.kind]}</span>{segment.repairFor ? ` · repair asked by ${segment.repairFor}` : ""}{segment.detail && segment.kind !== "ok" && segment.kind !== "run" ? `: ${segment.detail}` : ""}</div>
		<div className="flow-chart-tip-more">Click for its details below</div>
	</div>;
}
