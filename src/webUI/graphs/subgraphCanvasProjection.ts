import type {
	GraphCanvasDTO,
	GraphLayoutNodeDTO,
	GraphLayoutRegionDTO,
	GraphNodeRuntimeOverlayDTO,
	GraphRegionDTO,
	GraphVisualEdgeDTO,
	GraphVisualNodeDTO,
	GraphVisualSubgraphVariableBindingDTO,
} from "../../graphCanvas";
import type { FlowVariableDTO, NodeRunSummaryDTO } from "../../server";
import type { PlaybackFrame, PlaybackNodeState } from "./graphPlayback";

export type SubgraphBreadcrumb = {
	callSiteId: string;
	callPathKey: string;
	targetGraphName: string;
	targetPreviewId: string;
};

export type ActiveSubgraphContext = {
	parentGraphId: string;
	parentGraphVersionId?: string;
	parentGraphPreviewId?: string;
	parentFlowRunId?: string;
	targetGraphId: string;
	targetGraphName: string;
	callPath: string[];
	callPathKey: string;
	mode: "selected" | "drilled";
	/** Authoritative compiler local_name -> storage_name bindings from SubgraphEnter. */
	variableBindings?: readonly GraphVisualSubgraphVariableBindingDTO[];
	/** Live FlowRun variables from the exact open FlowRun (overrides latest-run session summary). */
	liveVariables?: readonly FlowVariableDTO[];
};

export type SubgraphCanvasProjectionResult = {
	graph: GraphCanvasDTO;
	hasSubgraphs: boolean;
	/** Validated drillPath clamped to the deepest call path still present in `graph`. */
	effectiveDrillPath: string[];
	breadcrumbs: SubgraphBreadcrumb[];
	allCallPathKeys: string[];
	/**
	 * Maps every expanded node ID belonging to the active view level (directly visible or folded
	 * into a card at this level) to its visible node ID on the canvas. Nodes outside `drillPath` are omitted.
	 */
	visibleNodeIdByExpandedId: ReadonlyMap<string, string>;
	/** Maps every folded card ID (`subgraph_card:...`) to its SubgraphEnter node ID. */
	cardEnterNodeIdByCardId: ReadonlyMap<string, string>;
	/** Maps every original edge ID that survived (directly or collapsed) to its visible edge ID. */
	visibleEdgeIdByOriginalEdgeId: ReadonlyMap<string, string>;
	/** The SubgraphEnter node ID for the active `drillPath` (when drilled in). */
	activeEnterNodeId?: string;
	/** Target subgraph identity for the active `drillPath` (when drilled in). */
	drilledTarget?: {
		targetGraphId: string;
		targetGraphName: string;
		callPath: string[];
		callPathKey: string;
		variableBindings?: readonly GraphVisualSubgraphVariableBindingDTO[];
	};
};

export type SubgraphTimelineGroup = {
	callSiteId: string;
	callPathKey: string;
	targetGraphName: string;
	visits: Array<{
		visitOrdinal: number;
		enterNodeRunId?: string;
		exitNodeRunId?: string;
		nodeRuns: NodeRunSummaryDTO[];
	}>;
};

export function hasSubgraphNodes(graph: GraphCanvasDTO): boolean {
	return graph.nodes.some((node) => Boolean(node.subgraph_boundary || node.subgraph_origin));
}

function nodeCallPath(node: GraphVisualNodeDTO): readonly string[] {
	if (node.subgraph_boundary) return node.subgraph_boundary.call_path;
	if (node.subgraph_origin) return node.subgraph_origin.call_path;
	return [];
}

function callPathStartsWith(path: readonly string[], prefix: readonly string[]): boolean {
	if (path.length < prefix.length) return false;
	for (let i = 0; i < prefix.length; i += 1) {
		if (path[i] !== prefix[i]) return false;
	}
	return true;
}

/**
 * Project an expanded GraphCanvasDTO into either:
 * - Collapsed GraphCall double-layer cards at the active drill depth (with real aggregated waiting/active state),
 * - Inline-expanded subgraphs for call sites present in `expandedCallSites`, or
 * - Drilled-in view for `drillPath` with breadcrumb trail.
 *
 * Returns the original `graph` untouched when no subgraph nodes exist.
 */
export function projectSubgraphCanvasView(
	graph: GraphCanvasDTO,
	options: {
		drillPath?: readonly string[];
		expandedCallSites?: ReadonlySet<string>;
		visitCounts?: ReadonlyMap<string, number>;
	} = {},
): SubgraphCanvasProjectionResult {
	const hasSubgraphs = hasSubgraphNodes(graph);
	if (!hasSubgraphs) {
		const visibleNodeIdByExpandedId = new Map<string, string>();
		for (const node of graph.nodes) {
			visibleNodeIdByExpandedId.set(node.graph_node_id, node.graph_node_id);
		}
		const visibleEdgeIdByOriginalEdgeId = new Map<string, string>();
		for (const edge of graph.edges) {
			visibleEdgeIdByOriginalEdgeId.set(edge.edge_id, edge.edge_id);
		}
		return {
			graph,
			hasSubgraphs: false,
			effectiveDrillPath: [],
			breadcrumbs: [],
			allCallPathKeys: [],
			visibleNodeIdByExpandedId,
			cardEnterNodeIdByCardId: new Map(),
			visibleEdgeIdByOriginalEdgeId,
		};
	}
	const rawDrillPath = options.drillPath ?? [];
	const expanded = options.expandedCallSites ?? new Set<string>();
	const visitCounts = options.visitCounts;

	// Index all SubgraphEnter/Exit boundary nodes by callPathKey for metadata + breadcrumbs.
	const enterByPathKey = new Map<string, GraphVisualNodeDTO>();
	const exitByPathKey = new Map<string, GraphVisualNodeDTO>();
	const knownCallPathKeys = new Set<string>();
	for (const node of graph.nodes) {
		const path = nodeCallPath(node);
		for (let depth = 1; depth <= path.length; depth += 1) {
			knownCallPathKeys.add(path.slice(0, depth).join("/"));
		}
		if (node.subgraph_boundary?.role === "enter") {
			enterByPathKey.set(node.subgraph_boundary.call_path.join("/"), node);
		} else if (node.subgraph_boundary?.role === "exit") {
			exitByPathKey.set(node.subgraph_boundary.call_path.join("/"), node);
		}
	}
	const allCallPathKeys = [...enterByPathKey.keys()];

	// Clamp drillPath to the deepest prefix that still exists in this graph revision.
	const drillPath: string[] = [];
	for (let depth = 1; depth <= rawDrillPath.length; depth += 1) {
		const prefix = rawDrillPath.slice(0, depth);
		const key = prefix.join("/");
		if (!knownCallPathKeys.has(key)) break;
		drillPath.push(prefix[depth - 1]!);
	}

	// Build breadcrumb trail for active drillPath.
	const breadcrumbs: SubgraphBreadcrumb[] = [];
	for (let depth = 1; depth <= drillPath.length; depth += 1) {
		const prefix = drillPath.slice(0, depth);
		const key = prefix.join("/");
		const enter = enterByPathKey.get(key);
		const lastSegment = prefix[prefix.length - 1] ?? "";
		breadcrumbs.push({
			callSiteId: lastSegment,
			callPathKey: key,
			targetGraphName: enter?.subgraph_boundary?.target_graph_name ?? lastSegment,
			targetPreviewId: enter?.subgraph_boundary?.target_preview_id ?? "",
		});
	}

	// Filter to nodes inside `drillPath`.
	const scopedNodes =
		drillPath.length === 0
			? graph.nodes
			: graph.nodes.filter((node) => callPathStartsWith(nodeCallPath(node), drillPath));

	// Fold each descendant at the FIRST unexpanded call path segment below `drillPath`.
	// This allows expanding A in A/B/C while keeping A/B cleanly folded as a nested card.
	const childDepth = drillPath.length + 1;
	const foldedGroups = new Map<string, GraphVisualNodeDTO[]>();
	const visibleDirectNodes: GraphVisualNodeDTO[] = [];
	const foldedNodeToCardId = new Map<string, string>();

	for (const node of scopedNodes) {
		const path = nodeCallPath(node);
		let foldedUnderKey: string | undefined;
		for (let depth = childDepth; depth <= path.length; depth += 1) {
			const candidateKey = path.slice(0, depth).join("/");
			if (!expanded.has(candidateKey)) {
				foldedUnderKey = candidateKey;
				break;
			}
		}
		if (foldedUnderKey) {
			const list = foldedGroups.get(foldedUnderKey) ?? [];
			list.push(node);
			foldedGroups.set(foldedUnderKey, list);
			foldedNodeToCardId.set(node.graph_node_id, `subgraph_card:${foldedUnderKey}`);
			continue;
		}
		visibleDirectNodes.push(node);
	}

	// Build folded GraphCall cards with invocation-aware aggregated runtime status & waiting chain.
	const layoutById = new Map(graph.layout.nodes.map((item) => [item.graph_node_id, item] as const));
	const foldedCards: GraphVisualNodeDTO[] = [];
	const foldedLayoutNodes: GraphLayoutNodeDTO[] = [];
	const cardEnterNodeIdByCardId = new Map<string, string>();
	for (const [childKey, memberNodes] of foldedGroups.entries()) {
		const enter = enterByPathKey.get(childKey);
		const exit = exitByPathKey.get(childKey);
		const boundary = enter?.subgraph_boundary ?? exit?.subgraph_boundary;
		const callPath = childKey.split("/");
		const callSiteId = boundary?.call_site_id ?? callPath[callPath.length - 1] ?? childKey;
		const cardId = `subgraph_card:${childKey}`;
		if (enter) cardEnterNodeIdByCardId.set(cardId, enter.graph_node_id);
		const innerNodes = memberNodes.filter((n) => !n.subgraph_boundary);
		const waitingNode = memberNodes.find((n) => isWaitingUserInputRuntime(n.runtime));
		const runningNode = memberNodes.find((n) => isActivelyRunningRuntime(n.runtime));
		const failedNode = memberNodes.find((n) => isFailedRuntime(n.runtime));
		const enterVisits = enter ? (visitCounts?.get(enter.graph_node_id) ?? 0) : 0;
		const exitVisits = exit ? (visitCounts?.get(exit.graph_node_id) ?? 0) : 0;
		const succeededExit =
			exit?.runtime?.status === "succeeded" &&
			(enterVisits === 0 || exitVisits >= enterVisits);
		// Active re-entry outranks a stale prior-visit failure only when a queued/ready node is currently active
		// (or nothing has failed); if the current visit itself failed/cancelled with no active node, show failed.
		const readyCurrentNode = memberNodes.find((n) => n.runtime?.current && n.runtime.status === "ready");
		const activeReentry =
			!waitingNode &&
			!runningNode &&
			enterVisits > exitVisits &&
			(!failedNode || Boolean(readyCurrentNode));
		const aggregatedRuntime = aggregateSubgraphRuntime(
			memberNodes,
			waitingNode,
			failedNode,
			runningNode,
			succeededExit,
			activeReentry,
		);
		const effectiveFailedNode = !waitingNode && !runningNode && !succeededExit && !activeReentry ? failedNode : undefined;
		const blockedReason = waitingNode
			? `Waiting for user input at ${waitingNode.subgraph_origin?.source_node_id ?? waitingNode.label}`
			: effectiveFailedNode
				? `Failed at ${effectiveFailedNode.subgraph_origin?.source_node_id ?? effectiveFailedNode.label}`
				: undefined;
		const activeNodeLabel = waitingNode?.label ?? runningNode?.label ?? effectiveFailedNode?.label;
		const cardTargetRef = enter?.target_ref ?? memberNodes[0]?.target_ref;
		if (!cardTargetRef) continue;
		const friendlyLabel = deriveSubgraphCardLabel(enter?.label, callSiteId);
		const cardNode: GraphVisualNodeDTO = {
			graph_node_id: cardId,
			node_kind: "GraphCall",
			label: friendlyLabel,
			purpose: boundary
				? `Calls ${boundary.target_graph_name} (${boundary.target_preview_id})`
				: `Calls subgraph ${callSiteId}`,
			shape: "rectangle",
			target_ref: cardTargetRef,
			scope_refs: memberNodes.flatMap((n) => n.scope_refs),
			...(aggregatedRuntime ? { runtime: aggregatedRuntime } : {}),
			subgraph_call_summary: {
				call_site_id: callSiteId,
				call_path: callPath,
				target_graph_id: boundary?.target_graph_id ?? "",
				target_graph_name: boundary?.target_graph_name ?? callSiteId,
				target_preview_id: boundary?.target_preview_id ?? "",
				target_snapshot_id: boundary?.target_snapshot_id ?? "",
				...(boundary?.target_variables !== undefined ? { target_variables: boundary.target_variables } : {}),
				inner_node_count: innerNodes.length,
				inner_node_ids: memberNodes.map((n) => n.graph_node_id),
				...(enter ? { enter_node_id: enter.graph_node_id } : {}),
				...(exit ? { exit_node_id: exit.graph_node_id } : {}),
				...(activeNodeLabel ? { active_node_label: activeNodeLabel } : {}),
				...(blockedReason ? { blocked_reason: blockedReason } : {}),
				...(waitingNode ? { needs_user_input: true } : {}),
				...(enterVisits > 0 ? { visit_count: enterVisits } : {}),
			},
		};
		foldedCards.push(cardNode);
		// Position the folded card at the enter node's (or average member) layout coordinates.
		const memberLayouts = memberNodes
			.map((n) => layoutById.get(n.graph_node_id))
			.filter((item): item is GraphLayoutNodeDTO => Boolean(item));
		const enterLayout = enter ? layoutById.get(enter.graph_node_id) : undefined;
		const x = enterLayout?.x ?? (memberLayouts.length ? memberLayouts.reduce((s, l) => s + l.x, 0) / memberLayouts.length : 0);
		const y = enterLayout?.y ?? (memberLayouts.length ? memberLayouts.reduce((s, l) => s + l.y, 0) / memberLayouts.length : 0);
		foldedLayoutNodes.push({
			graph_node_id: cardId,
			x,
			y,
			width: 240,
			height: 92,
		});
	}

	const nextNodes = [...visibleDirectNodes, ...foldedCards];
	const nextNodeIdSet = new Set(nextNodes.map((n) => n.graph_node_id));
	const scopedNodeIdSet = new Set(scopedNodes.map((n) => n.graph_node_id));

	// Rewire edges across folded card boundaries while preserving original edge_id for join_arrivals & playback.
	const seenEdgeIdByDedupKey = new Map<string, string>();
	const visibleEdgeIdByOriginalEdgeId = new Map<string, string>();
	const nextEdges: GraphVisualEdgeDTO[] = [];
	for (const edge of graph.edges) {
		const from = foldedNodeToCardId.get(edge.from_node_id) ?? edge.from_node_id;
		const to = foldedNodeToCardId.get(edge.to_node_id) ?? edge.to_node_id;
		if (from === to) continue;
		if (!nextNodeIdSet.has(from) || !nextNodeIdSet.has(to)) continue;
		const dedupKey = `${from}->${to}:${edge.label ?? ""}`;
		const existingEdgeId = seenEdgeIdByDedupKey.get(dedupKey);
		if (existingEdgeId) {
			visibleEdgeIdByOriginalEdgeId.set(edge.edge_id, existingEdgeId);
			continue;
		}
		seenEdgeIdByDedupKey.set(dedupKey, edge.edge_id);
		visibleEdgeIdByOriginalEdgeId.set(edge.edge_id, edge.edge_id);
		nextEdges.push({
			...edge,
			from_node_id: from,
			to_node_id: to,
		});
	}

	const rawLayoutNodes = [
		...visibleDirectNodes
			.map((n) => layoutById.get(n.graph_node_id))
			.filter((item): item is GraphLayoutNodeDTO => Boolean(item)),
		...foldedLayoutNodes,
	];

	const isProjected = drillPath.length > 0 || foldedCards.length > 0;
	const projectedRegions = projectRegionsForSubgraphView({
		regions: graph.regions ?? [],
		drillDepth: drillPath.length,
		scopedNodeIdSet,
		foldedNodeToCardId,
		nextNodeIdSet,
	});

	const compacted = isProjected
		? compactProjectedLayout(rawLayoutNodes, projectedRegions)
		: { nodes: rawLayoutNodes, regions: graph.layout.regions };

	const nextGraph: GraphCanvasDTO = {
		...graph,
		nodes: nextNodes,
		edges: nextEdges,
		regions: isProjected ? projectedRegions : graph.regions,
		layout: {
			...graph.layout,
			cache_key: `${graph.layout.cache_key}:drill=${drillPath.join("/")}:exp=${[...expanded].sort().join(",")}`,
			nodes: compacted.nodes,
			edges: isProjected
				? []
				: graph.layout.edges?.filter((edge) => nextEdges.some((e) => e.edge_id === edge.edge_id)),
			regions: compacted.regions,
		},
	};
	const visibleNodeIdByExpandedId = new Map<string, string>();
	for (const node of visibleDirectNodes) {
		visibleNodeIdByExpandedId.set(node.graph_node_id, node.graph_node_id);
	}
	for (const [expandedId, cardId] of foldedNodeToCardId.entries()) {
		visibleNodeIdByExpandedId.set(expandedId, cardId);
	}
	const activeCallPathKey = drillPath.length > 0 ? drillPath.join("/") : undefined;
	const activeEnterNode = activeCallPathKey ? enterByPathKey.get(activeCallPathKey) : undefined;
	const drilledTarget =
		activeCallPathKey && activeEnterNode?.subgraph_boundary
			? {
					targetGraphId: activeEnterNode.subgraph_boundary.target_graph_id,
					targetGraphName: activeEnterNode.subgraph_boundary.target_graph_name,
					callPath: [...activeEnterNode.subgraph_boundary.call_path],
					callPathKey: activeCallPathKey,
					...(activeEnterNode.subgraph_boundary.target_variables
						? { variableBindings: activeEnterNode.subgraph_boundary.target_variables }
						: {}),
				}
			: undefined;

	return {
		graph: nextGraph,
		hasSubgraphs: true,
		effectiveDrillPath: drillPath,
		breadcrumbs,
		allCallPathKeys,
		visibleNodeIdByExpandedId,
		cardEnterNodeIdByCardId,
		visibleEdgeIdByOriginalEdgeId,
		...(activeEnterNode ? { activeEnterNodeId: activeEnterNode.graph_node_id } : {}),
		...(drilledTarget ? { drilledTarget } : {}),
	};
}

/**
 * Resolves the drillPath needed to make an expanded node directly visible on the canvas.
 * Returns `[]` for top-level parent nodes.
 */
export function resolveDrillPathForNode(
	graph: GraphCanvasDTO,
	nodeId: string,
): string[] {
	if (nodeId.startsWith("subgraph_card:")) {
		const parts = nodeId.slice("subgraph_card:".length).split("/").filter(Boolean);
		return parts.slice(0, -1);
	}
	const node = graph.nodes.find((n) => n.graph_node_id === nodeId);
	if (!node) return [];
	const path = nodeCallPath(node);
	return path ? [...path] : [];
}

/**
 * Projects raw running expanded node IDs onto the current view level only.
 * Nodes outside the current drillPath are ignored so Follow stays strictly on the user's level.
 * Folded cards key on the card's SubgraphEnter visit number so internal step transitions do not
 * re-animate the viewport on every inner step, while outer loop re-entry re-centers cleanly.
 */
export function projectRunningIdsToVisibleLevel(input: {
	rawRunningIds: readonly string[];
	visibleNodeIdByExpandedId: ReadonlyMap<string, string>;
	visitCounts: ReadonlyMap<string, number>;
	cardEnterNodeIdByCardId?: ReadonlyMap<string, string>;
}): { visibleIds: string[]; followKey: string } {
	const visibleIds: string[] = [];
	const seen = new Set<string>();
	const keyParts: string[] = [];
	const seenKey = new Set<string>();
	for (const rawId of input.rawRunningIds) {
		const visibleId = input.visibleNodeIdByExpandedId.get(rawId);
		if (!visibleId) continue;
		const isCard = visibleId.startsWith("subgraph_card:");
		const enterId = isCard ? input.cardEnterNodeIdByCardId?.get(visibleId) : undefined;
		const visitNo = isCard
			? (enterId ? input.visitCounts.get(enterId) : undefined) ?? input.visitCounts.get(visibleId) ?? 0
			: input.visitCounts.get(rawId) ?? input.visitCounts.get(visibleId) ?? 0;
		const part = `${visibleId}:${visitNo}`;
		if (!seenKey.has(part)) {
			seenKey.add(part);
			keyParts.push(part);
		}
		if (!seen.has(visibleId)) {
			seen.add(visibleId);
			visibleIds.push(visibleId);
		}
	}
	keyParts.sort();
	return {
		visibleIds,
		followKey: keyParts.join("|"),
	};
}

/**
 * Projects a FlowRun PlaybackFrame's per-expanded-node states onto folded GraphCall cards
 * so folded cards animate through running/waiting/failed/done during canvas Playback.
 */
export function projectPlaybackOntoSubgraphCards(
	projectedGraph: GraphCanvasDTO,
	frame: PlaybackFrame | undefined,
): {
	nodes: Map<string, PlaybackNodeState>;
	visitCounts: Map<string, number>;
} {
	const nodes = new Map<string, PlaybackNodeState>(frame?.nodes ?? []);
	const visitCounts = new Map<string, number>();
	for (const [id, state] of nodes.entries()) {
		visitCounts.set(id, state.visit_no);
	}
	if (!frame) return { nodes, visitCounts };
	for (const card of projectedGraph.nodes) {
		const summary = card.subgraph_call_summary;
		if (!summary) continue;
		let runningMember: PlaybackNodeState | undefined;
		let waitingMember: PlaybackNodeState | undefined;
		let failedMember: PlaybackNodeState | undefined;
		let doneMember: PlaybackNodeState | undefined;
		let maxVisit = 0;
		for (const memberId of summary.inner_node_ids) {
			const memberState = frame.nodes.get(memberId);
			if (!memberState) continue;
			if (memberState.visit_no > maxVisit) maxVisit = memberState.visit_no;
			if (memberState.status === "waiting_input") waitingMember ??= memberState;
			else if (memberState.state === "running") runningMember ??= memberState;
			else if (memberState.state === "failed") failedMember ??= memberState;
			else if (memberState.state === "done") doneMember ??= memberState;
		}
		const enterState = summary.enter_node_id ? frame.nodes.get(summary.enter_node_id) : undefined;
		const exitState = summary.exit_node_id ? frame.nodes.get(summary.exit_node_id) : undefined;
		const enterVisit = enterState?.visit_no ?? 0;
		const exitVisit = exitState?.visit_no ?? 0;
		const cardVisit = enterVisit || maxVisit;
		const exitedThisVisit = Boolean(exitState?.state === "done" && (enterVisit === 0 || exitVisit >= enterVisit));
		const inProgressThisVisit = Boolean(enterState && (!exitState || enterVisit > exitVisit));
		const currentVisitFailed =
			failedMember && (enterVisit === 0 || failedMember.visit_no >= enterVisit) ? failedMember : undefined;
		const picked: PlaybackNodeState | undefined =
			waitingMember ??
			runningMember ??
			(exitedThisVisit ? exitState : undefined) ??
			currentVisitFailed ??
			(inProgressThisVisit && enterState
				? { ...enterState, state: "running", status: "running", visit_no: cardVisit }
				: undefined) ??
			failedMember ??
			doneMember;
		if (picked) {
			nodes.set(card.graph_node_id, {
				...picked,
				visit_no: cardVisit || picked.visit_no,
			});
			visitCounts.set(card.graph_node_id, cardVisit || picked.visit_no);
		}
	}
	return { nodes, visitCounts };
}

function deriveSubgraphCardLabel(enterLabel: string | undefined, callSiteId: string): string {
	const trimmed = (enterLabel ?? "").trim();
	if (!trimmed) return callSiteId;
	const cleaned = trimmed
		.replace(/^Enter\s+/i, "")
		.replace(/\s*\(enter\)\s*$/i, "")
		.trim();
	return cleaned || callSiteId;
}

function projectRegionsForSubgraphView(input: {
	regions: readonly GraphRegionDTO[];
	drillDepth: number;
	scopedNodeIdSet: ReadonlySet<string>;
	foldedNodeToCardId: ReadonlyMap<string, string>;
	nextNodeIdSet: ReadonlySet<string>;
}): GraphRegionDTO[] {
	const kept: GraphRegionDTO[] = [];
	for (const region of input.regions) {
		if (input.drillDepth > 0 && !region.node_ids.every((id) => input.scopedNodeIdSet.has(id))) {
			continue;
		}
		const mappedIds: string[] = [];
		const seen = new Set<string>();
		let collapsedIntoSingleCard = true;
		let singleCardId: string | undefined;
		for (const id of region.node_ids) {
			const mapped = input.foldedNodeToCardId.get(id) ?? id;
			if (!input.foldedNodeToCardId.has(id)) {
				collapsedIntoSingleCard = false;
			} else if (singleCardId === undefined) {
				singleCardId = mapped;
			} else if (singleCardId !== mapped) {
				collapsedIntoSingleCard = false;
			}
			if (input.nextNodeIdSet.has(mapped) && !seen.has(mapped)) {
				seen.add(mapped);
				mappedIds.push(mapped);
			}
		}
		if (mappedIds.length === 0) continue;
		// Do not render an internal loop/parallel region that belongs solely inside one folded GraphCall card.
		if (collapsedIntoSingleCard && mappedIds.length === 1 && singleCardId?.startsWith("subgraph_card:")) {
			continue;
		}
		kept.push({
			...region,
			node_ids: mappedIds,
			...(region.first_node_id
				? { first_node_id: input.foldedNodeToCardId.get(region.first_node_id) ?? region.first_node_id }
				: {}),
			...(region.fork_node_id
				? { fork_node_id: input.foldedNodeToCardId.get(region.fork_node_id) ?? region.fork_node_id }
				: {}),
			...(region.join_node_id
				? { join_node_id: input.foldedNodeToCardId.get(region.join_node_id) ?? region.join_node_id }
				: {}),
		});
	}
	return kept;
}

function compactProjectedLayout(
	rawNodes: readonly GraphLayoutNodeDTO[],
	regions: readonly GraphRegionDTO[],
): { nodes: GraphLayoutNodeDTO[]; regions: GraphLayoutRegionDTO[] } {
	if (rawNodes.length === 0) return { nodes: [], regions: [] };
	const ROW_TOLERANCE_Y = 48;
	const ROW_GAP_Y = 58;
	const sorted = [...rawNodes].sort((a, b) => a.y - b.y || a.x - b.x);
	const rows: GraphLayoutNodeDTO[][] = [];
	for (const node of sorted) {
		const lastRow = rows[rows.length - 1];
		const anchor = lastRow?.[0];
		if (lastRow && anchor && Math.abs(node.y - anchor.y) <= ROW_TOLERANCE_Y) {
			lastRow.push(node);
		} else {
			rows.push([node]);
		}
	}

	const minX = Math.min(...rawNodes.map((n) => n.x));
	const offsetX = 48 - minX;
	const compactedNodes: GraphLayoutNodeDTO[] = [];
	let currentY = 40;
	for (const row of rows) {
		let maxRowHeight = 0;
		for (const node of row) {
			compactedNodes.push({
				...node,
				x: Math.round(node.x + offsetX),
				y: Math.round(currentY),
			});
			if (node.height > maxRowHeight) maxRowHeight = node.height;
		}
		currentY += maxRowHeight + ROW_GAP_Y;
	}

	// Recompute tight region boxes bottom-up (inner regions first, outer regions wrap inner boxes).
	const nodeBoxById = new Map(compactedNodes.map((n) => [n.graph_node_id, n] as const));
	const regionBoxById = new Map<string, GraphLayoutRegionDTO>();
	const reversed = [...regions].reverse();
	for (const region of reversed) {
		let minRx = Number.POSITIVE_INFINITY;
		let minRy = Number.POSITIVE_INFINITY;
		let maxRx = Number.NEGATIVE_INFINITY;
		let maxRy = Number.NEGATIVE_INFINITY;
		for (const nodeId of region.node_ids) {
			const box = nodeBoxById.get(nodeId);
			if (!box) continue;
			minRx = Math.min(minRx, box.x);
			minRy = Math.min(minRy, box.y);
			maxRx = Math.max(maxRx, box.x + box.width);
			maxRy = Math.max(maxRy, box.y + box.height);
		}
		// Include any already-computed nested regions whose nodes are a strict subset of this region.
		const memberSet = new Set(region.node_ids);
		for (const [otherId, otherBox] of regionBoxById.entries()) {
			const otherRegion = regions.find((r) => r.region_id === otherId);
			if (
				otherRegion &&
				otherRegion.node_ids.length < region.node_ids.length &&
				otherRegion.node_ids.every((id) => memberSet.has(id))
			) {
				minRx = Math.min(minRx, otherBox.x);
				minRy = Math.min(minRy, otherBox.y);
				maxRx = Math.max(maxRx, otherBox.x + otherBox.width);
				maxRy = Math.max(maxRy, otherBox.y + otherBox.height);
			}
		}
		if (!Number.isFinite(minRx)) continue;
		const padX = region.kind === "branch" ? 18 : 24;
		const padTop = region.kind === "branch" ? 30 : 36;
		const padBottom = 20;
		regionBoxById.set(region.region_id, {
			region_id: region.region_id,
			x: Math.round(minRx - padX),
			y: Math.round(minRy - padTop),
			width: Math.round(maxRx - minRx + padX * 2),
			height: Math.round(maxRy - minRy + padTop + padBottom),
		});
	}

	const compactedRegions = regions
		.map((r) => regionBoxById.get(r.region_id))
		.filter((item): item is GraphLayoutRegionDTO => Boolean(item));
	return { nodes: compactedNodes, regions: compactedRegions };
}

function isWaitingUserInputRuntime(runtime: GraphNodeRuntimeOverlayDTO | undefined): boolean {
	return Boolean(runtime && (runtime.needs_user_input || runtime.status === "waiting_input"));
}

function isActivelyRunningRuntime(runtime: GraphNodeRuntimeOverlayDTO | undefined): boolean {
	if (!runtime) return false;
	const status = runtime.status;
	if (status === "running" || status === "waiting_agent" || status === "waiting_tool" || status === "waiting_input") {
		return true;
	}
	return Boolean(runtime.current && status !== "ready" && status !== "pending" && status !== "not_run");
}

function isFailedRuntime(runtime: GraphNodeRuntimeOverlayDTO | undefined): boolean {
	if (!runtime) return false;
	return (
		runtime.execution_state === "failed" ||
		runtime.status === "failed" ||
		runtime.status === "cancelled" ||
		runtime.status === "interrupted" ||
		runtime.status === "needs_recovery"
	);
}

function aggregateSubgraphRuntime(
	members: readonly GraphVisualNodeDTO[],
	waitingNode: GraphVisualNodeDTO | undefined,
	failedNode: GraphVisualNodeDTO | undefined,
	runningNode: GraphVisualNodeDTO | undefined,
	succeededExit: boolean,
	activeReentry: boolean,
): GraphNodeRuntimeOverlayDTO | undefined {
	if (!members.some((n) => n.runtime)) return undefined;
	if (waitingNode?.runtime) {
		return {
			...waitingNode.runtime,
			current: true,
			needs_user_input: true,
			execution_state: "ran",
			status: waitingNode.runtime.status ?? "waiting_input",
		};
	}
	if (runningNode?.runtime) {
		const status = runningNode.runtime.status;
		return {
			...runningNode.runtime,
			current: true,
			status: status && status !== "ready" && status !== "pending" ? status : "running",
			execution_state: "ran",
			started: true,
		};
	}
	if (succeededExit) {
		return {
			status: "succeeded",
			execution_state: "completed",
			started: true,
		};
	}
	if (activeReentry) {
		return {
			current: true,
			status: "running",
			execution_state: "ran",
			started: true,
		};
	}
	if (failedNode?.runtime) {
		return {
			...failedNode.runtime,
			status: failedNode.runtime.status ?? "failed",
			execution_state: "failed",
		};
	}
	return {
		status: "not_run",
		execution_state: "not_run",
	};
}

/**
 * Group flat FlowRun `NodeRunSummaryDTO[]` rows by Subgraph CallSite -> Visit #N -> NodeRuns
 * for Timeline presentation.
 */
export function groupFlowRunNodesBySubgraph(
	graph: GraphCanvasDTO,
	nodeRuns: readonly NodeRunSummaryDTO[],
): SubgraphTimelineGroup[] {
	const nodeById = new Map(graph.nodes.map((n) => [n.graph_node_id, n] as const));
	const groups = new Map<string, SubgraphTimelineGroup>();
	const activeVisitByPath = new Map<string, SubgraphTimelineGroup["visits"][number]>();
	for (const run of nodeRuns) {
		const visual = nodeById.get(run.graph_node_id);
		if (!visual) continue;
		const path = nodeCallPath(visual);
		if (path.length === 0) continue;
		const key = path.join("/");
		const callSiteId = visual.subgraph_boundary?.call_site_id ?? visual.subgraph_origin?.call_site_id ?? path[path.length - 1] ?? key;
		const targetGraphName =
			visual.subgraph_boundary?.target_graph_name ??
			visual.subgraph_origin?.source_graph_name ??
			callSiteId;
		let group = groups.get(key);
		if (!group) {
			group = { callSiteId, callPathKey: key, targetGraphName, visits: [] };
			groups.set(key, group);
		}
		if (visual.subgraph_boundary?.role === "enter") {
			const visit = {
				visitOrdinal: group.visits.length + 1,
				enterNodeRunId: run.node_run_id,
				nodeRuns: [run],
			};
			group.visits.push(visit);
			activeVisitByPath.set(key, visit);
			continue;
		}
		let visit = activeVisitByPath.get(key);
		if (!visit) {
			visit = { visitOrdinal: group.visits.length + 1, nodeRuns: [] };
			group.visits.push(visit);
			activeVisitByPath.set(key, visit);
		}
		visit.nodeRuns.push(run);
		if (visual.subgraph_boundary?.role === "exit") {
			visit.exitNodeRunId = run.node_run_id;
			activeVisitByPath.delete(key);
		}
	}
	return [...groups.values()];
}
