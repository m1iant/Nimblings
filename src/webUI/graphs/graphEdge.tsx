import { BaseEdge, EdgeLabelRenderer, type EdgeProps, useViewport } from "@xyflow/react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GraphVisualEdgeDTO, GraphVisualNodeDTO, GraphCanvasFocusState } from "../../graphCanvas";
import { edgeArrowColor, graphEdgePaletteRole, graphEdgePath } from "./graphEdgeVisual";
import type { PlaybackClock } from "./graphPlaybackPlayer";

export type EdgePlaybackState =
	| { state: "moving"; ranLabel?: string; clock: PlaybackClock; step: number }
	| { state: "travelled" | "idle" };

/** A parallel branch's delivery into its join (GraphJoinArrivalDTO, or the current playback step's). */
export type GraphEdgeArrival = { outcome: "succeeded" | "failed" };

/** Sparse marks, with at least one on every nonzero route. */
const MARK_SPACING = 90;
/** SVG units per second. */
const MARK_SPEED = 15.6;
const MARK_SHAPE = "M -4 -4.4 L 4.6 0 L -4 4.4 Z";

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Direction marks: small solid triangles in the destination's type hue that walk slowly toward the
 * arrowhead, so every edge shows which way it goes. They stand still when the canvas is hidden or
 * the viewer asked for reduced motion.
 */
function EdgeDirectionMarks(props: { path: string; color: string; paused: boolean; className: string; targetKind?: string }) {
	const route = useRef<SVGPathElement>(null);
	const [length, setLength] = useState(0);
	useLayoutEffect(() => {
		const total = route.current?.getTotalLength() ?? 0;
		setLength(Number.isFinite(total) ? total : 0);
	}, [props.path]);
	const count = length > 0 ? Math.max(1, Math.floor((length - 40) / MARK_SPACING)) : 0;
	const still = props.paused || reducedMotion();
	// Short routes get a quiet interval between passes rather than a rapid loop.
	const travel = Math.max(2, length / MARK_SPEED);
	const duration = Math.max(6, travel);
	const movingPart = travel / duration;
	// Marks start clear of the source and end clear of the arrowhead.
	const from = Math.min(.15, 10 / Math.max(1, length));
	const to = 1 - Math.min(.2, 16 / Math.max(1, length));
	const marks = Array.from({ length: count }, (_, index) => index);
	return <g className={props.className} data-target-kind={props.targetKind} style={{ color: props.color }} aria-hidden="true" focusable="false" tabIndex={-1}>
		<path ref={route} d={props.path} fill="none" stroke="none" />
		{length && still ? marks.map(index => {
			const at = length * (from + (to - from) * (index + .5) / count);
			const line = route.current;
			if (!line) return null;
			const point = line.getPointAtLength(at);
			const ahead = line.getPointAtLength(Math.min(length, at + 1.5));
			const behind = line.getPointAtLength(Math.max(0, at - 1.5));
			const angle = Math.atan2(ahead.y - behind.y, ahead.x - behind.x) * 180 / Math.PI;
			return <path key={index} className="graph-edge-mark" d={MARK_SHAPE} transform={`translate(${point.x} ${point.y}) rotate(${angle})`} />;
		}) : null}
		{length && !still ? marks.map(index => <path key={index} className="graph-edge-mark" d={MARK_SHAPE} opacity={0}>
			<animateMotion path={props.path} dur={`${duration}s`} begin={`${-index * duration / count}s`} repeatCount="indefinite"
				rotate="auto" calcMode="linear" keyPoints={movingPart < 1 ? `${from};${to};${to}` : `${from};${to}`} keyTimes={movingPart < 1 ? `0;${movingPart};1` : "0;1"} />
			<animate attributeName="opacity" values={movingPart < 1 ? "0;1;1;0;0" : "0;1;1;0"} keyTimes={movingPart < 1 ? `0;${movingPart * .1};${movingPart * .9};${movingPart};1` : "0;.1;.9;1"} dur={`${duration}s`} begin={`${-index * duration / count}s`} repeatCount="indefinite" />
		</path>) : null}
	</g>;
}

/** One canvas observer pauses all direction marks, without per-edge timers/listeners. */
export function useGraphEdgeMotion(ref: RefObject<HTMLDivElement | null>) {
	const [paused, setPaused] = useState(false);
	useEffect(() => {
		const canvas = ref.current;
		if (!canvas) return;
		let visible = true;
		const update = () => setPaused(document.hidden || !visible);
		const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => {
			visible = entries[0]?.isIntersecting ?? false;
			update();
		});
		observer?.observe(canvas);
		document.addEventListener("visibilitychange", update);
		update();
		return () => {
			observer?.disconnect();
			document.removeEventListener("visibilitychange", update);
		};
	}, [ref]);
	return paused;
}

export function GraphCanvasEdge(props: EdgeProps) {
	const { zoom } = useViewport();
	const data = props.data as {
		edge?: GraphVisualEdgeDTO;
		targetKind?: GraphVisualNodeDTO["node_kind"];
		bendPoints?: Array<{ x: number; y: number }>;
		spline?: Array<{ x: number; y: number }>;
		arrowTip?: { x: number; y: number };
		labelPoint?: { x: number; y: number };
		usesLayoutRoute?: boolean;
		focusState?: GraphCanvasFocusState;
		onSelect?: () => void;
		playback?: EdgePlaybackState;
		arrival?: GraphEdgeArrival;
		/** The canvas is hidden or covered: marks stand still. */
		motionPaused?: boolean;
	} | undefined;
	const [path, labelX, labelY] = graphEdgePath({
		sourceX: props.sourceX,
		sourceY: props.sourceY,
		sourcePosition: props.sourcePosition,
		targetX: props.targetX,
		targetY: props.targetY,
		targetPosition: props.targetPosition,
		bendPoints: data?.bendPoints,
		spline: data?.spline,
		arrowTip: data?.arrowTip,
		labelPoint: data?.labelPoint,
		usesLayoutRoute: data?.usesLayoutRoute ?? true,
	});
	const edge = data?.edge;
	const paletteRole = edge ? graphEdgePaletteRole(edge) : "execution";
	const focus = `focus-${data?.focusState ?? "normal"}`;
	const selected = props.selected ? "selected" : "";
	const playback = data?.playback;
	return <>
		<BaseEdge path={path} className={`graph-edge ${edge?.style_role ?? "execution"} palette-${paletteRole} ${selected} ${focus}`} data-playback={playback?.state}
			markerEnd={props.markerEnd} style={props.style} interactionWidth={18 / zoom} />
		<EdgeDirectionMarks path={path} color={edgeArrowColor(edge, data?.targetKind)}
			paused={data?.motionPaused === true} className={`graph-edge-direction ${selected} ${focus}`} targetKind={data?.targetKind} />
		{edge?.label ? <EdgeLabelRenderer>
			<button type="button" onClick={event => { event.stopPropagation(); data?.onSelect?.(); }}
				className={`nodrag nopan graph-edge-label ${edge.style_role} palette-${paletteRole}`}
				style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}>
				{edge.label}
			</button>
		</EdgeLabelRenderer> : null}
		{data?.arrival ? <JoinArrivalMark path={path} arrival={data.arrival} /> : null}
		{playback?.state === "moving" ? <PlaybackEdgeInk key={playback.step} path={path} clock={playback.clock} /> : null}
		{playback?.state === "moving" && playback.ranLabel ? <EdgeLabelRenderer>
			<span className="nodrag nopan graphPlaybackRan"
				style={{ transform: `translate(-50%, ${edge?.label ? "60%" : "-50%"}) translate(${labelX}px, ${labelY}px)` }}>
				{playback.ranLabel}
			</span>
		</EdgeLabelRenderer> : null}
	</>;
}

/**
 * Playback "draw-on" (scheme D): over the playback step the edge is drawn from its source
 * to its target in the running green, reading the shared clock each frame; the target node then shows
 * the running border light.
 */
function PlaybackEdgeInk(props: { path: string; clock: PlaybackClock }) {
	const ink = useRef<SVGPathElement>(null);
	useEffect(() => {
		let frame = 0;
		const draw = () => {
			const line = ink.current;
			if (line) {
				line.style.strokeDashoffset = String(1 - Math.min(1, Math.max(0, props.clock.progress())));
				line.removeAttribute("visibility");
			}
			frame = requestAnimationFrame(draw);
		};
		draw();
		return () => cancelAnimationFrame(frame);
	}, [props.clock]);
	return <g className="graphPlaybackToken" aria-hidden="true">
		{/* Hidden until the first frame sets how much is drawn. */}
		<path ref={ink} d={props.path} className="graphPlaybackInk" pathLength={1} strokeDasharray="1 1" style={{ strokeDashoffset: 1 }} visibility="hidden" />
	</g>;
}

const ARRIVAL_TEXT = {
	succeeded: "Branch finished: its result is at the join, which waits for the other branches",
	failed: "Branch failed: the join gets its failure and waits for the other branches",
} as const;

/**
 * Where a branch stopped in front of its join: a solid dot and a short bar across the edge just
 * before the arrow (green succeeded, red failed). It is gone once the join starts (the running join
 * shows where the Run is).
 */
function JoinArrivalMark(props: { path: string; arrival: GraphEdgeArrival }) {
	const route = useRef<SVGPathElement>(null);
	const [place, setPlace] = useState<{ dot: { x: number; y: number }; bar: [{ x: number; y: number }, { x: number; y: number }] }>();
	useLayoutEffect(() => {
		const line = route.current;
		if (!line) return;
		const length = line.getTotalLength();
		if (!(length > 0)) return;
		// Clear of the arrowhead, and inside short edges.
		const dotAt = Math.max(0, length - Math.min(30, length * .45));
		const barAt = Math.max(0, length - Math.min(19, length * .3));
		const dot = line.getPointAtLength(dotAt);
		const center = line.getPointAtLength(barAt);
		const ahead = line.getPointAtLength(Math.min(length, barAt + 1));
		const dx = ahead.x - center.x;
		const dy = ahead.y - center.y;
		const norm = Math.hypot(dx, dy) || 1;
		const half = 7;
		const nx = -dy / norm * half;
		const ny = dx / norm * half;
		setPlace({ dot: { x: dot.x, y: dot.y }, bar: [{ x: center.x + nx, y: center.y + ny }, { x: center.x - nx, y: center.y - ny }] });
	}, [props.path]);
	const label = ARRIVAL_TEXT[props.arrival.outcome];
	return <g className={`graph-join-arrival outcome-${props.arrival.outcome}`}
		data-testid="graph-join-arrival" data-outcome={props.arrival.outcome} aria-label={label} role="img">
		<path ref={route} d={props.path} fill="none" stroke="none" />
		{place ? <>
			<line className="graph-join-arrival-bar" x1={place.bar[0].x} y1={place.bar[0].y} x2={place.bar[1].x} y2={place.bar[1].y} />
			<circle className="graph-join-arrival-dot" cx={place.dot.x} cy={place.dot.y} r={6}>
				<title>{label}</title>
			</circle>
		</> : null}
	</g>;
}
