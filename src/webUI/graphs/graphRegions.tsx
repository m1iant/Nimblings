import { ViewportPortal } from "@xyflow/react";
import { useMemo } from "react";
import type { GraphLayoutRegionDTO, GraphRegionDTO, GraphCanvasDTO } from "../../graphCanvas";

type PlacedNode = {
	id: string;
	position: { x: number; y: number };
	width?: number;
	height?: number;
};

type Box = Pick<GraphLayoutRegionDTO, "x" | "y" | "width" | "height">;

const REGION_PADDING = 24;
const BRANCH_PADDING = 14;
const TITLE_SPACE = 30;

/**
 * Where each loop and parallel region is drawn: the layout's box while its
 * nodes stay where the layout put them, otherwise a box around the nodes'
 * current positions and the regions inside it.
 */
export function graphRegionBoxes(
	graph: Pick<GraphCanvasDTO, "regions" | "layout">,
	nodes: readonly PlacedNode[],
	movedNodeIds: ReadonlySet<string>,
): Map<string, Box> {
	const laidOut = new Map((graph.layout.regions ?? []).map((region) => [region.region_id, region]));
	const nodeById = new Map(nodes.map((node) => [node.id, node]));
	const regions = graph.regions ?? [];
	const boxes = new Map<string, Box>();
	// Inner regions come after the regions holding them, so walk backwards.
	for (const region of [...regions].reverse()) {
		const fixed = laidOut.get(region.region_id);
		if (fixed && !region.node_ids.some((nodeId) => movedNodeIds.has(nodeId))) {
			boxes.set(region.region_id, fixed);
			continue;
		}
		const parts: Box[] = [];
		for (const nodeId of region.node_ids) {
			const node = nodeById.get(nodeId);
			if (node) parts.push({ x: node.position.x, y: node.position.y, width: node.width ?? 0, height: node.height ?? 0 });
		}
		for (const child of regions) {
			const box = child.parent_region_id === region.region_id ? boxes.get(child.region_id) : undefined;
			if (box) parts.push(box);
		}
		if (parts.length === 0) continue;
		const pad = region.kind === "branch" ? BRANCH_PADDING : REGION_PADDING;
		const left = Math.min(...parts.map((part) => part.x)) - pad;
		const top = Math.min(...parts.map((part) => part.y)) - pad - TITLE_SPACE;
		const right = Math.max(...parts.map((part) => part.x + part.width)) + pad;
		const bottom = Math.max(...parts.map((part) => part.y + part.height)) + pad;
		boxes.set(region.region_id, { x: left, y: top, width: right - left, height: bottom - top });
	}
	return boxes;
}

/**
 * A branch whose whole content is one loop is drawn as one frame: the branch's
 * box with the loop's cool fill, titled "<branch>  ↻ <loop>". Returns the loop merged into each branch.
 */
export function mergedBranchLoops(regions: readonly GraphRegionDTO[]): Map<string, GraphRegionDTO> {
	const merged = new Map<string, GraphRegionDTO>();
	for (const branch of regions) {
		if (branch.kind !== "branch") continue;
		const members = new Set(branch.node_ids);
		const loop = regions.find((region) => region.kind === "loop" && region.parent_region_id === branch.region_id
			&& region.node_ids.length === members.size && region.node_ids.every((id) => members.has(id)));
		if (loop) merged.set(branch.region_id, loop);
	}
	return merged;
}

/** The regions to draw, each with its box and the loop merged into it; regions merged into a branch or without a box are left out. */
export function visibleRegions<B>(
	regions: readonly GraphRegionDTO[],
	boxes: ReadonlyMap<string, B>,
): Array<{ region: GraphRegionDTO; box: B; loop: GraphRegionDTO | undefined }> {
	const merged = mergedBranchLoops(regions);
	const absorbed = new Set([...merged.values()].map((loop) => loop.region_id));
	return regions.flatMap((region) => {
		const box = boxes.get(region.region_id);
		return box && !absorbed.has(region.region_id) ? [{ region, box, loop: merged.get(region.region_id) }] : [];
	});
}

/** Loops and parallel sections as boxes behind the nodes and edges, nested like the Graph. */
export function GraphRegions(props: {
	graph: GraphCanvasDTO;
	nodes: readonly PlacedNode[];
	movedNodeIds: ReadonlySet<string>;
}) {
	const boxes = useMemo(
		() => graphRegionBoxes(props.graph, props.nodes, props.movedNodeIds),
		[props.graph, props.nodes, props.movedNodeIds],
	);
	const regions = props.graph.regions ?? [];
	if (regions.length === 0) return null;
	const placed = visibleRegions(regions, boxes);
	// Boxes sit under the edges; titles sit above them, in the room the layout keeps free at each box's top.
	return (
		<ViewportPortal>
			<div className="graph-regions">
				{placed.map(({ region, box, loop }) => (
					<div
						key={region.region_id}
						className={`graph-region ${region.kind}${loop ? " loop branch-loop" : ""} depth-${region.depth % 2 ? "odd" : "even"}`}
						data-region-id={region.region_id}
						data-region-kind={region.kind}
						style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: box.width, height: box.height }}
					/>
				))}
			</div>
			<div className="graph-region-titles">
				{placed.map(({ region, box, loop }) => (
					<span
						key={region.region_id}
						className={`graph-region-title ${region.kind}${region.unnamed ? " unnamed" : ""}`}
						data-region-id={region.region_id}
						title={region.unnamed ? `No loop_label: named after its first node · ${region.node_ids.length} nodes` : `${region.node_ids.length} nodes`}
						style={{ transform: `translate(${box.x + (region.kind === "branch" ? 8 : 10)}px, ${box.y + (region.kind === "branch" ? 3 : 4)}px)`, maxWidth: Math.max(40, box.width - 20) }}
					>
						{region.kind === "loop" ? <span className="graph-region-icon" aria-hidden="true">↻</span> : region.kind === "parallel" ? <span className="graph-region-icon" aria-hidden="true">∥</span> : null}
						{region.title}
						{loop ? <><span className="graph-region-icon graph-region-merged" aria-hidden="true">↻</span><span className={loop.unnamed ? "unnamed" : undefined}>{loop.title}</span></> : null}
					</span>
				))}
			</div>
		</ViewportPortal>
	);
}
