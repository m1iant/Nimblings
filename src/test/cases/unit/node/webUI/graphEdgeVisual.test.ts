import { Position } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import type { GraphVisualEdgeDTO } from "../../../../../graphCanvas";
import {
	GRAPH_EDGE_COLORS,
	graphEdgeColor,
	graphEdgePaletteRole,
	graphEdgePath,
} from "../../../../../webUI/graphs/graphEdgeVisual";

function edge(
	overrides: Partial<GraphVisualEdgeDTO> = {},
): GraphVisualEdgeDTO {
	return { edge_id: "edge_test", from_node_id: "source", to_node_id: "target", kind: "execution", style_role: "execution", ...overrides };
}

describe("Graph edge visual language", () => {
	it("draws one execution connection style and distinguishes loop returns independently", () => {
		const ordinary = edge();
		const selected = edge({ input_name: "message", condition: { kind: "decision_case", value: "repair" } });
		const back = edge({ label: "retry", back_edge: true });
		expect(new Set(Object.values(GRAPH_EDGE_COLORS))).toEqual(new Set(["#7d8797", "#3d74c4"]));
		expect(graphEdgePaletteRole(ordinary)).toBe("execution");
		expect(graphEdgePaletteRole(selected)).toBe("execution");
		expect(graphEdgeColor(selected)).toBe(graphEdgeColor(ordinary));
		expect(graphEdgePaletteRole(back)).toBe("back");
		expect(graphEdgeColor(back)).toBe(GRAPH_EDGE_COLORS.back);
	});
});

describe("Graph edge path geometry", () => {
	it("uses a simple Bezier for a direct edge", () => {
		const [path, labelX, labelY] = graphEdgePath({
			sourceX: 0,
			sourceY: 40,
			sourcePosition: Position.Right,
			targetX: 240,
			targetY: 120,
			targetPosition: Position.Left,
			usesLayoutRoute: true,
		});
		expect(path).toContain("C");
		expect(path).not.toMatch(/[LQ]/);
		expect([labelX, labelY].every(Number.isFinite)).toBe(true);
	});

	it("builds a visibly smooth multi-point route instead of tiny rounded lines", () => {
		const [path, labelX, labelY] = graphEdgePath({
			sourceX: 0,
			sourceY: 0,
			sourcePosition: Position.Right,
			targetX: 320,
			targetY: 40,
			targetPosition: Position.Left,
			bendPoints: [
				{ x: 100, y: 0 },
				{ x: 100, y: 160 },
				{ x: 260, y: 160 },
				{ x: 260, y: 40 },
			],
			usesLayoutRoute: true,
		});
		expect(path.startsWith("M 0 0 C ")).toBe(true);
		expect(path.endsWith("320 40")).toBe(true);
		expect(path.match(/ C /g)?.length).toBeGreaterThanOrEqual(7);
		expect(path).not.toMatch(/[LQ]/);
		expect(labelX).toBeGreaterThan(80);
		expect(labelX).toBeLessThan(280);
		expect(labelY).toBeGreaterThan(100);
	});

	it("preserves a backward loop corridor rather than flattening it", () => {
		const [path, labelX, labelY] = graphEdgePath({
			sourceX: 360,
			sourceY: 80,
			sourcePosition: Position.Left,
			targetX: 80,
			targetY: 80,
			targetPosition: Position.Right,
			bendPoints: [
				{ x: 320, y: 80 },
				{ x: 320, y: -100 },
				{ x: 40, y: -100 },
				{ x: 40, y: 80 },
			],
			usesLayoutRoute: true,
		});
		expect(path.match(/ C /g)?.length).toBeGreaterThanOrEqual(7);
		expect(path.endsWith("80 80")).toBe(true);
		expect(labelX).toBeGreaterThan(40);
		expect(labelX).toBeLessThan(320);
		expect(labelY).toBeLessThan(-60);
	});

	it("handles duplicate, invalid, collinear, and very short route points", () => {
		const [path, labelX, labelY] = graphEdgePath({
			sourceX: 10,
			sourceY: 10,
			sourcePosition: Position.Right,
			targetX: 10.03,
			targetY: 10.03,
			targetPosition: Position.Left,
			bendPoints: [
				{ x: Number.NaN, y: 10 },
				{ x: 10, y: 10 },
				{ x: 10.005, y: 10.005 },
				{ x: Number.POSITIVE_INFINITY, y: 10 },
			],
			usesLayoutRoute: true,
		});
		expect(path).not.toMatch(/NaN|Infinity/);
		expect(path).toContain("C");
		expect([labelX, labelY].every(Number.isFinite)).toBe(true);
	});

	it("draws the layout's own bezier route as is, ending at the arrow tip, with the label where the layout put it", () => {
		const spline = [{ x: 100, y: 0 }, { x: 100, y: 40 }, { x: 160, y: 60 }, { x: 160, y: 100 }, { x: 160, y: 140 }, { x: 120, y: 160 }, { x: 120, y: 190 }];
		const [path, labelX, labelY] = graphEdgePath({
			sourceX: 0, sourceY: 0, sourcePosition: Position.Bottom,
			targetX: 0, targetY: 0, targetPosition: Position.Top,
			spline, arrowTip: { x: 120, y: 200 }, labelPoint: { x: 175, y: 95 },
			usesLayoutRoute: true,
		});
		expect(path).toBe("M 100 0 C 100 40 160 60 160 100 C 160 140 120 160 120 190 L 120 200");
		expect([labelX, labelY]).toEqual([175, 95]);
	});

	it("falls back to a direct curve when the route was not laid out for the current positions or is malformed", () => {
		const input = { sourceX: 0, sourceY: 0, sourcePosition: Position.Bottom, targetX: 0, targetY: 100, targetPosition: Position.Top };
		const spline = [{ x: 0, y: 0 }, { x: 0, y: 30 }, { x: 0, y: 60 }, { x: 0, y: 90 }];
		const [moved] = graphEdgePath({ ...input, spline, usesLayoutRoute: false });
		expect(moved).toBe("M0,0 C0,50 0,50 0,100");
		const [malformed] = graphEdgePath({ ...input, spline: spline.slice(0, 3), usesLayoutRoute: true });
		expect(malformed).toBe("M0,0 C0,50 0,50 0,100");
	});
});
