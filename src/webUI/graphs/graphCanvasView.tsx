import { useTeammateAvatarSource } from "../identityAvatar";
import { downloadGraphSvg } from "./graphSvgExport";
import {
	Background,
	type Edge,
	type FitViewOptions,
	MarkerType,
	type Node,
	ReactFlow,
	type ReactFlowInstance,
	useNodesState,
	MiniMap,
	Panel,
	useReactFlow,
	useViewport,
	useStore,
} from "@xyflow/react";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type RefObject,
	useLayoutEffect,
} from "react";
import { type FlowRunPageDTO } from "../../server";
import { type GraphCanvasDTO, type GraphVisualNodeDTO } from "../../graphCanvas";
import { edgeFocusState, resolveGraphFocus } from "../../graphCanvas/focus";
import { useInspectorLayout } from "../components/detailLayout";
import { type GraphSelection, graphVariableNamesForSelection, graphVisualizerSelection } from "./graphFocus";
import { edgeArrowColor, graphEdgeColor } from "./graphEdgeVisual";
import { GraphCanvasEdge, type GraphEdgeArrival, useGraphEdgeMotion } from "./graphEdge";
import {
	buildFlowRunPlayback,
	followViewport,
	graphVisitCounts,
	type FlowRunPlayback,
} from "./graphPlayback";
import { FlowRunPlaybackControls, useFlowRunPlayback } from "./graphPlaybackPlayer";
import { GraphRegions } from "./graphRegions";
import { GraphInspector } from "./pageGraphInspector";
import {
	graphHasSelection,
	type NodeVisitMarks,
	projectGraphNodes,
	retainedGraphNodePositions,
	reuseUnchangedGraphNodes,
} from "./graphCanvasElements";
import {
	type ActiveSubgraphContext,
	projectPlaybackOntoSubgraphCards,
	projectRunningIdsToVisibleLevel,
	projectSubgraphCanvasView,
	resolveDrillPathForNode,
} from "./subgraphCanvasProjection";
import { GraphCanvasNode } from "./graphCanvasNode";
import {
	graphViewStorageKey,
	readFollowRunning,
	readGraphViewState,
	storeFollowRunning,
	storeGraphViewState,
} from "./graphViewStorage";
import {
	Crosshair,
	Download,
	History,
	LocateFixed,
	Minus,
	Plus,
	RefreshCw,
	Search,
} from "lucide-react";
import { nodeKindColor } from "./nodeKindVisual";
import { displayStatusText } from "../components/statusText";
import { displayNodeKind } from "./graphLabels";


/** Search selects without moving the canvas. Only Locate is a viewport command. */
export function GraphCanvasToolbar(props: {
	nodes: readonly GraphVisualNodeDTO[];
	searchNodes?: readonly GraphVisualNodeDTO[];
	onSelect: (nodeId: string) => void;
	onLocate: (nodeId: string) => void;
	onReset: () => void;
	onExportSvg?: () => Promise<void>;
	/** Keeps the running nodes in the middle of the canvas; shown only for a Run. */
	followRunning?: { on: boolean; onToggle: () => void };
	/** Starts a playback of the FlowRun; absent when there is nothing to play back. */
	onStartPlayback?: () => void;
}) {
	const [query, setQuery] = useState("");
	const [exporting, setExporting] = useState(false);
	const [exportError, setExportError] = useState<string>();
	const [open, setOpen] = useState(false);
	const finderRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const outside = (event: PointerEvent) => {
			if (!finderRef.current?.contains(event.target as globalThis.Node)) setOpen(false);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [open]);
	const [moreOpen, setMoreOpen] = useState(false);
	const moreButton = useRef<HTMLButtonElement>(null);
	const moreMenu = useRef<HTMLDivElement>(null);
	const lastMenuItem = useRef(false);
	useEffect(() => {
		if (!moreOpen) return;
		const items = moreMenu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
		items?.[lastMenuItem.current ? items.length - 1 : 0]?.focus();
		const outside = (event: PointerEvent) => {
			if (!moreMenu.current?.contains(event.target as globalThis.Node) && !moreButton.current?.contains(event.target as globalThis.Node)) setMoreOpen(false);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [moreOpen]);
	const closeMore = () => {
		setMoreOpen(false);
		moreButton.current?.focus({ preventScroll: true });
	};
	const { zoom } = useViewport();
	const minZoom = useStore(state => state.minZoom);
	const maxZoom = useStore(state => state.maxZoom);
	const flowRun = useReactFlow();
	const searchable = props.searchNodes ?? props.nodes;
	const needle = query.trim().toLocaleLowerCase();
	const matches = searchable.filter(node => {
		const pathHint = node.subgraph_origin
			? `${node.subgraph_origin.call_path.join(" ")} ${node.subgraph_origin.source_graph_name} ${node.subgraph_origin.source_node_id}`
			: node.subgraph_boundary
				? `${node.subgraph_boundary.call_path.join(" ")} ${node.subgraph_boundary.target_graph_name}`
				: "";
		return `${node.label} ${node.node_kind} ${pathHint}`.toLocaleLowerCase().includes(needle);
	});
	return <>
		<Panel position="top-left" className="graph-finder nodrag nopan">
			<div ref={finderRef}>
			<div className="graph-finder-input">
				<Search size={15} aria-hidden="true" />
				<input aria-label="Find a node" placeholder="Find a node…" value={query} onChange={event => { setQuery(event.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={event => {
					if (event.key === "Escape") setOpen(false);
					// Enter goes to the first match, like its Locate button.
					if (event.key === "Enter" && !event.nativeEvent.isComposing && query.trim() && matches[0]) {
						event.preventDefault();
						props.onSelect(matches[0].graph_node_id);
						props.onLocate(matches[0].graph_node_id);
						setOpen(false);
					}
				}} />
				{open ? <button type="button" className="text-button" onClick={() => setOpen(false)}>Close</button> : null}
			</div>
			{open ? <section className="graph-finder-results" aria-label="Node search results">
				{matches.length ? matches.map(node => {
					const subgraphHint = node.subgraph_origin
						? `${node.subgraph_origin.call_path.join(" › ")} (${node.subgraph_origin.source_graph_name})`
						: undefined;
					return <div key={node.graph_node_id} className="graph-finder-result">
						<button type="button" className="graph-finder-select" onClick={() => { props.onSelect(node.graph_node_id); setOpen(false); }}>
							<span className="muted">{displayNodeKind(node.node_kind)}{node.runtime ? ` · ${displayStatusText(node.runtime.status ?? "ready")}` : ""}{subgraphHint ? ` · ${subgraphHint}` : ""}</span>
							<span>{node.label}</span>
						</button>
						<button type="button" className="text-button graph-finder-focus" aria-label={`Locate ${node.label} at readable zoom`} onClick={() => { props.onSelect(node.graph_node_id); props.onLocate(node.graph_node_id); setOpen(false); }}><LocateFixed size={14} /> Locate</button>
					</div>;
				}) : <p>No nodes match “{query}”.</p>}
			</section> : null}
			</div>
		</Panel>
		<Panel position="bottom-left" className="graphViewActions nodrag nopan">
			<button type="button" className="text-button" aria-label="Zoom out" onClick={() => void flowRun.zoomOut()} disabled={zoom <= minZoom}><Minus size={13} /></button>
			<button type="button" className="text-button" aria-label="Set zoom to 100 percent" onClick={() => void flowRun.zoomTo(1)}>{Math.round(zoom * 100)}%</button>
			<button type="button" className="text-button" aria-label="Zoom in" onClick={() => void flowRun.zoomIn()} disabled={zoom >= maxZoom}><Plus size={13} /></button>
			<button type="button" className="text-button" onClick={() => void flowRun.fitView({ ...GRAPH_INSPECTOR_FIT_VIEW_OPTIONS, duration: 250 })}>Fit all</button>
			{props.followRunning ? <button type="button" className={`text-button graph-focus-running${props.followRunning.on ? " on" : ""}`} aria-pressed={props.followRunning.on}
				aria-label="Follow running nodes" title="Keep the running nodes in the middle of the canvas" onClick={props.followRunning.onToggle}><Crosshair size={13} /> Follow</button> : null}
			{props.onStartPlayback ? <button type="button" className="text-button" aria-label="Playback" title="Play back this FlowRun on the canvas" onClick={props.onStartPlayback}><History size={13} /> Playback</button> : null}
			<div className="graph-more">
				<button type="button" className="text-button" ref={moreButton} aria-haspopup="menu" aria-expanded={moreOpen}
					onPointerDown={event => { if (moreOpen) event.preventDefault(); }}
					onClick={() => { lastMenuItem.current = false; if (moreOpen) closeMore(); else setMoreOpen(true); }}
					onKeyDown={event => {
						if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); lastMenuItem.current = event.key === "ArrowUp"; setMoreOpen(true); }
					}}>More</button>
				{moreOpen ? <div ref={moreMenu} className="graph-more-menu" role="menu" aria-label="More Graph actions"
					onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMoreOpen(false); }}
					onKeyDown={event => {
						event.stopPropagation();
						if (event.key === "Escape") { event.preventDefault(); closeMore(); return; }
						const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
						const at = items.indexOf(document.activeElement as HTMLButtonElement);
						const next = event.key === "ArrowDown" ? (at + 1) % items.length : event.key === "ArrowUp" ? (at - 1 + items.length) % items.length : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : -1;
						if (next >= 0) { event.preventDefault(); items[next]?.focus(); }
					}}>
					<button type="button" role="menuitem" className="text-button" aria-label="Reset layout" onClick={() => { closeMore(); props.onReset(); }}><RefreshCw size={13} /> Reset layout</button>
					{props.onExportSvg ? <button type="button" role="menuitem" className="text-button" aria-label="Export SVG" disabled={exporting} title="Save this Graph as an SVG image"
						onClick={() => {
							closeMore();
							setExporting(true);
							setExportError(undefined);
							props.onExportSvg?.().catch((error: unknown) => setExportError(`Export failed: ${error instanceof Error ? error.message : String(error)}`)).finally(() => setExporting(false));
						}}><Download size={13} /> Export SVG</button> : null}
				</div> : null}
			</div>
			{exportError ? <span className="graph-export-error" role="alert">{exportError}</span> : null}
		</Panel>
		{props.nodes.length > 12 ? <MiniMap position="bottom-right" pannable zoomable ariaLabel="Graph overview" className="graph-minimap"
			// The map draws at this size; the frame alone would cut the drawing at the canvas edge.
			style={{ width: 132, height: 92 }}
			nodeColor={node => nodeKindColor((node.data as { node?: GraphVisualNodeDTO } | undefined)?.node?.node_kind)} nodeStrokeWidth={0} nodeBorderRadius={3}
			maskColor="rgba(240, 243, 247, .55)" maskStrokeColor="#7b8696" maskStrokeWidth={1.5} /> : null}
	</>;
}


type ReadingPosition = { scrollTop: number; openSections: string[] };

/** Keep the selected object's reading position through an independent-tab visit. */
export function useInspectorReadingPosition(stage: RefObject<HTMLDivElement | null>, key?: string) {
	useLayoutEffect(() => {
		const inspector = stage.current?.querySelector<HTMLElement>(".graph-inspector");
		if (!inspector || !key) return;
		const scrollContainer = () => {
			const inner = inspector.querySelector<HTMLElement>("[data-inspector-scroll]");
			if (inner && getComputedStyle(inner).overflowY !== "visible") return inner;
			return inspector;
		};
		const panel = scrollContainer();
		let saved: ReadingPosition | undefined;
		try {
			const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
			if (value && Number.isFinite(value.scrollTop) && Array.isArray(value.openSections) && value.openSections.every((item: unknown) => typeof item === "string")) saved = value;
		} catch { /* Browser storage may be unavailable. */ }
		if (!saved) panel.scrollTop = 0;
		const sections = () => Array.from(panel.querySelectorAll<HTMLDetailsElement>("details"));
		const name = (detail: HTMLDetailsElement) => detail.dataset.sectionId || detail.querySelector(":scope > summary")?.textContent?.trim() || "";
		let restoring = Boolean(saved);
		let frame = 0;
		const store = () => {
			if (restoring) return;
			try {
				sessionStorage.setItem(key, JSON.stringify({ scrollTop: panel.scrollTop, openSections: sections().filter(detail => detail.open).map(name) } satisfies ReadingPosition));
			} catch { /* Preserve normal interaction without storage. */ }
		};
		const observer = new MutationObserver(() => { if (restoring) scheduleRestore(); });
		const resizeObserver = typeof ResizeObserver === "function"
			? new ResizeObserver(() => { if (restoring) scheduleRestore(); })
			: undefined;
		const restore = () => {
			if (!saved || !restoring) return;
			const current = sections();
			for (const detail of current) detail.open = saved.openSections.includes(name(detail));
			panel.scrollTop = saved.scrollTop;
			const sectionsReady = saved.openSections.every(section => current.some(detail => name(detail) === section));
			const scrollReady = saved.scrollTop <= 0 || panel.scrollHeight - panel.clientHeight >= saved.scrollTop - 1;
			if (sectionsReady && scrollReady) {
				restoring = false;
				observer.disconnect();
				resizeObserver?.disconnect();
			}
		};
		function scheduleRestore() { cancelAnimationFrame(frame); frame = requestAnimationFrame(restore); }
		const interacted = () => { restoring = false; observer.disconnect(); resizeObserver?.disconnect(); };
		panel.addEventListener("scroll", store);
		panel.addEventListener("toggle", store, true);
		for (const event of ["pointerdown", "wheel", "keydown"]) panel.addEventListener(event, interacted);
		if (saved) {
			observer.observe(panel, { childList: true, subtree: true });
			resizeObserver?.observe(panel);
			for (const child of Array.from(panel.children)) resizeObserver?.observe(child);
			scheduleRestore();
		}
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			resizeObserver?.disconnect();
			panel.removeEventListener("scroll", store);
			panel.removeEventListener("toggle", store, true);
			for (const event of ["pointerdown", "wheel", "keydown"]) panel.removeEventListener(event, interacted);
		};
	}, [stage, key]);
}


const GRAPH_INSPECTOR_FIT_VIEW_OPTIONS = {
	// Leave the finder and bottom toolbar clear at both initial and manual fit.
	padding: { top: "64px", right: "4%", bottom: "88px", left: "4%" },
	maxZoom: 1,
} satisfies FitViewOptions;

const GRAPH_NODE_TYPES = { nimblingsNode: GraphCanvasNode };

const GRAPH_EDGE_TYPES = { nimblingsEdge: GraphCanvasEdge };

function GraphCanvas(props: {
	sessionId: string;
	graphId: string;
	/** Base name of the exported SVG file. */
	exportName?: string;
	locateRequest?: { graphId: string; nodeId: string; sequence: number };
	editableBaseSnapshotId?: string;
	saveBlockedReason?: string;
	onSavedRevision?: (result: import("../../core").CommandResultDTO) => void;
	graph: GraphCanvasDTO;
	flowRun?: FlowRunPageDTO;
	selection?: GraphSelection | null;
	onSelectionChange?: (selection: GraphSelection | null) => void;
	onRelatedVariablesChange?: (sourceKey: string, variableNames: readonly string[] | undefined) => void;
	onActiveSubgraphChange?: (active: ActiveSubgraphContext | null) => void;
	onOpenNodeRun?: (node: GraphVisualNodeDTO) => void;
	onOpenSource?: (node: GraphVisualNodeDTO) => void;
	onOpenOperation?: (operationId: string, title: string) => void;
}) {
	const storageKey = graphViewStorageKey(props.sessionId, props.graphId);
	const initialViewState = useMemo(
		() => readGraphViewState(storageKey),
		[storageKey],
	);
	const [drillPath, setDrillPath] = useState<string[]>([]);
	const [expandedCallSites, setExpandedCallSites] = useState<Set<string>>(() => new Set());
	useEffect(() => {
		setDrillPath([]);
		setExpandedCallSites(new Set());
	}, [props.graphId]);
	const avatarSource = useTeammateAvatarSource();
	const [playback, setPlayback] = useState<FlowRunPlayback>();
	const player = useFlowRunPlayback(playback, () => setPlayback(undefined));
	// Playback belongs to the FlowRun it was started from.
	const playbackRunId = props.flowRun?.flow_run_id;
	useEffect(() => setPlayback(undefined), [playbackRunId]);
	const [followRunning, setFollowRunning] = useState(readFollowRunning);
	const visitCounts = useMemo(() => graphVisitCounts(props.flowRun), [props.flowRun]);
	const subgraphProjection = useMemo(
		() => projectSubgraphCanvasView(props.graph, { drillPath, expandedCallSites, visitCounts }),
		[props.graph, drillPath, expandedCallSites, visitCounts],
	);
	const effectiveGraph = subgraphProjection.graph;
	const effectiveDrillPathKey = subgraphProjection.effectiveDrillPath.join("/");
	useEffect(() => {
		if (drillPath.join("/") !== effectiveDrillPathKey) {
			setDrillPath(subgraphProjection.effectiveDrillPath);
		}
	}, [drillPath, effectiveDrillPathKey, subgraphProjection.effectiveDrillPath]);
	const pendingLocateNodeIdRef = useRef<string | null>(null);
	const subgraphViewKey = `${props.graphId}|${effectiveDrillPathKey}|${[...expandedCallSites].sort().join(",")}`;
	const lastFittedSubgraphKeyRef = useRef<string | null>(null);
	useEffect(() => {
		if (!subgraphProjection.hasSubgraphs) return;
		if (lastFittedSubgraphKeyRef.current === subgraphViewKey) return;
		lastFittedSubgraphKeyRef.current = subgraphViewKey;
		if (pendingLocateNodeIdRef.current) return;
		let frame2 = 0;
		const frame1 = requestAnimationFrame(() => {
			frame2 = requestAnimationFrame(() => {
				if (pendingLocateNodeIdRef.current) return;
				void flowRunInstance.current?.fitView({ ...GRAPH_INSPECTOR_FIT_VIEW_OPTIONS, duration: 180 });
			});
		});
		return () => {
			cancelAnimationFrame(frame1);
			if (frame2) cancelAnimationFrame(frame2);
		};
	}, [subgraphProjection.hasSubgraphs, subgraphViewKey]);
	const toggleExpandCallSite = useCallback((callPathKey: string) => {
		setExpandedCallSites((current) => {
			const next = new Set(current);
			if (next.has(callPathKey)) next.delete(callPathKey);
			else next.add(callPathKey);
			return next;
		});
	}, []);
	const toggleExpandAllSubgraphs = useCallback(() => {
		setExpandedCallSites((current) =>
			current.size >= subgraphProjection.allCallPathKeys.length
				? new Set()
				: new Set(subgraphProjection.allCallPathKeys),
		);
	}, [subgraphProjection.allCallPathKeys]);
	const nodeOverlay = useMemo<NodeVisitMarks>(() => {
		if (playback) {
			const projected = projectPlaybackOntoSubgraphCards(effectiveGraph, player.frame);
			return {
				visitCounts: projected.visitCounts,
				playback: projected.nodes,
			};
		}
		if (subgraphProjection.cardEnterNodeIdByCardId.size === 0) {
			return { visitCounts, playback: undefined };
		}
		const mergedVisits = new Map(visitCounts);
		for (const [cardId, enterId] of subgraphProjection.cardEnterNodeIdByCardId.entries()) {
			const enterCount = visitCounts.get(enterId);
			if (enterCount) mergedVisits.set(cardId, enterCount);
		}
		return { visitCounts: mergedVisits, playback: undefined };
	}, [playback, effectiveGraph, player.frame, visitCounts, subgraphProjection.cardEnterNodeIdByCardId]);
	const [selected, setSelected] = useState<GraphSelection | null>(() => {
		const initialSelection =
			props.selection !== undefined
				? props.selection
				: initialViewState.selection;
		return graphHasSelection(effectiveGraph, initialSelection)
			? (initialSelection ?? null)
			: null;
	});
	// The parent hands over a fresh callback on every render; reading it through
	// a ref keeps updateSelection (and therefore every node's onGuard) stable.
	const selectionChangeRef = useRef(props.onSelectionChange);
	useEffect(() => {
		selectionChangeRef.current = props.onSelectionChange;
	}, [props.onSelectionChange]);
	const updateSelection = useCallback((selection: GraphSelection | null) => {
		setSelected(selection);
		selectionChangeRef.current?.(selection);
	}, []);
	const relatedVariablesChangeRef = useRef(props.onRelatedVariablesChange);
	useEffect(() => {
		relatedVariablesChangeRef.current = props.onRelatedVariablesChange;
	}, [props.onRelatedVariablesChange]);
	useEffect(() => {
		const sourceKey = effectiveGraph.preview_ref?.kind === "graph_preview"
			? `preview:${effectiveGraph.preview_ref.graph_preview_id}`
			: effectiveGraph.graph_version_id ? `version:${effectiveGraph.graph_version_id}` : undefined;
		if (!sourceKey) return;
		// When a folded GraphCall card is selected, do not dim the target Graph's scoped variables.
		const selectedFoldedCard =
			selected?.kind === "node" &&
			effectiveGraph.nodes.some(
				(n) => n.graph_node_id === selected.id && Boolean(n.subgraph_call_summary),
			);
		relatedVariablesChangeRef.current?.(
			sourceKey,
			selectedFoldedCard ? undefined : graphVariableNamesForSelection(effectiveGraph.variables, selected),
		);
	}, [effectiveGraph, selected]);
	// useNodesState reads its argument once; later projections come from the effect below.
	const [initialNodes] = useState(() =>
		projectGraphNodes(
			effectiveGraph,
			props.flowRun,
			selected,
			initialViewState.positions,
			updateSelection,
			nodeOverlay,
			{ sessionId: props.sessionId, graphId: props.graphId },
		),
	);
	const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
	const [movedNodeIds, setMovedNodeIds] = useState(
		() => new Set(Object.keys(initialViewState.positions ?? {}).filter((id) => effectiveGraph.nodes.some((node) => node.graph_node_id === id))),
	);
	const flowRunInstance = useRef<ReactFlowInstance<Node, Edge> | null>(null);
	const previousLayoutKey = useRef(effectiveGraph.layout.cache_key);
	useEffect(() => () => {
		const viewport = flowRunInstance.current?.getViewport();
		if (viewport) storeGraphViewState(storageKey, { viewport });
	}, [storageKey]);
	const nodeClickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const inspectorOpen = selected !== null;
	const inspectorLayout = useInspectorLayout(inspectorOpen, storageKey);
	// Marks stand still while the canvas is hidden, off screen or covered by the full-width Inspector.
	const edgeMotionPaused = useGraphEdgeMotion(inspectorLayout.ref) || inspectorLayout.className.includes("expanded-inspector");
	useInspectorReadingPosition(inspectorLayout.ref, selected ? `${storageKey}:inspector-reading:${JSON.stringify(selected)}` : undefined);
	const cancelPendingNodeClick = useCallback(() => {
		if (nodeClickTimer.current) clearTimeout(nodeClickTimer.current);
		nodeClickTimer.current = undefined;
	}, []);
	const clearSelection = useCallback(() => {
		cancelPendingNodeClick();
		if (selected === null) return;
		updateSelection(null);
	}, [cancelPendingNodeClick, selected, updateSelection]);

	useEffect(() => () => cancelPendingNodeClick(), [cancelPendingNodeClick]);

	useEffect(() => {
		if (props.selection === undefined) return;
		cancelPendingNodeClick();
		if (props.selection && !graphHasSelection(effectiveGraph, props.selection)) {
			// Also clear the tab owner after an uncached revision remounted this canvas.
			updateSelection(null);
		} else setSelected(props.selection);
	}, [cancelPendingNodeClick, props.selection, effectiveGraph, updateSelection]);

	useEffect(() => {
		if (graphHasSelection(effectiveGraph, selected)) return;
		updateSelection(null);
	}, [effectiveGraph, selected, updateSelection]);

	useEffect(() => {
		storeGraphViewState(storageKey, { selection: selected });
	}, [selected, storageKey]);

	useEffect(() => {
		const changedLayout = previousLayoutKey.current !== effectiveGraph.layout.cache_key;
		previousLayoutKey.current = effectiveGraph.layout.cache_key;
		setNodes((current) => {
			const positions = retainedGraphNodePositions(current, movedNodeIds, changedLayout);
			const next = projectGraphNodes(
				effectiveGraph,
				props.flowRun,
				selected,
				positions,
				updateSelection,
				nodeOverlay,
				{ sessionId: props.sessionId, graphId: props.graphId },
			);
			return reuseUnchangedGraphNodes(current, next);
		});
		if (changedLayout) setMovedNodeIds((current) => {
			const valid = new Set([...current].filter((id) => effectiveGraph.nodes.some((node) => node.graph_node_id === id)));
			return valid.size === current.size ? current : valid;
		});
	}, [effectiveGraph, props.flowRun, props.sessionId, props.graphId, selected, setNodes, updateSelection, movedNodeIds, nodeOverlay]);
	useEffect(() => {
		const saved = readGraphViewState(storageKey);
		const validIds = new Set([
			...props.graph.nodes.map((node) => node.graph_node_id),
			...effectiveGraph.nodes.map((node) => node.graph_node_id),
		]);
		if (saved.positions) storeGraphViewState(storageKey, {
			positions: Object.fromEntries(Object.entries(saved.positions).filter(([id]) => validIds.has(id))),
		}, true);
	}, [props.graph.nodes, effectiveGraph.nodes, storageKey]);

	const focus = useMemo(
		() => resolveGraphFocus(effectiveGraph, graphVisualizerSelection(selected)),
		[effectiveGraph, selected],
	);
	const graphEdges = effectiveGraph.edges;
	const graphNodes = effectiveGraph.nodes;
	const layoutEdges = effectiveGraph.layout.edges;
	const layoutDirection = effectiveGraph.layout.direction;
	const joinArrivals = effectiveGraph.join_arrivals;
	const edges: Edge[] = useMemo(() => {
		const targetKinds = new Map(graphNodes.map(node => [node.graph_node_id, node.node_kind]));
		const edgeLayoutById = new Map(
			(layoutEdges ?? []).map((edge) => [edge.edge_id, edge]),
		);
		const nodePositionById = new Map(
			nodes.map((node) => [node.id, node.position]),
		);
		const mapEdgeId = (edgeId: string) =>
			subgraphProjection.visibleEdgeIdByOriginalEdgeId.get(edgeId) ?? edgeId;
		const moving = new Map(
			(playback ? player.frame?.moving ?? [] : []).map((step) => [mapEdgeId(step.edge_id), step] as const),
		);
		const travelled = new Set<string>();
		if (playback && player.frame) {
			for (const originalEdgeId of player.frame.travelled) {
				travelled.add(mapEdgeId(originalEdgeId));
			}
		}
		// Branch arrivals at a join: the current playback step's during playback, else the Run's latest round.
		const arrivals = new Map<string, GraphEdgeArrival>();
		if (playback && player.frame) {
			for (const [edgeId, arrival] of player.frame.arrivals.entries()) {
				arrivals.set(mapEdgeId(edgeId), arrival);
			}
		} else {
			for (const arrival of joinArrivals ?? []) {
				arrivals.set(mapEdgeId(arrival.edge_id), { outcome: arrival.outcome });
			}
		}
		return graphEdges.map((edge) => {
			const source = nodePositionById.get(edge.from_node_id) ?? { x: 0, y: 0 };
			const target = nodePositionById.get(edge.to_node_id) ?? { x: 0, y: 0 };
			// Anchors follow the layout's direction; an edge going back (a loop's return) goes around the side.
			const [sourceHandle, targetHandle] = layoutDirection === "down"
				? source.y < target.y ? ["source-bottom", "target-top"] : ["source-right", "target-right"]
				: source.x <= target.x ? ["source-right", "target-left"] : ["source-left", "target-right"];
			const usesLayoutRoute =
				!movedNodeIds.has(edge.from_node_id) &&
				!movedNodeIds.has(edge.to_node_id);
			const route = edgeLayoutById.get(edge.edge_id);
			return {
				id: edge.edge_id,
				type: "nimblingsEdge",
				source: edge.from_node_id,
				target: edge.to_node_id,
				sourceHandle,
				targetHandle,
				label: edge.label,
				data: {
					edge,
					targetKind: targetKinds.get(edge.to_node_id),
					onSelect: () => updateSelection({ kind: "edge", id: edge.edge_id }),
					focusState: edgeFocusState(focus, edge.edge_id),
					bendPoints: route?.bend_points,
					spline: route?.spline,
					arrowTip: route?.arrow_tip,
					labelPoint: route?.label_point,
					usesLayoutRoute,
					arrival: arrivals.get(edge.edge_id),
					// Marks stand still while the canvas is hidden or covered.
					motionPaused: edgeMotionPaused,
					playback: !playback ? undefined
						: moving.has(edge.edge_id) ? { state: "moving", ranLabel: moving.get(edge.edge_id)?.ran_label, clock: player.clock, step: player.index }
						: { state: travelled.has(edge.edge_id) ? "travelled" : "idle" },
				},
				selected: selected?.kind === "edge" && selected.id === edge.edge_id,
				style: { stroke: graphEdgeColor(edge) },
				// The arrowhead has the destination's type hue, like the moving marks; a loop's return stays blue.
				markerEnd: {
					type: MarkerType.ArrowClosed,
					color: edgeArrowColor(edge, targetKinds.get(edge.to_node_id)),
				},
			};
		});
	}, [graphEdges, graphNodes, layoutEdges, layoutDirection, nodes, movedNodeIds, focus, selected, updateSelection, playback, player.frame, player.clock, player.index, joinArrivals, edgeMotionPaused, subgraphProjection.visibleEdgeIdByOriginalEdgeId]);
	const selectedNode =
		selected?.kind === "node"
			? effectiveGraph.nodes.find((node) => node.graph_node_id === selected.id)
			: undefined;
	const selectedEdge =
		selected?.kind === "edge"
			? effectiveGraph.edges.find((edge) => edge.edge_id === selected.id)
			: undefined;
	const openNode = (nodeId: string) => {
		const node = effectiveGraph.nodes.find(
			(candidate) => candidate.graph_node_id === nodeId,
		);
		if (node?.subgraph_call_summary) {
			setDrillPath([...node.subgraph_call_summary.call_path]);
			updateSelection(null);
			return;
		}
		if (node) props.onOpenNodeRun?.(node);
	};
	const resetLayout = () => {
		const resetNodes = projectGraphNodes(
			effectiveGraph,
			props.flowRun,
			selected,
			undefined,
			updateSelection,
			nodeOverlay,
			{ sessionId: props.sessionId, graphId: props.graphId },
		);
		setNodes(resetNodes);
		setMovedNodeIds(new Set());
		storeGraphViewState(storageKey);
		requestAnimationFrame(
			() =>
				void flowRunInstance.current?.fitView(GRAPH_INSPECTOR_FIT_VIEW_OPTIONS),
		);
	};
	const centerOnNode = useCallback((nodeId: string, onSuccess?: () => void) => {
		requestAnimationFrame(() => {
			const node = flowRunInstance.current?.getNode(nodeId);
			if (!node) return;
			const zoom = Math.max(.85, flowRunInstance.current?.getViewport().zoom ?? .85);
			void flowRunInstance.current?.setCenter(
				node.position.x + (node.measured?.width ?? node.width ?? 0) / 2,
				node.position.y + (node.measured?.height ?? node.height ?? 0) / 2,
				{ zoom },
			);
			onSuccess?.();
		});
	}, []);
	const revealNode = useCallback(
		(nodeId: string, shouldLocate: boolean) => {
			const isVisibleNow = effectiveGraph.nodes.some((n) => n.graph_node_id === nodeId);
			if (isVisibleNow) {
				pendingLocateNodeIdRef.current = null;
				updateSelection({ kind: "node", id: nodeId });
				if (shouldLocate) centerOnNode(nodeId);
				return;
			}
			const targetDrill = resolveDrillPathForNode(props.graph, nodeId);
			const currentKey = effectiveDrillPathKey;
			const nextKey = targetDrill.join("/");
			if (nextKey !== currentKey) {
				pendingLocateNodeIdRef.current = shouldLocate ? nodeId : null;
				setDrillPath(targetDrill);
			}
			updateSelection({ kind: "node", id: nodeId });
			if (shouldLocate && nextKey === currentKey) {
				centerOnNode(nodeId);
			}
		},
		[effectiveGraph.nodes, props.graph, effectiveDrillPathKey, updateSelection, centerOnNode],
	);
	const locateNode = useCallback(
		(nodeId: string) => {
			if (effectiveGraph.nodes.some((n) => n.graph_node_id === nodeId)) {
				pendingLocateNodeIdRef.current = null;
				centerOnNode(nodeId);
				return;
			}
			revealNode(nodeId, true);
		},
		[effectiveGraph.nodes, centerOnNode, revealNode],
	);
	useEffect(() => {
		const pending = pendingLocateNodeIdRef.current;
		if (!pending) return;
		if (!effectiveGraph.nodes.some((n) => n.graph_node_id === pending)) return;
		let frame2 = 0;
		const frame1 = requestAnimationFrame(() => {
			frame2 = requestAnimationFrame(() => {
				centerOnNode(pending, () => {
					if (pendingLocateNodeIdRef.current === pending) {
						pendingLocateNodeIdRef.current = null;
					}
				});
			});
		});
		return () => {
			cancelAnimationFrame(frame1);
			if (frame2) cancelAnimationFrame(frame2);
		};
	}, [effectiveGraph, centerOnNode]);

	const lastHandledLocateSeqRef = useRef<number | null>(null);
	useEffect(() => {
		if (!props.locateRequest || props.locateRequest.graphId !== props.graphId) return;
		if (lastHandledLocateSeqRef.current === props.locateRequest.sequence) return;
		lastHandledLocateSeqRef.current = props.locateRequest.sequence;
		cancelPendingNodeClick();
		revealNode(props.locateRequest.nodeId, true);
	}, [props.locateRequest, props.graphId, cancelPendingNodeClick, revealNode]);

	// Emit active subgraph context (either a selected folded GraphCall card or the currently drilled subgraph)
	// so the left sidebar can highlight the Level-1 target Graph and display its live scoped variables.
	const activeSubgraphChangeRef = useRef(props.onActiveSubgraphChange);
	useEffect(() => {
		activeSubgraphChangeRef.current = props.onActiveSubgraphChange;
	}, [props.onActiveSubgraphChange]);
	const parentPreviewId =
		effectiveGraph.preview_ref?.kind === "graph_preview"
			? effectiveGraph.preview_ref.graph_preview_id
			: undefined;
	const parentVersionId = props.flowRun?.graph_version_id ?? effectiveGraph.graph_version_id;
	const parentFlowRunId = props.flowRun?.flow_run_id;
	const liveVariables = props.flowRun?.variables;
	const activeSubgraph = useMemo<ActiveSubgraphContext | null>(() => {
		if (selected?.kind === "node") {
			const node = effectiveGraph.nodes.find((n) => n.graph_node_id === selected.id);
			const summary = node?.subgraph_call_summary;
			if (summary?.target_graph_id) {
				return {
					parentGraphId: props.graphId,
					...(parentVersionId ? { parentGraphVersionId: parentVersionId } : {}),
					...(parentPreviewId ? { parentGraphPreviewId: parentPreviewId } : {}),
					...(parentFlowRunId ? { parentFlowRunId } : {}),
					targetGraphId: summary.target_graph_id,
					targetGraphName: summary.target_graph_name,
					callPath: [...summary.call_path],
					callPathKey: summary.call_path.join("/"),
					mode: "selected",
					...(summary.target_variables ? { variableBindings: summary.target_variables } : {}),
					...(liveVariables ? { liveVariables } : {}),
				};
			}
		}
		if (subgraphProjection.drilledTarget?.targetGraphId) {
			return {
				parentGraphId: props.graphId,
				...(parentVersionId ? { parentGraphVersionId: parentVersionId } : {}),
				...(parentPreviewId ? { parentGraphPreviewId: parentPreviewId } : {}),
				...(parentFlowRunId ? { parentFlowRunId } : {}),
				targetGraphId: subgraphProjection.drilledTarget.targetGraphId,
				targetGraphName: subgraphProjection.drilledTarget.targetGraphName,
				callPath: subgraphProjection.drilledTarget.callPath,
				callPathKey: subgraphProjection.drilledTarget.callPathKey,
				mode: "drilled",
				...(subgraphProjection.drilledTarget.variableBindings
					? { variableBindings: subgraphProjection.drilledTarget.variableBindings }
					: {}),
				...(liveVariables ? { liveVariables } : {}),
			};
		}
		return null;
	}, [
		selected,
		effectiveGraph.nodes,
		props.graphId,
		parentVersionId,
		parentPreviewId,
		parentFlowRunId,
		liveVariables,
		subgraphProjection.drilledTarget,
	]);
	useEffect(() => {
		activeSubgraphChangeRef.current?.(activeSubgraph);
	}, [activeSubgraph]);
	useEffect(() => () => activeSubgraphChangeRef.current?.(null), []);

	// Follow keeps the running nodes ON THE CURRENT LEVEL in the middle of the canvas.
	// It never auto-drills or kicks the user out of their current level; when an outer loop
	// re-enters this subgraph, the visit counter in `followKey` ensures smooth re-centering.
	const rawRunningIds = playback
		? [...player.frame?.nodes ?? []].filter(([, state]) => state.state === "running").map(([id]) => id)
		: props.graph.nodes.filter(node => node.runtime?.current).map(node => node.graph_node_id);
	const followProjection = useMemo(
		() =>
			projectRunningIdsToVisibleLevel({
				rawRunningIds,
				visibleNodeIdByExpandedId: subgraphProjection.visibleNodeIdByExpandedId,
				visitCounts: nodeOverlay.visitCounts,
				cardEnterNodeIdByCardId: subgraphProjection.cardEnterNodeIdByCardId,
			}),
		[
			rawRunningIds.join("|"),
			subgraphProjection.visibleNodeIdByExpandedId,
			subgraphProjection.cardEnterNodeIdByCardId,
			nodeOverlay.visitCounts,
		],
	);
	const runningKey = followProjection.followKey;
	const visibleRunningIdsKey = followProjection.visibleIds.join("|");
	useEffect(() => {
		if (!followRunning || !runningKey || !visibleRunningIdsKey) return;
		if (pendingLocateNodeIdRef.current) return;
		const frame = requestAnimationFrame(() => {
			if (pendingLocateNodeIdRef.current) return;
			const boxes = visibleRunningIdsKey.split("|").flatMap(id => {
				const node = flowRunInstance.current?.getNode(id);
				return node ? [{ x: node.position.x, y: node.position.y, width: node.measured?.width ?? node.width ?? 0, height: node.measured?.height ?? node.height ?? 0 }] : [];
			});
			const pane = inspectorLayout.ref.current?.querySelector(".react-flow")?.getBoundingClientRect();
			const target = pane?.width && pane.height && flowRunInstance.current ? followViewport(boxes, pane, flowRunInstance.current.getViewport().zoom) : undefined;
			if (target) void flowRunInstance.current?.setCenter(target.x, target.y, { zoom: target.zoom, duration: 400 });
		});
		return () => cancelAnimationFrame(frame);
	}, [followRunning, runningKey, visibleRunningIdsKey]);
	const toggleFollowRunning = () => {
		setFollowRunning(!followRunning);
		storeFollowRunning(!followRunning);
	};
	// During playback, the Inspector shows the selected node (or folded GraphCall card) as it was at the current playback step.
	const inspectedNodeId = selected?.kind === "node" ? selected.id : selected?.kind === "guard" ? selected.nodeId : undefined;
	const playbackInspector = playback && inspectedNodeId ? nodeOverlay.playback?.get(inspectedNodeId) ?? "pending" : undefined;
	const startPlayback = props.flowRun?.nodes.some(run => run.started_at)
		? () => {
			if (!props.flowRun) return;
			const next = buildFlowRunPlayback(props.graph, props.flowRun);
			if (next.steps.length) setPlayback(next);
		}
		: undefined;

	return (
		<div ref={inspectorLayout.ref} className={`${inspectorLayout.className}${edgeMotionPaused ? " graph-motion-paused" : ""}${playback ? " graphPlaybackActive" : ""}`} style={inspectorLayout.style}>
			<ReactFlow
				nodes={nodes}
				edges={edges}
				nodeTypes={GRAPH_NODE_TYPES}
				edgeTypes={GRAPH_EDGE_TYPES}
				onNodeClick={(_, node) => {
					cancelPendingNodeClick();
					nodeClickTimer.current = setTimeout(() => {
						nodeClickTimer.current = undefined;
						updateSelection({ kind: "node", id: node.id });
					}, 200);
				}}
				onNodeDoubleClick={(_, node) => {
					cancelPendingNodeClick();
					updateSelection({ kind: "node", id: node.id });
					openNode(node.id);
				}}
				onKeyDown={(event) => {
					const target = event.target;
					if (
						event.key !== "Enter" ||
						!(target instanceof HTMLElement) ||
						!target.classList.contains("react-flow__node")
					)
						return;
					event.preventDefault();
					openNode(target.dataset.id ?? "");
				}}
				onEdgeClick={(_, edge) => {
					cancelPendingNodeClick();
					updateSelection({ kind: "edge", id: edge.id });
				}}
				onPaneClick={clearSelection}
				onInit={(instance) => {
					flowRunInstance.current = instance;
				}}
				onMoveEnd={(_, viewport) =>
					storeGraphViewState(storageKey, { viewport })
				}
				onNodeDragStop={(_, node) =>
					storeGraphViewState(storageKey, {
						positions: { [node.id]: node.position },
					})
				}
				onNodeDragStart={(_, node) =>
					setMovedNodeIds((current) => new Set(current).add(node.id))
				}
				onNodesChange={onNodesChange}
				defaultViewport={initialViewState.viewport}
				fitView={!initialViewState.viewport}
				fitViewOptions={GRAPH_INSPECTOR_FIT_VIEW_OPTIONS}
				minZoom={0.05}
				nodesConnectable={false}
				nodesDraggable
			>
				<Background />
				<GraphRegions graph={effectiveGraph} nodes={nodes} movedNodeIds={movedNodeIds} />
				{subgraphProjection.hasSubgraphs ? (
					<Panel position="top-right" className="graph-subgraph-breadcrumbs nodrag nopan">
						<button type="button" className="text-button" onClick={() => setDrillPath([])} disabled={drillPath.length === 0}>
							Root
						</button>
						{subgraphProjection.breadcrumbs.map((crumb, index) => (
							<span key={crumb.callPathKey} className="graph-subgraph-crumb">
								<span aria-hidden="true">/</span>
								<button
									type="button"
									className="text-button"
									onClick={() => setDrillPath(drillPath.slice(0, index + 1))}
									disabled={index === subgraphProjection.breadcrumbs.length - 1}
								>
									{crumb.callSiteId} ({crumb.targetGraphName})
								</button>
							</span>
						))}
						{subgraphProjection.activeEnterNodeId &&
						(nodeOverlay.visitCounts.get(subgraphProjection.activeEnterNodeId) ?? 0) > 0 ? (
							<span
								className="graph-subgraph-visit-pill"
								data-testid="subgraph-visit-count"
								title="Number of times this subgraph call has been entered in this FlowRun"
							>
								Visit #{nodeOverlay.visitCounts.get(subgraphProjection.activeEnterNodeId)}
							</span>
						) : null}
						<button type="button" className="text-button" onClick={toggleExpandAllSubgraphs}>
							{expandedCallSites.size >= subgraphProjection.allCallPathKeys.length ? "Collapse subgraphs" : "Expand inline"}
						</button>
					</Panel>
				) : null}
				<GraphCanvasToolbar
					nodes={effectiveGraph.nodes}
					searchNodes={subgraphProjection.hasSubgraphs ? props.graph.nodes.filter((n) => n.subgraph_boundary?.role !== "exit") : effectiveGraph.nodes}
					onSelect={id => { cancelPendingNodeClick(); revealNode(id, false); }}
					onLocate={locateNode}
					onReset={resetLayout}
					onExportSvg={() => downloadGraphSvg(effectiveGraph, svgFileName(props.exportName ?? props.graphId), avatarSource)}
					followRunning={props.flowRun ? { on: followRunning, onToggle: toggleFollowRunning } : undefined}
					onStartPlayback={playback ? undefined : startPlayback} />
				{playback ? <FlowRunPlaybackControls player={player} terminal={playback.terminal} onExit={() => setPlayback(undefined)} /> : null}
			</ReactFlow>
			{inspectorLayout.resizeHandle}
			<GraphInspector
				headerAction={inspectorLayout.headerAction}
				inspectorExpanded={inspectorLayout.expanded}
				onRestoreSplit={inspectorLayout.restoreSplit}
				onSavedRevision={props.onSavedRevision}
				recoveryNoticeVisible={props.flowRun?.recovery?.needed}
				selection={selected}
				onLocateNode={locateNode}
				onSelectNode={id => updateSelection({ kind: "node", id })}
				onDrillSubgraph={(callPath) => { setDrillPath([...callPath]); updateSelection(null); }}
				onToggleExpandSubgraph={toggleExpandCallSite}
				definitionCoordinate={{ sessionId: props.sessionId, graphId: props.graphId, graphVersionId: effectiveGraph.graph_version_id, graphPreviewId: effectiveGraph.preview_ref?.kind === "graph_preview" ? effectiveGraph.preview_ref.graph_preview_id : undefined }}
				editableBaseSnapshotId={playback || selectedNode?.subgraph_origin ? undefined : props.editableBaseSnapshotId}
				saveBlockedReason={props.saveBlockedReason}
				node={selectedNode}
				edge={selectedEdge}
				nodes={effectiveGraph.nodes}
				edges={effectiveGraph.edges}
				flowRun={props.flowRun}
				playback={playbackInspector}
				selectedNodeRunId={playbackInspector && playbackInspector !== "pending" ? playbackInspector.node_run_id : undefined}
				onOpenNodeRun={props.onOpenNodeRun}
				onOpenOperation={props.onOpenOperation}
				onOpenSource={props.onOpenSource}
				variable={
					selected?.kind === "variable"
						? effectiveGraph.variables.find(
								(variable) => variable.name === selected.id,
							)
						: undefined
				}
				onClose={clearSelection}
			/>
		</div>
	);
}

/** A file name from the Graph's name: characters file systems reject become "-". */
export function svgFileName(name: string): string {
	const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").trim() || "graph";
	return `${base}.svg`;
}

export { GraphCanvas };
