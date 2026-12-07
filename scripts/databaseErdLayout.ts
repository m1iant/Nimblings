import type {
	DatabaseCatalogTable,
} from "./databaseErdCatalog";
import {
	DATABASE_ERD_PAGES,
	FUNCTIONAL_PAGE_TABLES,
	type DatabaseErdPageId,
} from "./databaseErdModel";

export type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };
export type LayoutColumn = 0 | 1 | 2;
export type PortSide = "left" | "right";
export type Entity = {
	table: DatabaseCatalogTable;
	id: string;
	box: Box;
	layout_column: LayoutColumn;
	column_ids: Map<string, string>;
	column_anchors: Map<string, { left: Point; right: Point }>;
};

const X = 80;
export const W = 1120;
const COLUMN_GAP = 220;
export const COLUMN_X = [
	X,
	X + W + COLUMN_GAP,
	X + (W + COLUMN_GAP) * 2,
] as const;
export const FUNCTIONAL_PAGE_WIDTH = 3980;
export const HEADER = 78;
export const ROW = 36;
export const GAP = 42;
export const CONTENT_Y = 250;

export const FUNCTIONAL_ENTITY_PLACEMENTS: Readonly<
	Partial<
		Record<
			DatabaseErdPageId,
			Readonly<Record<string, readonly [LayoutColumn, number]>>
		>
	>
> = {
	"core-command-event": {
		storage_metadata: [0, 250],
		session_runtime_epochs: [0, 1390],
		reminders: [2, 1390],
		graphs: [0, 500],
		graph_snapshots: [0, 670],
		flow_runs: [0, 880],
		node_runs: [0, 1050],
		commands: [1, 250],
		events: [1, 1320],
		conversations: [2, 250],
		conversation_items: [2, 420],
		turns: [2, 590],
		input_requests: [2, 760],
		operations: [2, 1000],
	},
	"graph-flow": {
		graphs: [0, 250],
		events: [0, 540],
		guard_checks: [0, 850],
		graph_snapshots: [1, 250],
		node_runs: [1, 650],
		guard_policy_decisions: [1, 1180],
		flow_runs: [2, 250],
		flow_variables: [2, 680],
		node_results: [2, 980],
		output_node_emissions: [2, 1360],
	},
	"conversation-agent": {
		commands: [0, 1450],
		conversations: [0, 250],
		actors: [0, 650],
		node_runs: [0, 1100],
		events: [0, 1280],
		turns: [1, 250],
		ai_node_owners: [1, 950],
		flow_runs: [1, 1250],
		conversation_items: [2, 250],
		agent_spawns: [2, 750],
		agent_spawn_deliveries: [1, 1400],
		captain_runtime_notice_deliveries: [2, 1740],
		reminders: [1, 1680],
		captain_flow_terminal_deliveries: [0, 1780],
		session_stop_actions: [0, 2150],
		session_stop_action_receivers: [2, 1250],
		session_stop_action_steps: [1, 2200],
		session_stop_summary_deliveries: [2, 2040],
		tool_invocation_detachments: [2, 2340],
		tool_invocations: [2, 1050],
	},
	"reopen-handback": {
		reopen_report_resolutions: [0, 1550],
		actors: [1, 1800],
		tool_invocations: [2, 1800],
		reopen_handback_actions: [0, 250],
		reopen_handback_steps: [1, 250],
		reopen_report_handoffs: [1, 750],
		reopen_report_section_deliveries: [2, 250],
		session_runtime_epochs: [0, 850],
		events: [0, 1100],
		conversations: [2, 850],
		conversation_items: [2, 1100],
	},
	"operation-model-tool-input": {
		operations: [0, 250],
		turns: [0, 850],
		node_runs: [0, 1050],
		model_calls: [1, 250],
		tool_invocations: [1, 750],
		conversation_items: [2, 250],
		input_requests: [2, 850],
	},
	"execution-artifact": {
		typescript_executions: [0, 250],
		node_runs: [0, 600],
		conversation_items: [0, 1250],
		node_results: [0, 1430],
		operations: [1, 250],
		artifact_links: [1, 1250],
		shell_processes: [2, 250],
		tool_invocations: [2, 980],
		shell_console_outputs: [2, 1900],
		artifacts: [2, 1250],
	},
};

export function physicalRelationshipCode(
	page: DatabaseErdPageId,
	ordinal: number,
): string {
	const pageOrdinal = DATABASE_ERD_PAGES.filter(candidate => FUNCTIONAL_PAGE_TABLES[candidate.id].length > 0).findIndex(
		(candidate) => candidate.id === page,
	) + 1;
	if (pageOrdinal < 1)
		throw new Error(
			`Physical relationship page has no stable catalog prefix: ${page}`,
		);
	return `P${String(pageOrdinal).padStart(2, "0")}-FK${String(ordinal + 1).padStart(2, "0")}`;
}

export function portX(side: PortSide): 0 | 1 {
	return side === "left" ? 0 : 1;
}

export function anchorFor(
	entity: Entity,
	column: string,
	side: PortSide,
): Point | undefined {
	return entity.column_anchors.get(column)?.[side];
}

function segmentIntersectsInterior(start: Point, end: Point, box: Box): boolean {
	const epsilon = 0.001;
	const left = box.x + epsilon;
	const right = box.x + box.width - epsilon;
	const top = box.y + epsilon;
	const bottom = box.y + box.height - epsilon;
	let minimum = 0;
	let maximum = 1;
	const deltas = [end.x - start.x, end.y - start.y];
	const starts = [start.x, start.y];
	const minima = [left, top];
	const maxima = [right, bottom];
	for (let axis = 0; axis < 2; axis += 1) {
		const delta = deltas[axis] ?? 0;
		const origin = starts[axis] ?? 0;
		if (delta === 0) {
			if (origin < (minima[axis] ?? 0) || origin > (maxima[axis] ?? 0))
				return false;
			continue;
		}
		let near = ((minima[axis] ?? 0) - origin) / delta;
		let far = ((maxima[axis] ?? 0) - origin) / delta;
		if (near > far) [near, far] = [far, near];
		minimum = Math.max(minimum, near);
		maximum = Math.min(maximum, far);
		if (minimum > maximum) return false;
	}
	return maximum > 0 && minimum < 1;
}

function normalizedRoute(points: readonly Point[]): Point[] {
	return points.filter(
		(point, index) =>
			index === 0 ||
			point.x !== points[index - 1]?.x ||
			point.y !== points[index - 1]?.y,
	);
}

function routeLength(route: readonly Point[]): number {
	return route.slice(0, -1).reduce((total, point, index) => {
		const next = route[index + 1] ?? point;
		return total + Math.abs(next.x - point.x) + Math.abs(next.y - point.y);
	}, 0);
}

function overlapLength(
	leftStart: number,
	leftEnd: number,
	rightStart: number,
	rightEnd: number,
): number {
	return Math.max(
		0,
		Math.min(Math.max(leftStart, leftEnd), Math.max(rightStart, rightEnd)) -
			Math.max(Math.min(leftStart, leftEnd), Math.min(rightStart, rightEnd)),
	);
}

function collinearOverlap(
	leftStart: Point,
	leftEnd: Point,
	rightStart: Point,
	rightEnd: Point,
): number {
	if (
		leftStart.x === leftEnd.x &&
		rightStart.x === rightEnd.x &&
		leftStart.x === rightStart.x
	)
		return overlapLength(
			leftStart.y,
			leftEnd.y,
			rightStart.y,
			rightEnd.y,
		);
	if (
		leftStart.y === leftEnd.y &&
		rightStart.y === rightEnd.y &&
		leftStart.y === rightStart.y
	)
		return overlapLength(
			leftStart.x,
			leftEnd.x,
			rightStart.x,
			rightEnd.x,
		);
	return 0;
}

function routeCongestion(
	route: readonly Point[],
	usedRoutes: readonly (readonly Point[])[],
): number {
	let penalty = 0;
	for (let index = 0; index < route.length - 1; index += 1) {
		const start = route[index];
		const end = route[index + 1];
		if (!start || !end) continue;
		for (const used of usedRoutes)
			for (let otherIndex = 0; otherIndex < used.length - 1; otherIndex += 1) {
				const otherStart = used[otherIndex];
				const otherEnd = used[otherIndex + 1];
				if (!otherStart || !otherEnd) continue;
				penalty +=
					collinearOverlap(start, end, otherStart, otherEnd) * 120;
			}
	}
	return penalty;
}

function routeClears(
	route: readonly Point[],
	entities: readonly Entity[],
	source: Entity,
	target: Entity,
): boolean {
	for (let index = 0; index < route.length - 1; index += 1) {
		const start = route[index];
		const end = route[index + 1];
		if (!start || !end || (start.x !== end.x && start.y !== end.y)) return false;
		for (const entity of entities)
			if (
				entity !== source &&
				entity !== target &&
				segmentIntersectsInterior(start, end, entity.box)
			)
				return false;
	}
	return route.every(
		(point) =>
			point.x >= 20 &&
			point.x <= FUNCTIONAL_PAGE_WIDTH - 20 &&
			point.y >= 210,
	);
}

function gapLaneXs(leftColumn: 0 | 1): number[] {
	const leftEdge = (COLUMN_X[leftColumn] ?? X) + W;
	const rightEdge = COLUMN_X[(leftColumn + 1) as LayoutColumn] ?? leftEdge;
	const midpoint = (leftEdge + rightEdge) / 2;
	return [midpoint, midpoint - 32, midpoint + 32, midpoint - 64, midpoint + 64];
}

function localLaneXs(column: LayoutColumn, side: PortSide): number[] {
	const boxX = COLUMN_X[column] ?? X;
	const edge = side === "left" ? boxX : boxX + W;
	const direction = side === "left" ? -1 : 1;
	return [42, 70, 98].map((distance) => edge + direction * distance);
}

function candidateBandYs(entities: readonly Entity[], contentBottom: number): number[] {
	const candidates = new Set<number>([218, contentBottom + 42, contentBottom + 74]);
	for (const entity of entities) {
		candidates.add(entity.box.y - 28);
		candidates.add(entity.box.y + entity.box.height + 28);
	}
	return [...candidates]
		.filter((value) => value >= 218 && value <= 2350)
		.sort((left, right) => left - right);
}

export function routePhysicalRelationship(input: {
	source: Entity;
	target: Entity;
	sourceColumn: string;
	targetColumn: string;
	endpointOrdinal: number;
	entities: readonly Entity[];
	usedRoutes: readonly (readonly Point[])[];
	contentBottom: number;
}): { route: Point[]; sourceSide: PortSide; targetSide: PortSide } {
	const {
		source,
		target,
		sourceColumn,
		targetColumn,
		endpointOrdinal,
		entities,
		usedRoutes,
		contentBottom,
	} = input;
	const columnDistance = Math.abs(
		source.layout_column - target.layout_column,
	);
	const sameColumn = columnDistance === 0;
	const sourceSide: PortSide = sameColumn
		? source.layout_column === 2
			? "left"
			: source.layout_column === 0
				? "right"
				: endpointOrdinal % 2 === 0
					? "left"
					: "right"
		: source.layout_column < target.layout_column
			? "right"
			: "left";
	const targetSide: PortSide = sameColumn
		? sourceSide
		: source.layout_column < target.layout_column
			? "left"
			: "right";
	const start = anchorFor(source, sourceColumn, sourceSide);
	const end = anchorFor(target, targetColumn, targetSide);
	if (!start || !end)
		throw new Error(
			`Cannot resolve relationship anchors ${source.table.name}.${sourceColumn} -> ${target.table.name}.${targetColumn}`,
		);
	const candidates: Point[][] = [];
	if (columnDistance === 1) {
		const leftColumn = Math.min(
			source.layout_column,
			target.layout_column,
		) as 0 | 1;
		for (const laneX of gapLaneXs(leftColumn))
			candidates.push(
				normalizedRoute([
					start,
					{ x: laneX, y: start.y },
					{ x: laneX, y: end.y },
					end,
				]),
			);
	} else if (columnDistance === 0) {
		for (const laneX of localLaneXs(source.layout_column, sourceSide))
			candidates.push(
				normalizedRoute([
					start,
					{ x: laneX, y: start.y },
					{ x: laneX, y: end.y },
					end,
				]),
			);
	} else {
		const leftGap = gapLaneXs(0);
		const rightGap = gapLaneXs(1);
		const sourceLanes = source.layout_column === 0 ? leftGap : rightGap;
		const targetLanes = target.layout_column === 2 ? rightGap : leftGap;
		for (const laneY of candidateBandYs(entities, contentBottom))
			for (const sourceLaneX of sourceLanes.slice(0, 3))
				for (const targetLaneX of targetLanes.slice(0, 3))
					candidates.push(
						normalizedRoute([
							start,
							{ x: sourceLaneX, y: start.y },
							{ x: sourceLaneX, y: laneY },
							{ x: targetLaneX, y: laneY },
							{ x: targetLaneX, y: end.y },
							end,
						]),
					);
	}
	const viable = candidates.filter((route) =>
		routeClears(route, entities, source, target),
	);
	const selected = viable.sort(
		(left, right) =>
			routeLength(left) + routeCongestion(left, usedRoutes) -
			(routeLength(right) + routeCongestion(right, usedRoutes)),
	)[0];
	if (!selected)
		throw new Error(
			`Cannot find clear inner route ${source.table.name}.${sourceColumn} -> ${target.table.name}.${targetColumn}`,
		);
	return { route: selected, sourceSide, targetSide };
}
