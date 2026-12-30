import { ReactFlowProvider } from "@xyflow/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GraphCanvasDTO, GraphVisualNodeDTO } from "../../../../../graphCanvas";
import { GraphCanvasNode } from "../../../../../webUI/graphs/graphCanvasNode";
import type { GraphNodeData } from "../../../../../webUI/graphs/graphCanvasElements";
import {
	groupFlowRunNodesBySubgraph,
	hasSubgraphNodes,
	projectPlaybackOntoSubgraphCards,
	projectRunningIdsToVisibleLevel,
	projectSubgraphCanvasView,
} from "../../../../../webUI/graphs/subgraphCanvasProjection";
import type { PlaybackFrame } from "../../../../../webUI/graphs/graphPlayback";
import type { NodeRunSummaryDTO } from "../../../../../server";

function nodeRef(graphNodeId: string) {
	return {
		kind: "graph_node" as const,
		session_id: "sess_ui_1",
		graph_version_id: "snap_parent_1",
		graph_node_id: graphNodeId,
	};
}

function makeNestedSubgraphCanvas(options: { waitingInner?: boolean; failedInner?: boolean } = {}): GraphCanvasDTO {
	const nodes: GraphVisualNodeDTO[] = [
		{
			graph_node_id: "start_1",
			node_kind: "StartNode",
			label: "Start",
			shape: "rounded",
			target_ref: nodeRef("start_1"),
			scope_refs: [],
			runtime: { status: "succeeded", execution_state: "completed" },
		},
		{
			graph_node_id: "review_1__enter",
			node_kind: "TypeScriptNode",
			label: "Enter review_1",
			shape: "rectangle",
			target_ref: nodeRef("review_1__enter"),
			scope_refs: [],
			runtime: { status: "succeeded", execution_state: "completed" },
			subgraph_boundary: {
				role: "enter",
				call_site_id: "review_1",
				call_path: ["review_1"],
				target_graph_id: "graph_review",
				target_graph_name: "Code Review",
				target_preview_id: "gpv_review_v1",
				target_snapshot_id: "snap_review_v1",
			},
		},
		{
			graph_node_id: "review_1__reviewer",
			node_kind: "AINode",
			label: "Reviewer",
			shape: "rectangle",
			target_ref: nodeRef("review_1__reviewer"),
			scope_refs: [],
			runtime: options.waitingInner
				? { status: "waiting_input", execution_state: "ran", current: true, needs_user_input: true }
				: options.failedInner
					? { status: "failed", execution_state: "failed" }
					: { status: "running", execution_state: "ran", current: true, started: true },
			subgraph_origin: {
				call_site_id: "review_1",
				call_path: ["review_1"],
				source_graph_id: "graph_review",
				source_graph_name: "Code Review",
				source_preview_id: "gpv_review_v1",
				source_snapshot_id: "snap_review_v1",
				source_node_id: "reviewer",
			},
		},
		{
			graph_node_id: "review_1__sec_1__enter",
			node_kind: "TypeScriptNode",
			label: "Enter sec_1",
			shape: "rectangle",
			target_ref: nodeRef("review_1__sec_1__enter"),
			scope_refs: [],
			subgraph_boundary: {
				role: "enter",
				call_site_id: "sec_1",
				call_path: ["review_1", "sec_1"],
				target_graph_id: "graph_security",
				target_graph_name: "Security Check",
				target_preview_id: "gpv_sec_v1",
				target_snapshot_id: "snap_sec_v1",
			},
		},
		{
			graph_node_id: "review_1__sec_1__scan",
			node_kind: "ShellNode",
			label: "Scan secrets",
			shape: "rectangle",
			target_ref: nodeRef("review_1__sec_1__scan"),
			scope_refs: [],
			subgraph_origin: {
				call_site_id: "sec_1",
				call_path: ["review_1", "sec_1"],
				source_graph_id: "graph_security",
				source_graph_name: "Security Check",
				source_preview_id: "gpv_sec_v1",
				source_snapshot_id: "snap_sec_v1",
				source_node_id: "scan",
			},
		},
		{
			graph_node_id: "review_1__sec_1__exit",
			node_kind: "TypeScriptNode",
			label: "Exit sec_1",
			shape: "rectangle",
			target_ref: nodeRef("review_1__sec_1__exit"),
			scope_refs: [],
			subgraph_boundary: {
				role: "exit",
				call_site_id: "sec_1",
				call_path: ["review_1", "sec_1"],
				target_graph_id: "graph_security",
				target_graph_name: "Security Check",
				target_preview_id: "gpv_sec_v1",
				target_snapshot_id: "snap_sec_v1",
			},
		},
		{
			graph_node_id: "review_1__exit",
			node_kind: "TypeScriptNode",
			label: "Exit review_1",
			shape: "rectangle",
			target_ref: nodeRef("review_1__exit"),
			scope_refs: [],
			subgraph_boundary: {
				role: "exit",
				call_site_id: "review_1",
				call_path: ["review_1"],
				target_graph_id: "graph_review",
				target_graph_name: "Code Review",
				target_preview_id: "gpv_review_v1",
				target_snapshot_id: "snap_review_v1",
			},
		},
		{
			graph_node_id: "end_1",
			node_kind: "EndNode",
			label: "End",
			shape: "rounded",
			target_ref: nodeRef("end_1"),
			scope_refs: [],
		},
	];
	return {
		graph_version_id: "snap_parent_1",
		flow_run_id: "fr_ui_1",
		view: "flow_run",
		nodes,
		edges: [
			{ edge_id: "e1", from_node_id: "start_1", to_node_id: "review_1__enter", kind: "execution", style_role: "execution" },
			{ edge_id: "e2", from_node_id: "review_1__enter", to_node_id: "review_1__reviewer", kind: "execution", style_role: "execution" },
			{ edge_id: "e3", from_node_id: "review_1__reviewer", to_node_id: "review_1__sec_1__enter", kind: "execution", style_role: "execution" },
			{ edge_id: "e4", from_node_id: "review_1__sec_1__enter", to_node_id: "review_1__sec_1__scan", kind: "execution", style_role: "execution" },
			{ edge_id: "e5", from_node_id: "review_1__sec_1__scan", to_node_id: "review_1__sec_1__exit", kind: "execution", style_role: "execution" },
			{ edge_id: "e6", from_node_id: "review_1__sec_1__exit", to_node_id: "review_1__exit", kind: "execution", style_role: "execution" },
			{ edge_id: "e7", from_node_id: "review_1__exit", to_node_id: "end_1", kind: "execution", style_role: "execution" },
		],
		variables: [],
		layout: {
			engine: "deterministic_layered",
			direction: "down",
			graph_hash: "hash_ui_1",
			cache_key: "cache_ui_1",
			nodes: nodes.map((n, index) => ({
				graph_node_id: n.graph_node_id,
				x: 100,
				y: index * 120,
				width: 180,
				height: 90,
			})),
		},
	};
}

describe("WebUI subgraph canvas folding, drill-down breadcrumbs, inline expand, waiting chain, and timeline grouping", () => {
	it("returns ordinary non-subgraph canvas untouched", () => {
		const plain: GraphCanvasDTO = {
			...makeNestedSubgraphCanvas(),
			nodes: makeNestedSubgraphCanvas().nodes.filter((n) => !n.subgraph_boundary && !n.subgraph_origin),
			edges: [],
		};
		expect(hasSubgraphNodes(plain)).toBe(false);
		const projected = projectSubgraphCanvasView(plain);
		expect(projected.hasSubgraphs).toBe(false);
		expect(projected.graph).toBe(plain);
	});

	it("folds nested subgraphs into a single double-layer card at root and surfaces inner waiting_input blocker", () => {
		const canvas = makeNestedSubgraphCanvas({ waitingInner: true });
		const projected = projectSubgraphCanvasView(canvas);
		expect(projected.hasSubgraphs).toBe(true);
		expect(projected.breadcrumbs).toEqual([]);
		expect(projected.graph.nodes.map((n) => n.graph_node_id)).toEqual([
			"start_1",
			"end_1",
			"subgraph_card:review_1",
		]);
		const card = projected.graph.nodes.find((n) => n.graph_node_id === "subgraph_card:review_1")!;
		expect(card.node_kind).toBe("GraphCall");
		expect(card.runtime?.needs_user_input).toBe(true);
		expect(card.subgraph_call_summary?.blocked_reason).toContain("reviewer");
		expect(card.subgraph_call_summary?.target_graph_name).toBe("Code Review");
		expect(projected.graph.edges.map((e) => `${e.from_node_id}->${e.to_node_id}`)).toEqual([
			"start_1->subgraph_card:review_1",
			"subgraph_card:review_1->end_1",
		]);

		// Render folded card via GraphCanvasNode and verify double-layer class + real waiting text!
		const data: GraphNodeData = {
			node: card,
			flowStatus: "waiting_input",
			focusState: "normal",
			selection: null,
			onGuard: () => {},
		};
		const html = renderToStaticMarkup(
			<ReactFlowProvider>
				<GraphCanvasNode
					id={card.graph_node_id}
					data={data}
					type="nimblingsNode"
					selected={false}
					draggable
					selectable
					deletable
					dragging={false}
					zIndex={0}
					isConnectable={false}
					positionAbsoluteX={0}
					positionAbsoluteY={0}
				/>
			</ReactFlowProvider>,
		);
		expect(html).toContain("graph-node-subgraph-call");
		expect(html).toContain("Code Review");
		expect(html).toContain("Waiting for user input at reviewer");
	});

	it("supports nested breadcrumb drill-down and inline expansion", () => {
		const canvas = makeNestedSubgraphCanvas();
		// Drill into review_1 -> inner sec_1 stays folded as a child card!
		const level1 = projectSubgraphCanvasView(canvas, { drillPath: ["review_1"] });
		expect(level1.breadcrumbs).toHaveLength(1);
		expect(level1.breadcrumbs[0]).toMatchObject({
			callSiteId: "review_1",
			targetGraphName: "Code Review",
		});
		expect(level1.graph.nodes.map((n) => n.graph_node_id)).toContain("review_1__reviewer");
		expect(level1.graph.nodes.map((n) => n.graph_node_id)).toContain("subgraph_card:review_1/sec_1");
		expect(level1.graph.nodes.map((n) => n.graph_node_id)).not.toContain("review_1__sec_1__scan");

		// Drill into nested review_1 > sec_1 -> shows inner scan node & 2 breadcrumbs!
		const level2 = projectSubgraphCanvasView(canvas, { drillPath: ["review_1", "sec_1"] });
		expect(level2.breadcrumbs).toHaveLength(2);
		expect(level2.breadcrumbs[1]).toMatchObject({
			callSiteId: "sec_1",
			targetGraphName: "Security Check",
		});
		expect(level2.graph.nodes.map((n) => n.graph_node_id)).toContain("review_1__sec_1__scan");

		// Inline expand at root expands review_1 & review_1/sec_1 in place!
		const expanded = projectSubgraphCanvasView(canvas, {
			expandedCallSites: new Set(["review_1", "review_1/sec_1"]),
		});
		expect(expanded.graph.nodes.map((n) => n.graph_node_id)).toContain("start_1");
		expect(expanded.graph.nodes.map((n) => n.graph_node_id)).toContain("review_1__reviewer");
		expect(expanded.graph.nodes.map((n) => n.graph_node_id)).toContain("review_1__sec_1__scan");
		expect(expanded.graph.nodes.map((n) => n.graph_node_id)).toContain("end_1");
	});

	it("groups FlowRun timeline node runs by CallSite -> Visit #N -> NodeRuns", () => {
		const canvas = makeNestedSubgraphCanvas();
		const mkRun = (id: string, graphNodeId: string, attempt = 1): NodeRunSummaryDTO =>
			({
				node_run_id: id,
				graph_node_id: graphNodeId,
				attempt,
				status: "succeeded",
			}) as NodeRunSummaryDTO;
		const groups = groupFlowRunNodesBySubgraph(canvas, [
			mkRun("nr_0", "start_1"),
			mkRun("nr_1", "review_1__enter", 1),
			mkRun("nr_2", "review_1__reviewer", 1),
			mkRun("nr_3", "review_1__exit", 1),
			mkRun("nr_4", "review_1__enter", 2),
			mkRun("nr_5", "review_1__reviewer", 2),
			mkRun("nr_6", "review_1__exit", 2),
		]);
		expect(groups).toHaveLength(1);
		expect(groups[0]!.callSiteId).toBe("review_1");
		expect(groups[0]!.visits).toHaveLength(2);
		expect(groups[0]!.visits[0]!.visitOrdinal).toBe(1);
		expect(groups[0]!.visits[0]!.nodeRuns.map((r) => r.node_run_id)).toEqual(["nr_1", "nr_2", "nr_3"]);
		expect(groups[0]!.visits[1]!.visitOrdinal).toBe(2);
		expect(groups[0]!.visits[1]!.nodeRuns.map((r) => r.node_run_id)).toEqual(["nr_4", "nr_5", "nr_6"]);
	});

	it("maps expanded node ids to current-level visible targets and exposes drilled visit enter node & running step hint", () => {
		const canvas = makeNestedSubgraphCanvas();
		const root = projectSubgraphCanvasView(canvas);
		// At root, internal running node maps to its folded card, keeping Follow strictly on the current level.
		expect(root.visibleNodeIdByExpandedId.get("review_1__reviewer")).toBe("subgraph_card:review_1");
		expect(root.visibleNodeIdByExpandedId.get("review_1__sec_1__scan")).toBe("subgraph_card:review_1");
		expect(root.visibleNodeIdByExpandedId.get("start_1")).toBe("start_1");
		expect(root.activeEnterNodeId).toBeUndefined();
		expect(root.drilledTarget).toBeUndefined();
		const rootCard = root.graph.nodes.find((n) => n.graph_node_id === "subgraph_card:review_1")!;
		expect(rootCard.subgraph_call_summary?.active_node_label).toBe("Reviewer");

		// When drilled into review_1, review_1__reviewer maps to itself, nested scan maps to child card,
		// and outer root start_1 is NOT mapped (Follow stays on this level rather than kicking the user out).
		const level1 = projectSubgraphCanvasView(canvas, { drillPath: ["review_1"] });
		expect(level1.visibleNodeIdByExpandedId.get("review_1__reviewer")).toBe("review_1__reviewer");
		expect(level1.visibleNodeIdByExpandedId.get("review_1__sec_1__scan")).toBe("subgraph_card:review_1/sec_1");
		expect(level1.visibleNodeIdByExpandedId.get("start_1")).toBeUndefined();
		expect(level1.activeEnterNodeId).toBe("review_1__enter");
		expect(level1.drilledTarget).toEqual({
			targetGraphId: "graph_review",
			targetGraphName: "Code Review",
			callPath: ["review_1"],
			callPathKey: "review_1",
		});
	});

	it("preserves original edge_ids, supports partial 3-level inline expansion, clamps invalid drillPath, and projects playback + stable Follow keys onto folded cards", () => {
		const canvas = makeNestedSubgraphCanvas();

		// 1. Original boundary edge_ids are preserved on folded cards (not renamed to "folded:...")
		const root = projectSubgraphCanvasView(canvas, { visitCounts: new Map([["review_1__enter", 2]]) });
		expect(root.graph.edges.map((e) => e.edge_id)).toEqual(["e1", "e7"]);
		const rootCard = root.graph.nodes.find((n) => n.graph_node_id === "subgraph_card:review_1")!;
		expect(rootCard.subgraph_call_summary?.visit_count).toBe(2);
		expect(rootCard.subgraph_call_summary?.enter_node_id).toBe("review_1__enter");

		// 2. Partial inline expand: expanding ONLY review_1 reveals review_1__reviewer while keeping review_1/sec_1 folded!
		const partial = projectSubgraphCanvasView(canvas, {
			expandedCallSites: new Set(["review_1"]),
		});
		expect(partial.graph.nodes.map((n) => n.graph_node_id)).toContain("review_1__reviewer");
		expect(partial.graph.nodes.map((n) => n.graph_node_id)).toContain("subgraph_card:review_1/sec_1");
		expect(partial.graph.nodes.map((n) => n.graph_node_id)).not.toContain("review_1__sec_1__scan");

		// 3. Invalid drillPath (e.g. V1 -> V2 removed a call site) clamps safely back to deepest valid ancestor instead of empty canvas
		const clamped = projectSubgraphCanvasView(canvas, {
			drillPath: ["review_1", "deleted_call_site"],
		});
		expect(clamped.effectiveDrillPath).toEqual(["review_1"]);
		expect(clamped.graph.nodes.length).toBeGreaterThan(0);

		// 4. Playback frame states project onto folded cards (running/waiting/failed/done + enter visit_no,
		//    and a succeeded exit overrides an earlier consumed branch failure!)
		const frame: PlaybackFrame = {
			nodes: new Map([
				["review_1__enter", { node_run_id: "nr_e", state: "done", status: "succeeded", visit_no: 2 }],
				["review_1__reviewer", { node_run_id: "nr_r", state: "running", status: "waiting_input", visit_no: 2 }],
			]),
			moving: [],
			travelled: new Set(),
			arrivals: new Map(),
			caption: "Waiting for input",
		};
		const projectedPlayback = projectPlaybackOntoSubgraphCards(root.graph, frame);
		expect(projectedPlayback.nodes.get("subgraph_card:review_1")).toMatchObject({
			state: "running",
			status: "waiting_input",
			visit_no: 2,
		});
		expect(projectedPlayback.visitCounts.get("subgraph_card:review_1")).toBe(2);

		const exitedPlayback = projectPlaybackOntoSubgraphCards(root.graph, {
			nodes: new Map([
				["review_1__enter", { node_run_id: "nr_e", state: "done", status: "succeeded", visit_no: 1 }],
				["review_1__reviewer", { node_run_id: "nr_r", state: "failed", status: "failed", visit_no: 1 }],
				["review_1__exit", { node_run_id: "nr_x", state: "done", status: "succeeded", visit_no: 1 }],
			]),
			moving: [],
			travelled: new Set(),
			arrivals: new Map(),
			caption: "Exited",
		});
		expect(exitedPlayback.nodes.get("subgraph_card:review_1")).toMatchObject({
			state: "done",
			visit_no: 1,
		});

		// 5. Follow key for a folded card stays stable across inner node transitions, and changes on outer loop re-entry!
		const stepA = projectRunningIdsToVisibleLevel({
			rawRunningIds: ["review_1__reviewer"],
			visibleNodeIdByExpandedId: root.visibleNodeIdByExpandedId,
			visitCounts: new Map([["review_1__enter", 1], ["review_1__reviewer", 1]]),
			cardEnterNodeIdByCardId: root.cardEnterNodeIdByCardId,
		});
		const stepB = projectRunningIdsToVisibleLevel({
			rawRunningIds: ["review_1__sec_1__scan"],
			visibleNodeIdByExpandedId: root.visibleNodeIdByExpandedId,
			visitCounts: new Map([["review_1__enter", 1], ["review_1__sec_1__scan", 1]]),
			cardEnterNodeIdByCardId: root.cardEnterNodeIdByCardId,
		});
		const reentry = projectRunningIdsToVisibleLevel({
			rawRunningIds: ["review_1__reviewer"],
			visibleNodeIdByExpandedId: root.visibleNodeIdByExpandedId,
			visitCounts: new Map([["review_1__enter", 2], ["review_1__reviewer", 2]]),
			cardEnterNodeIdByCardId: root.cardEnterNodeIdByCardId,
		});
		expect(stepA.visibleIds).toEqual(["subgraph_card:review_1"]);
		expect(stepA.followKey).toBe(stepB.followKey);
		expect(reentry.followKey).not.toBe(stepA.followKey);
	});

	it("aggregates folded card runtime with invocation awareness (consumed failure < succeeded exit, active re-entry > stale failure, cancelled = failed)", () => {
		const canvas = makeNestedSubgraphCanvas();
		const byId = new Map(canvas.nodes.map((n) => [n.graph_node_id, n] as const));
		// Consumed earlier failure inside review_1 followed by succeeded SubgraphExit at same visit -> succeeded!
		byId.get("review_1__enter")!.runtime = { execution_state: "completed", status: "succeeded" };
		byId.get("review_1__reviewer")!.runtime = { execution_state: "failed", status: "failed" };
		byId.get("review_1__exit")!.runtime = { execution_state: "completed", status: "succeeded" };
		const succeededView = projectSubgraphCanvasView(canvas, {
			visitCounts: new Map([["review_1__enter", 1], ["review_1__exit", 1]]),
		});
		const card1 = succeededView.graph.nodes.find((n) => n.graph_node_id === "subgraph_card:review_1")!;
		expect(card1.runtime?.status).toBe("succeeded");
		expect(card1.subgraph_call_summary?.blocked_reason).toBeUndefined();

		// Active re-entry (enterVisits=2 > exitVisits=1) with only a ready/queued member STILL outranks stale failure!
		byId.get("review_1__sec_1__scan")!.runtime = { execution_state: "not_run", status: "ready", current: true };
		const reentryView = projectSubgraphCanvasView(canvas, {
			visitCounts: new Map([["review_1__enter", 2], ["review_1__exit", 1]]),
		});
		const card2 = reentryView.graph.nodes.find((n) => n.graph_node_id === "subgraph_card:review_1")!;
		expect(card2.runtime?.status).toBe("running");
		expect(card2.subgraph_call_summary?.blocked_reason).toBeUndefined();

		// Cancelled member without succeeded exit aggregates as failed/cancelled (never silent not_run)
		byId.get("review_1__sec_1__scan")!.runtime = { execution_state: "failed", status: "cancelled" };
		byId.get("review_1__reviewer")!.runtime = { execution_state: "completed", status: "succeeded" };
		byId.get("review_1__exit")!.runtime = undefined;
		const cancelledView = projectSubgraphCanvasView(canvas, {
			visitCounts: new Map([["review_1__enter", 1]]),
		});
		const card3 = cancelledView.graph.nodes.find((n) => n.graph_node_id === "subgraph_card:review_1")!;
		expect(card3.runtime?.execution_state).toBe("failed");
		expect(card3.runtime?.status).toBe("cancelled");
	});
});
