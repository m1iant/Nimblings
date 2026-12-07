import {
	getBezierPath,
	type GetBezierPathParams,
} from "@xyflow/react";
import type { GraphVisualEdgeDTO } from "../../graphCanvas";
import { nodeKindColor } from "./nodeKindVisual";

/** Execution connections are grey; loop returns are blue and dashed. Direction marks and arrowheads take the destination's type hue (node-kind-visual.tsx). */
export const GRAPH_EDGE_COLORS = {
	execution: "#7d8797",
	back: "#3d74c4",
} as const;

export type GraphEdgePaletteRole = keyof typeof GRAPH_EDGE_COLORS;

export type GraphEdgePoint = {
	x: number;
	y: number;
};

export type GraphEdgePathInput = GetBezierPathParams & {
	bendPoints?: readonly GraphEdgePoint[];
	/** The layout's own bezier route (3n+1 points), drawn as is; then a straight piece to the arrow tip. */
	spline?: readonly GraphEdgePoint[];
	arrowTip?: GraphEdgePoint;
	labelPoint?: GraphEdgePoint;
	usesLayoutRoute: boolean;
};

type CubicSegment = {
	start: GraphEdgePoint;
	control1: GraphEdgePoint;
	control2: GraphEdgePoint;
	end: GraphEdgePoint;
};

const POINT_EPSILON = 0.01;
const CORNER_TRIM_RATIO = 0.44;
const MAX_CORNER_TRIM = 72;
const LABEL_SAMPLES_PER_SEGMENT = 20;

export function graphEdgePaletteRole(
	edge: GraphVisualEdgeDTO,
): GraphEdgePaletteRole {
	if (edge.back_edge) return "back";
	return "execution";
}

export function graphEdgeColor(edge: GraphVisualEdgeDTO): string {
	return GRAPH_EDGE_COLORS[graphEdgePaletteRole(edge)];
}

/** The arrowhead and direction marks take the destination's type hue; a loop's return stays blue. */
export function edgeArrowColor(edge: GraphVisualEdgeDTO | undefined, targetKind: string | undefined): string {
	return edge && graphEdgePaletteRole(edge) === "back" ? GRAPH_EDGE_COLORS.back : nodeKindColor(targetKind);
}

export function graphEdgePath(
	input: GraphEdgePathInput,
): [path: string, labelX: number, labelY: number] {
	const source = finitePoint(input.sourceX, input.sourceY);
	const target = finitePoint(input.targetX, input.targetY);
	const directPath = () => directBezierPath(input, source, target);
	if (!input.usesLayoutRoute) return directPath();
	const routed = splineSegments(input.spline);
	if (routed.length > 0) {
		const label = input.labelPoint ?? cubicPathMidpoint(routed);
		const tip = input.arrowTip ? ` L ${formatPoint(input.arrowTip)}` : "";
		return [`${cubicPath(routed)}${tip}`, label.x, label.y];
	}

	const points = normalizeRoutePoints([
		source,
		...(input.bendPoints ?? []),
		target,
	]);
	if (points.length <= 2) return directPath();

	const segments = smoothRouteSegments(points);
	if (segments.length === 0) return directPath();
	const label = cubicPathMidpoint(segments);
	return [cubicPath(segments), label.x, label.y];
}

function directBezierPath(
	input: GraphEdgePathInput,
	source: GraphEdgePoint,
	target: GraphEdgePoint,
): [path: string, labelX: number, labelY: number] {
	if (distance(source, target) <= POINT_EPSILON) {
		const coordinate = formatPoint(source);
		return [
			`M ${coordinate} C ${coordinate} ${coordinate} ${coordinate}`,
			source.x,
			source.y,
		];
	}
	const [path, labelX, labelY] = getBezierPath({
		sourceX: source.x,
		sourceY: source.y,
		sourcePosition: input.sourcePosition,
		targetX: target.x,
		targetY: target.y,
		targetPosition: input.targetPosition,
		curvature: input.curvature,
	});
	return [path, labelX, labelY];
}

function normalizeRoutePoints(points: readonly GraphEdgePoint[]): GraphEdgePoint[] {
	const normalized: GraphEdgePoint[] = [];
	for (const point of points) {
		if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
		const next = finitePoint(point.x, point.y);
		const previous = normalized.at(-1);
		if (previous && distance(previous, next) <= POINT_EPSILON) continue;
		normalized.push(next);
	}
	return normalized;
}

function splineSegments(points: readonly GraphEdgePoint[] | undefined): CubicSegment[] {
	if (!points || points.length < 4 || (points.length - 1) % 3 !== 0) return [];
	if (points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return [];
	const segments: CubicSegment[] = [];
	for (let index = 0; index + 3 < points.length; index += 3) {
		const [start, control1, control2, end] = points.slice(index, index + 4);
		if (start && control1 && control2 && end) segments.push({ start, control1, control2, end });
	}
	return segments;
}

function smoothRouteSegments(points: readonly GraphEdgePoint[]): CubicSegment[] {
	const segments: CubicSegment[] = [];
	let current = points[0];
	if (!current) return segments;

	for (let index = 1; index < points.length - 1; index += 1) {
		const previous = points[index - 1];
		const corner = points[index];
		const next = points[index + 1];
		if (!previous || !corner || !next) continue;

		const incoming = distance(previous, corner);
		const outgoing = distance(corner, next);
		if (incoming <= POINT_EPSILON || outgoing <= POINT_EPSILON) continue;
		if (isForwardCollinear(previous, corner, next)) continue;

		// A direct U-turn has no safe corner-cutting convex hull. Preserve the
		// waypoint as a cusp instead of collapsing the loop into a straight edge.
		if (isReverseCollinear(previous, corner, next)) {
			appendStraightSegment(segments, current, corner);
			current = corner;
			continue;
		}

		const trim = Math.min(
			MAX_CORNER_TRIM,
			incoming * CORNER_TRIM_RATIO,
			outgoing * CORNER_TRIM_RATIO,
		);
		const before = pointToward(corner, previous, trim);
		const after = pointToward(corner, next, trim);
		appendStraightSegment(segments, current, before);
		appendCornerSegment(segments, before, corner, after);
		current = after;
	}

	const target = points.at(-1);
	if (target) appendStraightSegment(segments, current, target);
	return segments;
}

function appendStraightSegment(
	segments: CubicSegment[],
	start: GraphEdgePoint,
	end: GraphEdgePoint,
): void {
	if (distance(start, end) <= POINT_EPSILON) return;
	segments.push({
		start,
		control1: interpolate(start, end, 1 / 3),
		control2: interpolate(start, end, 2 / 3),
		end,
	});
}

function appendCornerSegment(
	segments: CubicSegment[],
	start: GraphEdgePoint,
	corner: GraphEdgePoint,
	end: GraphEdgePoint,
): void {
	if (distance(start, end) <= POINT_EPSILON) return;
	// These controls are the exact cubic representation of a quadratic corner
	// whose control is the layout's bend point (only the fallback layout gives bend points). The curve stays inside the convex
	// hull of the adjacent routed segments, so smoothing cannot overshoot them.
	segments.push({
		start,
		control1: interpolate(start, corner, 2 / 3),
		control2: interpolate(end, corner, 2 / 3),
		end,
	});
}

function cubicPath(segments: readonly CubicSegment[]): string {
	const first = segments[0];
	if (!first) return "M 0 0 C 0 0 0 0 0 0";
	let path = `M ${formatPoint(first.start)}`;
	for (const segment of segments) {
		path += ` C ${formatPoint(segment.control1)} ${formatPoint(segment.control2)} ${formatPoint(segment.end)}`;
	}
	return path;
}

function cubicPathMidpoint(segments: readonly CubicSegment[]): GraphEdgePoint {
	const samples: Array<{ point: GraphEdgePoint; length: number }> = [];
	let totalLength = 0;
	let previous = segments[0]?.start ?? { x: 0, y: 0 };
	samples.push({ point: previous, length: 0 });
	for (const segment of segments) {
		for (let step = 1; step <= LABEL_SAMPLES_PER_SEGMENT; step += 1) {
			const point = cubicPoint(segment, step / LABEL_SAMPLES_PER_SEGMENT);
			totalLength += distance(previous, point);
			samples.push({ point, length: totalLength });
			previous = point;
		}
	}
	const halfway = totalLength / 2;
	const match = samples.find((sample) => sample.length >= halfway);
	return match?.point ?? previous;
}

function cubicPoint(segment: CubicSegment, t: number): GraphEdgePoint {
	const inverse = 1 - t;
	return {
		x:
			inverse ** 3 * segment.start.x +
			3 * inverse ** 2 * t * segment.control1.x +
			3 * inverse * t ** 2 * segment.control2.x +
			t ** 3 * segment.end.x,
		y:
			inverse ** 3 * segment.start.y +
			3 * inverse ** 2 * t * segment.control1.y +
			3 * inverse * t ** 2 * segment.control2.y +
			t ** 3 * segment.end.y,
	};
}

function finitePoint(x: number, y: number): GraphEdgePoint {
	return {
		x: Number.isFinite(x) ? x : 0,
		y: Number.isFinite(y) ? y : 0,
	};
}

function distance(first: GraphEdgePoint, second: GraphEdgePoint): number {
	return Math.hypot(second.x - first.x, second.y - first.y);
}

function pointToward(
	from: GraphEdgePoint,
	to: GraphEdgePoint,
	distanceFromStart: number,
): GraphEdgePoint {
	const length = distance(from, to);
	return length <= POINT_EPSILON
		? from
		: interpolate(from, to, distanceFromStart / length);
}

function interpolate(
	start: GraphEdgePoint,
	end: GraphEdgePoint,
	t: number,
): GraphEdgePoint {
	return {
		x: start.x + (end.x - start.x) * t,
		y: start.y + (end.y - start.y) * t,
	};
}

function isForwardCollinear(
	previous: GraphEdgePoint,
	point: GraphEdgePoint,
	next: GraphEdgePoint,
): boolean {
	const incoming = { x: point.x - previous.x, y: point.y - previous.y };
	const outgoing = { x: next.x - point.x, y: next.y - point.y };
	return isCollinear(incoming, outgoing) && dot(incoming, outgoing) > 0;
}

function isReverseCollinear(
	previous: GraphEdgePoint,
	point: GraphEdgePoint,
	next: GraphEdgePoint,
): boolean {
	const incoming = { x: point.x - previous.x, y: point.y - previous.y };
	const outgoing = { x: next.x - point.x, y: next.y - point.y };
	return isCollinear(incoming, outgoing) && dot(incoming, outgoing) < 0;
}

function isCollinear(first: GraphEdgePoint, second: GraphEdgePoint): boolean {
	const scale = Math.max(1, Math.hypot(first.x, first.y) * Math.hypot(second.x, second.y));
	return Math.abs(first.x * second.y - first.y * second.x) <= scale * 1e-6;
}

function dot(first: GraphEdgePoint, second: GraphEdgePoint): number {
	return first.x * second.x + first.y * second.y;
}

function formatPoint(point: GraphEdgePoint): string {
	return `${formatCoordinate(point.x)} ${formatCoordinate(point.y)}`;
}

function formatCoordinate(value: number): string {
	const rounded = Math.round(value * 1000) / 1000;
	return String(Object.is(rounded, -0) ? 0 : rounded);
}
