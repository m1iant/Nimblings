// biome-ignore-all lint/suspicious/noArrayIndexKey: graph badges are immutable DTO rows and may contain duplicate content.

import { IdentityAvatar } from "../identityAvatar";
import { graphNodeTeammateId } from "../../graphCanvas/nodePresentation";
import { Handle, type NodeProps, Position, useStore } from "@xyflow/react";
import { memo, useCallback, useSyncExternalStore } from "react";
import { flowRunShowsRunning, runtimeDisplayStatus } from "../flowRuns/runStatus";
import { displayRunStatus } from "../../core";
import { statusClass } from "../components/statusClass";
import { aiNodeDraftKey, hasAINodeDraft, subscribeAINodeDraft } from "./aiNodeDraftStore";
import { NodeKindIcon } from "./nodeKindVisual";
import { displayGraphBadge, displayNodeKind, graphNodeStatusSummary, isVisibleGraphBadge } from "./graphLabels";
import type { GraphNodeData } from "./graphCanvasElements";

/** Memoized so FlowRun refreshes only re-render nodes whose projection changed. */
export const GraphCanvasNode = memo(GraphCanvasNodeView);

function GraphCanvasNodeView(props: NodeProps) {
	const data = props.data as GraphNodeData;
	const zoom = useStore(state => state.transform[2]);
	const node = data.node;
	const draftKey =
		node.node_kind === "AINode" && data.sessionId && data.graphId
			? aiNodeDraftKey(data.sessionId, data.graphId, node.graph_node_id)
			: "";
	const subscribeDraft = useCallback(
		(listener: () => void) => (draftKey ? subscribeAINodeDraft(draftKey, listener) : () => {}),
		[draftKey],
	);
	const readDraftDirty = useCallback(() => (draftKey ? hasAINodeDraft(draftKey) : false), [draftKey]);
	const hasUnsavedDraft = useSyncExternalStore(subscribeDraft, readDraftDirty, readDraftDirty);
	const visibleBadges = data.playback ? [] : node.badges?.filter(badge => badge.kind !== "teammate" && isVisibleGraphBadge(badge)) ?? [];
	const teammateId = graphNodeTeammateId(node);
	const statusSummary = data.playback ? undefined : graphNodeStatusSummary(node, data.flowStatus);
	const isGuardSelected =
		data.selection?.kind === "guard" &&
		data.selection.nodeId === node.graph_node_id;
	const playback = data.playback;
	// Calling a tool reads as running; waiting for the user (yellow) wins over running (green).
	const runtimeStatus = displayRunStatus(playback === "pending" ? "" : playback ? playback.status
		: statusSummary?.status ?? node.runtime?.status ?? "");
	const isCurrent = playback ? playback !== "pending" && playback.state === "running" : node.runtime?.current === true;
	const needsUser = playback ? isCurrent && playback !== "pending" && USER_WAIT_STATUSES.has(playback.status)
		: node.runtime?.current === true && node.runtime.needs_user_input === true;
	// Started and unfinished work stays running through every internal step, so the halo never blinks.
	const isRunningNode = !needsUser && (playback ? isCurrent && runtimeStatus === "running"
		: node.runtime?.current === true && runtimeDisplayStatus(node.runtime) === "running" && flowRunShowsRunning(data.flowStatus));
	const runtimeStatusClass = needsUser ? "warning" : runtimeStatus === "ran" ? "visited"
		: runtimeStatus === "interrupted" ? "stopped"
		: runtimeStatus === "ready" ? "info" : statusClass(runtimeStatus);
	const guards = node.guards ?? [];
	const renderGuard = (port: "in" | "out") => {
		if (!guards.some((guard) => guard.port === port)) return <span aria-hidden="true" />;
		const label = port === "in" ? "In guard" : "Out guard";
		return <button
			type="button"
			className={`graph-port ${port} ${data.selection?.kind === "guard" && data.selection.nodeId === node.graph_node_id && data.selection.port === port ? "selected" : ""}`}
			aria-label={`${label} for ${node.label}`}
			onClick={(event) => {
				event.stopPropagation();
				data.onGuard({ kind: "guard", id: `${node.graph_node_id}:${port}`, nodeId: node.graph_node_id, port });
			}}
		>{label}</button>;
	};
	const subgraphSummary = node.subgraph_call_summary;
	const shapeClass = `graph-node ${node.shape} ${subgraphSummary ? "graph-node-subgraph-call" : ""} ${teammateId ? "has-identity-avatar" : ""} ${runtimeStatusClass} ${
		isCurrent ? "current" : ""
	} ${playback === "pending" ? "graphPlaybackPending" : ""} ${
		props.selected || data.selection?.id === node.graph_node_id
			? "selected"
			: ""
	} ${isGuardSelected ? "guard-selected" : ""} ${guards.length ? "has-guards" : ""} focus-${data.focusState}`;
	return (
		<div
			className={shapeClass}
			data-node-kind={node.node_kind}
			data-current={isCurrent ? "true" : undefined}
			data-playback={playback ? (playback === "pending" ? "pending" : playback.state) : undefined}
			data-runtime-status={runtimeStatus || undefined}
			data-running={isRunningNode ? "true" : undefined}
			data-needs-user={needsUser ? "true" : undefined}
			style={runningHaloStyle(zoom)}
		>
			{isRunningNode || needsUser ? <span key="running-halo" className="graph-running-halo" data-tone={needsUser ? "input" : "running"} aria-hidden="true" /> : null}
			{hasUnsavedDraft ? <span className="graph-node-draft-badge" title="Unsaved draft">Draft</span> : null}
			{data.visitNo && data.visitNo > 1 ? <span className="graph-node-visit" title={`Visit ${data.visitNo} of this node in the FlowRun`}>#{data.visitNo}</span> : null}
			<Handle
				className="graph-flow-handle"
				type="target"
				position={Position.Top}
				id="target-top"
			/>
			<Handle
				className="graph-flow-handle"
				type="source"
				position={Position.Bottom}
				id="source-bottom"
			/>
			<Handle
				className="graph-flow-handle"
				type="target"
				position={Position.Left}
				id="target-left"
			/>
			<Handle
				className="graph-flow-handle"
				type="source"
				position={Position.Left}
				id="source-left"
			/>
			<Handle
				className="graph-flow-handle"
				type="source"
				position={Position.Right}
				id="source-right"
			/>
			<Handle
				className="graph-flow-handle"
				type="target"
				position={Position.Right}
				id="target-right"
			/>
			{isRunningNode ? <svg className="graph-node-beam" aria-hidden="true" focusable="false"><rect pathLength={100} /></svg> : null}
			{guards.length ? <div className="graph-node-guards">
				{renderGuard("in")}
				{renderGuard("out")}
			</div> : null}
			<div className="graph-node-content">
				<NodeKindIcon kind={node.node_kind} tinted className="graph-node-icon" />
				<IdentityAvatar teammateId={teammateId} className="graph-identity-avatar" />
				<div className="graph-node-text">
					{/* Every card names its type in small grey text, Decision included. */}
					<div className="graph-node-kind">{displayNodeKind(node.node_kind)}</div>
					<div className="graph-node-title" title={node.label}>{node.label}</div>
					{subgraphSummary ? (
						<div className="graph-node-subgraph-meta" title={`${subgraphSummary.target_graph_name} (${subgraphSummary.target_preview_id})`}>
							{subgraphSummary.target_graph_name} · {subgraphSummary.inner_node_count} nodes
						</div>
					) : null}
				</div>
				{runtimeStatusClass === "success" ? <span className="graph-node-check" role="img" aria-label="Completed">✓</span> : null}
			</div>
			<div className="graph-node-labels">
				{isRunningNode ? <span className="graph-node-running-label">{subgraphSummary?.active_node_label ? `Running: ${subgraphSummary.active_node_label}` : "Running"}</span> : null}
				{needsUser ? <span className="graph-node-running-label graph-node-needs-user-label">{subgraphSummary?.blocked_reason ? `! ${subgraphSummary.blocked_reason}` : "! Waiting for you"}</span> : null}
				{visibleBadges.length ? (
					<section className="graph-badges" aria-label="Node badges">
						{visibleBadges.map((badge, index) => (
							<span
								key={`${badge.kind}:${badge.label ?? badge.status ?? ""}:${index}`}
								className={`graph-badge ${badge.kind}`}
							>
								{displayGraphBadge(badge)}
							</span>
						))}
					</section>
				) : null}
			</div>
		</div>
	);
}

const USER_WAIT_STATUSES = new Set(["waiting_input", "waiting_interaction"]);


/** The running glow, in screen pixels: strong when the Graph is zoomed out and cards are small,
 * only a faint rim at reading size so it does not shout. */
export function runningHaloStyle(zoom: number): React.CSSProperties {
	const z = Math.max(.15, zoom);
	const near = Math.min(1, Math.max(0, (z - .45) / .55));
	const mix = (far: number, close: number) => far + (close - far) * near;
	return {
		"--running-halo-spread": `${Math.min(48, mix(8, 1.5) / z)}px`,
		"--running-halo-blur": `${Math.min(68, mix(14, 7) / z)}px`,
		"--running-halo-alpha": mix(.65, .28).toFixed(2),
		"--running-halo-fill": z < .45 ? ".26" : "0",
	} as React.CSSProperties;
}
