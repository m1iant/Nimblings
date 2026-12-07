import { describe, expect, it } from "vitest";
import type { GraphCanvasDTO } from "../../../../../graphCanvas";
import { graphSvg, wrapText } from "../../../../../webUI/graphs/graphSvgExport";
import { svgFileName } from "../../../../../webUI/graphs/graphCanvasView";

const measure = (text: string, fontSize: number) => [...text].length * fontSize * 0.6;

function graph(): Pick<GraphCanvasDTO, "nodes" | "edges" | "regions" | "layout"> {
	const node = (graphNodeId: string, nodeKind: string, shape: string, label: string, extra: object = {}) =>
		({ graph_node_id: graphNodeId, node_kind: nodeKind, shape, label, scope_refs: [], ...extra }) as unknown as GraphCanvasDTO["nodes"][number];
	return {
		nodes: [
			node("start", "StartNode", "rounded", "Begin"),
			node("write", "AINode", "rectangle", "Write <draft> & check", {
				guards: [{ port: "out" }],
				scope_refs: [{ kind: "teammate", session_id: "s", teammate_id: "writer" }],
			}),
			node("review", "DecisionNode", "diamond", "Good enough?"),
			node("end", "EndNode", "rounded", "Done"),
		],
		edges: [
			{ edge_id: "e1", from_node_id: "start", to_node_id: "write", kind: "execution" },
			{ edge_id: "e2", from_node_id: "write", to_node_id: "review", kind: "execution" },
			{ edge_id: "e3", from_node_id: "review", to_node_id: "write", kind: "execution", label: "revise", back_edge: true },
			{ edge_id: "e4", from_node_id: "review", to_node_id: "end", kind: "execution", label: "ok" },
		] as unknown as GraphCanvasDTO["edges"],
		regions: [{ region_id: "loop:write", kind: "loop", title: "Write until good", first_node_id: "write", node_ids: ["write", "review"], depth: 0 }],
		layout: {
			engine: "graphviz_dot", direction: "down", graph_hash: "h", cache_key: "k",
			nodes: [
				{ graph_node_id: "start", x: 35, y: 0, width: 150, height: 44 },
				{ graph_node_id: "write", x: -14, y: 100, width: 248, height: 64 },
				{ graph_node_id: "review", x: 48, y: 200, width: 124, height: 124 },
				{ graph_node_id: "end", x: 35, y: 380, width: 150, height: 44 },
			],
			edges: [
				{ edge_id: "e1", spline: [{ x: 110, y: 44 }, { x: 110, y: 60 }, { x: 110, y: 80 }, { x: 110, y: 96 }], arrow_tip: { x: 110, y: 100 } },
				{ edge_id: "e3", spline: [{ x: 172, y: 262 }, { x: 240, y: 240 }, { x: 240, y: 140 }, { x: 222, y: 132 }], arrow_tip: { x: 220, y: 132 }, label_point: { x: 245, y: 200 } },
			],
			regions: [{ region_id: "loop:write", x: -20, y: 70, width: 290, height: 270 }],
		} as unknown as GraphCanvasDTO["layout"],
	};
}

describe("Graph SVG export", () => {
	it("draws the laid-out cards, curves, loop box and portrait as one standalone SVG", () => {
		const svg = graphSvg(graph(), { measure, avatarHref: (id) => (id === "writer" ? "data:image/webp;base64,AAAA" : undefined) });
		expect(svg.startsWith(`<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"`)).toBe(true);
		expect(svg).toContain(`<path d="M110,44 C110,60 110,80 110,96 L110,100"`);
		// An edge with no route (the fallback layout) still connects its cards; an execution edge is solid grey
		// and its arrowhead takes the destination's type hue (AINode purple).
		expect(svg).toContain(`<path d="M110,164 L110,200" fill="none" stroke="#7d8797" stroke-width="1.7" marker-end="url(#graph-svg-6577a8)"/>`);
		expect(svg).toContain(`marker-end="url(#graph-svg-8a6cc9)"`);
		expect(svg).toContain(`<marker id="graph-svg-8a6cc9"`);
		// Only the loop's return is dashed, in blue, with a blue arrowhead.
		expect(svg).toContain(`stroke="#3d74c4" stroke-width="1.7" stroke-dasharray="6 5" marker-end="url(#graph-svg-3d74c4)"/>`);
		expect(svg).toContain(">↻ Write until good</text>");
		expect(svg).toContain(">revise</text>");
		expect(svg).toContain("Write &lt;draft&gt; &amp; check");
		// The card: a tinted type icon, then the bound Teammate's portrait (opaque, 22px), then the type in
		// small grey text above the left-aligned title.
		const write = svg.slice(svg.indexOf(`<g data-node-id="write">`), svg.indexOf("</g>", svg.indexOf(`<g data-node-id="write">`)));
		expect(write).toContain(`fill="#8a6cc9" fill-opacity="0.14"`);
		const image = /<image href="data:image\/webp;base64,AAAA" x="([\d.-]+)" y="([\d.-]+)" width="22" height="22"\/>/.exec(write);
		expect(image).not.toBeNull();
		expect(write).toContain(`fill="#8a94a3">AINode</text>`);
		const title = /<text x="([\d.-]+)" y="[\d.-]+" font-size="13" font-weight="600" fill="#1f2937">Write &lt;draft&gt; &amp; check<\/text>/.exec(write);
		expect(Number(title?.[1])).toBeGreaterThan(Number(image?.[1]) + 22);
		expect(svg).not.toMatch(/\sopacity="/);
		expect(svg).toContain(">Out guard</text>");
		expect(svg).toContain(`viewBox="-50 -30 350 484"`);
		// Titles and labels come after every node, so no card covers them.
		expect(svg.indexOf(">↻ Write until good<")).toBeGreaterThan(svg.lastIndexOf("<g data-node-id="));
	});

	it("wraps Latin by words, CJK anywhere, and ends a cut last line with …", () => {
		expect(wrapText("Check original source and build actual assets", 120, 2, (text) => text.length * 6)).toEqual(["Check original", "source and build…"]);
		expect(wrapText("アイウエオカキクケコサ", 60, 2, (text) => [...text].length * 12)).toEqual(["アイウエオ", "カキクケ…"]);
		expect(wrapText("Short", 120, 2, (text) => text.length * 6)).toEqual(["Short"]);
	});

	it("names the file after the Graph without characters file systems reject", () => {
		expect(svgFileName("Release: v2/beta? V3")).toBe("Release- v2-beta- V3.svg");
		expect(svgFileName("  ")).toBe("graph.svg");
	});
});
