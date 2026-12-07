import type { GraphRegionDTO } from "../../../../../graphCanvas";
import { describe, expect, it } from "vitest";
import type { GraphCanvasDTO } from "../../../../../graphCanvas";
import { graphRegionBoxes, mergedBranchLoops } from "../../../../../webUI/graphs/graphRegions";

const graph = {
	regions: [
		{ region_id: "loop:outer", kind: "loop", title: "Each batch", first_node_id: "a", node_ids: ["a", "b", "c"], depth: 0 },
		{ region_id: "loop:inner", kind: "loop", title: "Loop", first_node_id: "b", node_ids: ["b", "c"], parent_region_id: "loop:outer", depth: 1 },
	],
	layout: {
		engine: "graphviz_dot",
		direction: "down",
		graph_hash: "hash",
		cache_key: "key",
		nodes: [],
		regions: [
			{ region_id: "loop:outer", x: 0, y: 0, width: 500, height: 800 },
			{ region_id: "loop:inner", x: 20, y: 300, width: 400, height: 450 },
		],
	},
} satisfies Pick<GraphCanvasDTO, "regions" | "layout">;

const nodes = [
	{ id: "a", position: { x: 50, y: 50 }, width: 270, height: 170 },
	{ id: "b", position: { x: 50, y: 350 }, width: 270, height: 170 },
	{ id: "c", position: { x: 50, y: 560 }, width: 270, height: 170 },
];

describe("Graph region boxes", () => {
	it("keeps the layout's boxes while the nodes stay where the layout put them", () => {
		expect(graphRegionBoxes(graph, nodes, new Set())).toEqual(new Map([
			["loop:inner", { region_id: "loop:inner", x: 20, y: 300, width: 400, height: 450 }],
			["loop:outer", { region_id: "loop:outer", x: 0, y: 0, width: 500, height: 800 }],
		]));
	});

	it("wraps moved nodes and the regions inside, so a dragged node never leaves its loop", () => {
		const moved = nodes.map((node) => (node.id === "c" ? { ...node, position: { x: 900, y: 600 } } : node));
		const boxes = graphRegionBoxes(graph, moved, new Set(["c"]));
		// Inner: b and the moved c, padded 24 and 30 more on top for the title.
		expect(boxes.get("loop:inner")).toEqual({ x: 26, y: 296, width: 1168, height: 498 });
		// Outer: a plus the inner box.
		expect(boxes.get("loop:outer")).toEqual({ x: 2, y: -4, width: 1216, height: 822 });
	});
});

describe("a branch filled by one loop", () => {
	it("is merged into one frame only when the loop holds exactly the branch's nodes", () => {
		const region = (regionId: string, kind: "loop" | "branch" | "parallel", nodeIds: string[], parentRegionId?: string) =>
			({ region_id: regionId, kind, title: regionId, node_ids: nodeIds, depth: 0, ...(parentRegionId ? { parent_region_id: parentRegionId } : {}) }) as GraphRegionDTO;
		const regions = [
			region("parallel", "parallel", ["fork", "a1", "a2", "b1", "b2", "join"]),
			region("branch:a", "branch", ["a1", "a2"], "parallel"),
			region("loop:a", "loop", ["a1", "a2"], "branch:a"),
			region("branch:b", "branch", ["b1", "b2"], "parallel"),
			region("loop:b", "loop", ["b1"], "branch:b"),
		];
		const merged = mergedBranchLoops(regions);
		expect([...merged.entries()].map(([branch, loop]) => [branch, loop.region_id])).toEqual([["branch:a", "loop:a"]]);
	});
});
