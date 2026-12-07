/**
 * Layout by Graphviz dot (the real C program compiled to WebAssembly):
 * ranks from Start at the top to End at the bottom, each long edge gets a
 * slot of its own in every rank it crosses, and every edge is a bezier curve
 * fitted inside the free space between nodes, so it bends around them. Each
 * region becomes a cluster, which dot keeps contiguous and nested.
 *
 * Node boxes are fixed to the canvas sizes (1 dot point = 1 px), so the result
 * never depends on font measurement and is the same on every run.
 */
import { Graphviz } from "@hpcc-js/wasm-graphviz";

import type { GraphLayoutPoint, GraphVisualNodeDTO } from "./index";
import type { GraphLayoutEngine, GraphLayoutInput, GraphLayoutResult } from "./layoutEngine";
import { measureGraphNode } from "./nodeMetrics";
import type { GraphRegionDTO } from "./regions";


/** Reserved space for an edge label chip and a region title, in the font the estimate uses. */
const EDGE_LABEL_FONT_SIZE = 14;
const REGION_TITLE_FONT_SIZE = 18;

let graphviz: Promise<Graphviz> | undefined;

export function createDotLayoutEngine(): GraphLayoutEngine {
	return {
		engine: "graphviz_dot",
		async layout(input) {
			// A failed load is retried on the next layout instead of failing every later one.
			graphviz ??= Graphviz.load().catch((error: unknown) => {
				graphviz = undefined;
				throw error;
			});
			const engine = await graphviz;
			const run = (ports?: ReadonlyMap<string, DecisionExitPort>) =>
				fromDotJson(JSON.parse(engine.layout(dotSource(input, ports), "json", "dot")) as DotJson, input);
			// A Decision's branches leave from the corner that faces their target, as in a drawn flowchart:
			// dot is told the corners once a layout shows where each target landed. A target can move to
			// the other side when the corners are set, so the corners are checked again (3 passes at most;
			// in 150 random graphs 6 of 1,246 branches still left from the far corner, 2 without corners).
			let layout = run();
			let ports = decisionExitPorts(input, layout);
			for (let pass = 0; pass < 2 && ports.size > 0; pass++) {
				layout = run(ports);
				const settled = decisionExitPorts(input, layout);
				if (samePorts(settled, ports)) break;
				ports = settled;
			}
			return layout;
		},
	};
}

export function dotSource(input: GraphLayoutInput, exitPorts: ReadonlyMap<string, DecisionExitPort> = new Map()): string {
	const nodeById = new Map(input.nodes.map((node) => [node.graph_node_id, node]));
	const childRegions = new Map<string | undefined, GraphRegionDTO[]>();
	for (const region of input.regions) {
		const siblings = childRegions.get(region.parent_region_id) ?? [];
		siblings.push(region);
		childRegions.set(region.parent_region_id, siblings);
	}
	// Each node is declared once, in the smallest region that holds it.
	const owner = new Map<string, string>();
	for (const region of input.regions) for (const nodeId of region.node_ids) owner.set(nodeId, region.region_id);
	const regionIndex = new Map(input.regions.map((region, at) => [region.region_id, at]));
	const lines: string[] = [
		"digraph nimblings {",
		`  graph [rankdir=TB newrank=true splines=spline nodesep=0.3 ranksep=0.45 pad=0 fontname="Helvetica" fontsize=${REGION_TITLE_FONT_SIZE} labeljust=l labelloc=t];`,
		'  node [fixedsize=true label="" margin=0 shape=box];',
		`  edge [fontname="Helvetica" fontsize=${EDGE_LABEL_FONT_SIZE} arrowsize=0.9];`,
	];
	const declareNode = (node: GraphVisualNodeDTO, indent: string) => {
		const size = measureGraphNode(node);
		const shape = node.shape === "diamond" ? "diamond" : "box";
		lines.push(`${indent}${quote(node.graph_node_id)} [shape=${shape} width=${inches(size.width)} height=${inches(size.height)}];`);
	};
	const emitRegion = (region: GraphRegionDTO, indent: string) => {
		lines.push(`${indent}subgraph ${quote(`cluster_${regionIndex.get(region.region_id)}`)} {`);
		lines.push(`${indent}  label=${quote(regionTitle(region))}; margin=${region.kind === "branch" ? 8 : 14};`);
		for (const nodeId of region.node_ids) {
			const node = nodeById.get(nodeId);
			if (node && owner.get(nodeId) === region.region_id) declareNode(node, `${indent}  `);
		}
		for (const child of childRegions.get(region.region_id) ?? []) emitRegion(child, `${indent}  `);
		lines.push(`${indent}}`);
	};
	for (const region of childRegions.get(undefined) ?? []) emitRegion(region, "  ");
	for (const node of input.nodes) if (!owner.has(node.graph_node_id)) declareNode(node, "  ");
	for (const edge of input.edges) {
		if (!nodeById.has(edge.from_node_id) || !nodeById.has(edge.to_node_id)) continue;
		const attributes = [`id=${quote(edge.edge_id)}`];
		const port = exitPorts.get(edge.edge_id);
		if (port) attributes.push(`tailport=${port}`);
		if (edge.label) attributes.push(`label=${quote(edge.label)}`);
		if (input.back_edge_ids.has(edge.edge_id)) attributes.push("constraint=false");
		lines.push(`  ${quote(edge.from_node_id)} -> ${quote(edge.to_node_id)} [${attributes.join(" ")}];`);
	}
	lines.push("}");
	return lines.join("\n");
}

export type DecisionExitPort = "w" | "s" | "e";

/**
 * For each Decision with two or more forward branches: a branch whose target's centre sits more
 * than an eighth of the diamond's width to the left leaves from the left corner, to the right
 * from the right corner, and the rest from the bottom.
 */
export function decisionExitPorts(input: GraphLayoutInput, layout: GraphLayoutResult): Map<string, DecisionExitPort> {
	const placed = new Map(layout.nodes.map((node) => [node.graph_node_id, node]));
	const decisions = new Set(input.nodes.flatMap((node) => (node.shape === "diamond" ? [node.graph_node_id] : [])));
	const branches = new Map<string, GraphLayoutInput["edges"][number][]>();
	for (const edge of input.edges) {
		if (!decisions.has(edge.from_node_id) || input.back_edge_ids.has(edge.edge_id)) continue;
		branches.set(edge.from_node_id, [...(branches.get(edge.from_node_id) ?? []), edge]);
	}
	const ports = new Map<string, DecisionExitPort>();
	for (const [decisionId, edges] of branches) {
		const decision = placed.get(decisionId);
		if (!decision || edges.length < 2) continue;
		const center = decision.x + decision.width / 2;
		for (const edge of edges) {
			const target = placed.get(edge.to_node_id);
			if (!target) continue;
			const offset = target.x + target.width / 2 - center;
			ports.set(edge.edge_id, offset < -decision.width / 8 ? "w" : offset > decision.width / 8 ? "e" : "s");
		}
	}
	return ports;
}

function samePorts(a: ReadonlyMap<string, DecisionExitPort>, b: ReadonlyMap<string, DecisionExitPort>): boolean {
	return a.size === b.size && [...a].every(([edgeId, port]) => b.get(edgeId) === port);
}

/** The text drawn on a region; dot reserves room for it at the region's top left. */
export function regionTitle(region: Pick<GraphRegionDTO, "kind" | "title">): string {
	return region.kind === "loop" ? `↻ ${region.title}` : region.title;
}

type DotJson = {
	bb: string;
	objects?: Array<{ name: string; pos?: string; bb?: string; lp?: string }>;
	edges?: Array<{ id?: string; pos?: string; lp?: string }>;
};

export function fromDotJson(json: DotJson, input: GraphLayoutInput): GraphLayoutResult {
	const [, , , height = 0] = numbers(json.bb);
	// dot puts the origin at the bottom left; the canvas at the top left.
	const point = (x: number, y: number): GraphLayoutPoint => ({ x: round(x), y: round(height - y) });
	const centers = new Map<string, GraphLayoutPoint>();
	const clusters = new Map<string, { bb: string }>();
	for (const object of json.objects ?? []) {
		if (object.bb && object.name.startsWith("cluster_")) clusters.set(object.name, { bb: object.bb });
		else if (object.pos) {
			const [x = 0, y = 0] = numbers(object.pos);
			centers.set(object.name, point(x, y));
		}
	}
	const nodes = input.nodes.map((node) => {
		const size = measureGraphNode(node);
		const center = centers.get(node.graph_node_id) ?? { x: size.width / 2, y: size.height / 2 };
		return {
			graph_node_id: node.graph_node_id,
			x: round(center.x - size.width / 2),
			y: round(center.y - size.height / 2),
			width: size.width,
			height: size.height,
		};
	});
	const edgeById = new Map((json.edges ?? []).flatMap((edge) => (edge.id ? [[edge.id, edge]] : [])));
	const edges = input.edges.map((edge) => {
		const laidOut = edgeById.get(edge.edge_id);
		const route = laidOut?.pos ? parseSpline(laidOut.pos, point) : undefined;
		if (!route || route.spline.length < 4 || (route.spline.length - 1) % 3 !== 0) return { edge_id: edge.edge_id };
		const [labelX, labelY] = laidOut?.lp ? numbers(laidOut.lp) : [];
		return {
			edge_id: edge.edge_id,
			spline: route.spline,
			...(route.arrowTip ? { arrow_tip: route.arrowTip } : {}),
			...(labelX !== undefined && labelY !== undefined ? { label_point: point(labelX, labelY) } : {}),
		};
	});
	const regions = input.regions.flatMap((region, at) => {
		const cluster = clusters.get(`cluster_${at}`);
		if (!cluster) return [];
		const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = numbers(cluster.bb);
		return [{ region_id: region.region_id, x: round(x1), y: round(height - y2), width: round(x2 - x1), height: round(y2 - y1) }];
	});
	return { nodes, edges, regions };
}

/** "e,x,y x0,y0 x1,y1 …": an optional arrow tip, then 3n+1 cubic bezier points. */
function parseSpline(
	pos: string,
	point: (x: number, y: number) => GraphLayoutPoint,
): { spline: GraphLayoutPoint[]; arrowTip?: GraphLayoutPoint } {
	// Several splines (";"-separated) appear only for edges dot could not route as one; keep the first.
	const tokens = (pos.split(";")[0] ?? "").trim().split(/\s+/);
	const spline: GraphLayoutPoint[] = [];
	let arrowTip: GraphLayoutPoint | undefined;
	for (const token of tokens) {
		if (token.startsWith("s,")) continue;
		const [x, y] = numbers(token.startsWith("e,") ? token.slice(2) : token);
		if (x === undefined || y === undefined) continue;
		if (token.startsWith("e,")) arrowTip = point(x, y);
		else spline.push(point(x, y));
	}
	return { spline, ...(arrowTip ? { arrowTip } : {}) };
}

function numbers(text: string): number[] {
	return text.split(",").map(Number).filter(Number.isFinite);
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

function inches(pixels: number): string {
	return (pixels / 72).toFixed(4);
}

function quote(text: string): string {
	return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ")}"`;
}
