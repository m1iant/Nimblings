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
	const matches = props.nodes.filter(node => `${node.label} ${node.node_kind}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
	return <>
		<Panel position="top-left" className="graph-finder nodrag nopan">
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
				{matches.length ? matches.map(node => <div key={node.graph_node_id} className="graph-finder-result">
					<button type="button" className="graph-finder-select" onClick={() => { props.onSelect(node.graph_node_id); setOpen(false); }}>
						<span className="muted">{displayNodeKind(node.node_kind)}{node.runtime ? ` · ${displayStatusText(node.runtime.status ?? "ready")}` : ""}</span>
						<span>{node.label}</span>
					</button>
					<button type="button" className="text-button graph-finder-focus" aria-label={`Locate ${node.label} at readable zoom`} onClick={() => { props.onSelect(node.graph_node_id); props.onLocate(node.graph_node_id); setOpen(false); }}><LocateFixed size={14} /> Locate</button>
				</div>) : <p>No nodes match “{query}”.</p>}
			</section> : null}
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
		const panel = stage.current?.querySelector<HTMLElement>(".graph-inspector");
		if (!panel || !key) return;
		let saved: ReadingPosition | undefined;
		try { const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
			if (value && Number.isFinite(value.scrollTop) && Array.isArray(value.openSections) && value.openSections.every((item: unknown) => typeof item === "string")) saved = value;
		} catch { /* Browser storage may be unavailable. */ }
		const sections = () => Array.from(panel.querySelectorAll<HTMLDetailsElement>("details"));
		const name = (detail: HTMLDetailsElement) => detail.querySelector(":scope > summary")?.textContent?.trim() ?? "";
		let restoring = Boolean(saved);
		let frame = 0;
		const store = () => {
			if (restoring) return;
			try { sessionStorage.setItem(key, JSON.stringify({ scrollTop: panel.scrollTop, openSections: sections().filter(detail => detail.open).map(name) } satisfies ReadingPosition)); } catch { /* Preserve normal interaction without storage. */ }
		};
		const observer = new MutationObserver(() => { if (restoring) scheduleRestore(); });
		const restore = () => {
			if (!saved || !restoring) return;
			const current = sections();
			for (const detail of current) detail.open = saved.openSections.includes(name(detail));
			panel.scrollTop = saved.scrollTop;
			if (saved.openSections.every(section => current.some(detail => name(detail) === section))) {
				restoring = false;
				observer.disconnect();
			}
		};
		function scheduleRestore() { cancelAnimationFrame(frame); frame = requestAnimationFrame(restore); }
		const interacted = () => { restoring = false; observer.disconnect(); };
		panel.addEventListener("scroll", store);
		panel.addEventListener("toggle", store, true);
		for (const event of ["pointerdown", "wheel", "keydown"]) panel.addEventListener(event, interacted);
		if (saved) { observer.observe(panel, { childList: true, subtree: true }); scheduleRestore(); }
		return () => {
			cancelAnimationFrame(frame); observer.disconnect(); store();
			panel.removeEventListener("scroll", store); panel.removeEventListener("toggle", store, true);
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
	graph: GraphCanvasDTO;
	flowRun?: FlowRunPageDTO;
	selection?: GraphSelection | null;
	onSelectionChange?: (selection: GraphSelection | null) => void;
	onRelatedVariablesChange?: (sourceKey: string, variableNames: readonly string[] | undefined) => void;
	onOpenNodeRun?: (node: GraphVisualNodeDTO) => void;
	onOpenSource?: (node: GraphVisualNodeDTO) => void;
	onOpenOperation?: (operationId: string, title: string) => void;
}) {
	const storageKey = graphViewStorageKey(props.sessionId, props.graphId);
	const initialViewState = useMemo(
		() => readGraphViewState(storageKey),
		[storageKey],
	);
	const avatarSource = useTeammateAvatarSource();
	const [playback, setPlayback] = useState<FlowRunPlayback>();
	const player = useFlowRunPlayback(playback, () => setPlayback(undefined));
	// Playback belongs to the FlowRun it was started from.
	const playbackRunId = props.flowRun?.flow_run_id;
	useEffect(() => setPlayback(undefined), [playbackRunId]);
	const [followRunning, setFollowRunning] = useState(readFollowRunning);
	const visitCounts = useMemo(() => graphVisitCounts(props.flowRun), [props.flowRun]);
	const nodeOverlay = useMemo<NodeVisitMarks>(() => ({
		visitCounts: playback ? new Map([...player.frame?.nodes ?? []].map(([id, state]) => [id, state.visit_no])) : visitCounts,
		playback: playback ? player.frame?.nodes ?? new Map() : undefined,
	}), [playback, player.frame, visitCounts]);
	const [selected, setSelected] = useState<GraphSelection | null>(() => {
		const initialSelection =
			props.selection !== undefined
				? props.selection
				: initialViewState.selection;
		return graphHasSelection(props.graph, initialSelection)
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
		const sourceKey = props.graph.preview_ref?.kind === "graph_preview"
			? `preview:${props.graph.preview_ref.graph_preview_id}`
			: props.graph.graph_version_id ? `version:${props.graph.graph_version_id}` : undefined;
		if (sourceKey) relatedVariablesChangeRef.current?.(
			sourceKey,
			graphVariableNamesForSelection(props.graph.variables, selected),
		);
	}, [props.graph, selected]);
	// useNodesState reads its argument once; later projections come from the effect below.
	const [initialNodes] = useState(() =>
		projectGraphNodes(
			props.graph,
			props.flowRun,
			selected,
			initialViewState.positions,
			updateSelection,
			nodeOverlay,
		),
	);
	const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
	const [movedNodeIds, setMovedNodeIds] = useState(
		() => new Set(Object.keys(initialViewState.positions ?? {}).filter((id) => props.graph.nodes.some((node) => node.graph_node_id === id))),
	);
	const flowRunInstance = useRef<ReactFlowInstance<Node, Edge> | null>(null);
	const previousLayoutKey = useRef(props.graph.layout.cache_key);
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
		if (props.selection && !graphHasSelection(props.graph, props.selection)) {
			// Also clear the tab owner after an uncached revision remounted this canvas.
			updateSelection(null);
		} else setSelected(props.selection);
	}, [cancelPendingNodeClick, props.selection, props.graph, updateSelection]);

	useEffect(() => {
		if (graphHasSelection(props.graph, selected)) return;
		updateSelection(null);
	}, [props.graph, selected, updateSelection]);

	useEffect(() => {
		storeGraphViewState(storageKey, { selection: selected });
	}, [selected, storageKey]);

	useEffect(() => {
		const changedLayout = previousLayoutKey.current !== props.graph.layout.cache_key;
		previousLayoutKey.current = props.graph.layout.cache_key;
		setNodes((current) => {
			const positions = retainedGraphNodePositions(current, movedNodeIds, changedLayout);
			const next = projectGraphNodes(
				props.graph,
				props.flowRun,
				selected,
				positions,
				updateSelection,
				nodeOverlay,
			);
			return reuseUnchangedGraphNodes(current, next);
		});
		if (changedLayout) setMovedNodeIds((current) => {
			const valid = new Set([...current].filter((id) => props.graph.nodes.some((node) => node.graph_node_id === id)));
			return valid.size === current.size ? current : valid;
		});
	}, [props.graph, props.flowRun, selected, setNodes, updateSelection, movedNodeIds, nodeOverlay]);
	useEffect(() => {
		const saved = readGraphViewState(storageKey);
		const validIds = new Set(props.graph.nodes.map((node) => node.graph_node_id));
		if (saved.positions) storeGraphViewState(storageKey, {
			positions: Object.fromEntries(Object.entries(saved.positions).filter(([id]) => validIds.has(id))),
		}, true);
	}, [props.graph.nodes, storageKey]);

	const focus = useMemo(
		() => resolveGraphFocus(props.graph, graphVisualizerSelection(selected)),
		[props.graph, selected],
	);
	const graphEdges = props.graph.edges;
	const graphNodes = props.graph.nodes;
	const layoutEdges = props.graph.layout.edges;
	const layoutDirection = props.graph.layout.direction;
	const joinArrivals = props.graph.join_arrivals;
	const edges: Edge[] = useMemo(() => {
		const targetKinds = new Map(graphNodes.map(node => [node.graph_node_id, node.node_kind]));
		const edgeLayoutById = new Map(
			(layoutEdges ?? []).map((edge) => [edge.edge_id, edge]),
		);
		const nodePositionById = new Map(
			nodes.map((node) => [node.id, node.position]),
		);
		const moving = new Map((playback ? player.frame?.moving ?? [] : []).map(step => [step.edge_id, step]));
		// Branch arrivals at a join: the current playback step's during playback, else the Run's latest round.
		const arrivals: ReadonlyMap<string, GraphEdgeArrival> = playback ? player.frame?.arrivals ?? new Map()
			: new Map((joinArrivals ?? []).map(arrival => [arrival.edge_id, { outcome: arrival.outcome }]));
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
						: { state: player.frame?.travelled.has(edge.edge_id) ? "travelled" : "idle" },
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
	}, [graphEdges, graphNodes, layoutEdges, layoutDirection, nodes, movedNodeIds, focus, selected, updateSelection, playback, player.frame, player.clock, player.index, joinArrivals, edgeMotionPaused]);
	const selectedNode =
		selected?.kind === "node"
			? props.graph.nodes.find((node) => node.graph_node_id === selected.id)
			: undefined;
	const selectedEdge =
		selected?.kind === "edge"
			? props.graph.edges.find((edge) => edge.edge_id === selected.id)
			: undefined;
	const openNode = (nodeId: string) => {
		const node = props.graph.nodes.find(
			(candidate) => candidate.graph_node_id === nodeId,
		);
		if (node) props.onOpenNodeRun?.(node);
	};
	const resetLayout = () => {
		const resetNodes = projectGraphNodes(
			props.graph,
			props.flowRun,
			selected,
			undefined,
			updateSelection,
			nodeOverlay,
		);
		setNodes(resetNodes);
		setMovedNodeIds(new Set());
		storeGraphViewState(storageKey);
		requestAnimationFrame(
			() =>
				void flowRunInstance.current?.fitView(GRAPH_INSPECTOR_FIT_VIEW_OPTIONS),
		);
	};
	const locateNode = useCallback((nodeId: string) => {
		// Run after the selected Inspector has its real width; never called by selection itself.
		requestAnimationFrame(() => {
			const node = flowRunInstance.current?.getNode(nodeId);
			if (!node) return;
			const zoom = Math.max(.85, flowRunInstance.current?.getViewport().zoom ?? .85);
			void flowRunInstance.current?.setCenter(node.position.x + (node.measured?.width ?? node.width ?? 0) / 2, node.position.y + (node.measured?.height ?? node.height ?? 0) / 2, { zoom });
		});
	}, []);

	useEffect(() => {
		if (!props.locateRequest || props.locateRequest.graphId !== props.graphId) return;
		cancelPendingNodeClick();
		updateSelection({ kind: "node", id: props.locateRequest.nodeId });
		locateNode(props.locateRequest.nodeId);
	}, [props.locateRequest, props.graphId, cancelPendingNodeClick, updateSelection, locateNode]);

	// Focus keeps the running nodes in the middle of the canvas: one node, or the middle of several parallel ones.
	const runningIds = playback
		? [...player.frame?.nodes ?? []].filter(([, state]) => state.state === "running").map(([id]) => id)
		: props.graph.nodes.filter(node => node.runtime?.current).map(node => node.graph_node_id);
	const runningKey = runningIds.sort().join("|");
	useEffect(() => {
		if (!followRunning || !runningKey) return;
		const frame = requestAnimationFrame(() => {
			const boxes = runningKey.split("|").flatMap(id => {
				const node = flowRunInstance.current?.getNode(id);
				return node ? [{ x: node.position.x, y: node.position.y, width: node.measured?.width ?? node.width ?? 0, height: node.measured?.height ?? node.height ?? 0 }] : [];
			});
			const pane = inspectorLayout.ref.current?.querySelector(".react-flow")?.getBoundingClientRect();
			const target = pane?.width && pane.height && flowRunInstance.current ? followViewport(boxes, pane, flowRunInstance.current.getViewport().zoom) : undefined;
			if (target) void flowRunInstance.current?.setCenter(target.x, target.y, { zoom: target.zoom, duration: 400 });
		});
		return () => cancelAnimationFrame(frame);
	}, [followRunning, runningKey]);
	const toggleFollowRunning = () => {
		setFollowRunning(!followRunning);
		storeFollowRunning(!followRunning);
	};
	// During playback, the Inspector shows the selected node as it was at the current playback step.
	const inspectedNodeId = selected?.kind === "node" ? selected.id : selected?.kind === "guard" ? selected.nodeId : undefined;
	const playbackInspector = playback && inspectedNodeId ? player.frame?.nodes.get(inspectedNodeId) ?? "pending" : undefined;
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
				<GraphRegions graph={props.graph} nodes={nodes} movedNodeIds={movedNodeIds} />
				<GraphCanvasToolbar nodes={props.graph.nodes} onSelect={id => { cancelPendingNodeClick(); updateSelection({ kind: "node", id }); }} onLocate={locateNode} onReset={resetLayout}
					onExportSvg={() => downloadGraphSvg(props.graph, svgFileName(props.exportName ?? props.graphId), avatarSource)}
					followRunning={props.flowRun ? { on: followRunning, onToggle: toggleFollowRunning } : undefined}
					onStartPlayback={playback ? undefined : startPlayback} />
				{playback ? <FlowRunPlaybackControls player={player} terminal={playback.terminal} onExit={() => setPlayback(undefined)} /> : null}
			</ReactFlow>
			{inspectorLayout.resizeHandle}
			<GraphInspector
				headerAction={inspectorLayout.headerAction}
				recoveryNoticeVisible={props.flowRun?.recovery?.needed}
				selection={selected}
				onLocateNode={locateNode}
				onSelectNode={id => updateSelection({ kind: "node", id })}
				definitionCoordinate={{ sessionId: props.sessionId, graphId: props.graphId, graphVersionId: props.graph.graph_version_id, graphPreviewId: props.graph.preview_ref?.kind === "graph_preview" ? props.graph.preview_ref.graph_preview_id : undefined }}
				editableBaseSnapshotId={playback ? undefined : props.editableBaseSnapshotId}
				node={selectedNode}
				edge={selectedEdge}
				nodes={props.graph.nodes}
				edges={props.graph.edges}
				flowRun={props.flowRun}
				playback={playbackInspector}
				selectedNodeRunId={playbackInspector && playbackInspector !== "pending" ? playbackInspector.node_run_id : undefined}
				onOpenNodeRun={props.onOpenNodeRun}
				onOpenOperation={props.onOpenOperation}
				onOpenSource={props.onOpenSource}
				variable={
					selected?.kind === "variable"
						? props.graph.variables.find(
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
