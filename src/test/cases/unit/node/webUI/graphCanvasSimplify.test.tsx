import { ReactFlowProvider } from "@xyflow/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GraphCanvasNode } from "../../../../../webUI/graphs/graphCanvasNode";
import { GraphCanvasToolbar } from "../../../../../webUI/graphs/graphCanvasView";
import type { GraphNodeData } from "../../../../../webUI/graphs/graphCanvasElements";

describe("concise Graph controls and visit marks", () => {
	it("keeps one complete zoom toolbar and moves secondary actions into More", () => {
		const html = renderToStaticMarkup(<ReactFlowProvider><GraphCanvasToolbar nodes={[]} onSelect={() => {}} onLocate={() => {}} onReset={() => {}} onExportSvg={async () => {}} /></ReactFlowProvider>);
		expect(html).toContain('aria-label="Zoom out"');
		expect(html).toContain('aria-label="Zoom in"');
		expect(html).toContain('aria-haspopup="menu"');
		expect(html).toContain('>More<');
		expect(html).not.toContain('aria-label="Reset layout"');
		expect(html).not.toContain('aria-label="Export SVG"');
		expect(html).not.toContain('aria-label="Playback"');
		expect(html).not.toContain('aria-label="Follow running nodes"');
	});

	it.each([1, 2, 7])("only marks repeated real visits (%i), retaining non-colour success evidence", visitNo => {
		const data: GraphNodeData = { node: { graph_node_id: "n", node_kind: "AINode", label: "Write", shape: "rectangle", scope_refs: [], target_ref: { kind: "graph_node", session_id: "s", graph_version_id: "v", graph_node_id: "n" }, runtime: { status: "succeeded", execution_state: "completed" } }, visitNo, flowStatus: "succeeded", focusState: "normal", selection: null, onGuard: () => {} };
		const html = renderToStaticMarkup(<ReactFlowProvider><GraphCanvasNode id="n" data={data} type="nimblingsNode" selected={false} draggable selectable deletable dragging={false} zIndex={0} isConnectable={false} positionAbsoluteX={0} positionAbsoluteY={0} /></ReactFlowProvider>);
		if (visitNo === 1) expect(html).not.toContain('class="graph-node-visit"');
		else expect(html).toContain(`>#${visitNo}</span>`);
		expect(html).toContain('aria-label="Completed"');
		expect(html).toContain("node-kind-icon");
	});
});
