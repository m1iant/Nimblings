import { readQueryFn } from "../data/readQueryAttempt";
import { ExternalLink, LocateFixed, X } from "lucide-react";
import type { PlaybackNodeState } from "./graphPlayback";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import type { CommandResultDTO } from "../../core";
import type { FlowRunPageDTO, NodeRunSummaryDTO } from "../../server";
import type { GraphVariableVisualDTO, GraphVisualEdgeDTO, GraphVisualNodeDTO } from "../../graphCanvas";
import { statusClass } from "../components/statusClass";
import { displayStatusText, isTerminalFlowRunStatus } from "../components/statusText";
import { displayEdgeCondition, displayEdgeKind, displayNodeKind, displayTextPreview, graphNodeLabel, graphNodeStatusSummary, graphNodeSubtitle } from "./graphLabels";
import type { GraphGuardSelection, GraphSelection } from "./graphFocus";
import { SourceCodeViewer } from "../components/sourceCodeViewer";
import { readableInternalJsonText, readableToolValue } from "../components/readableToolValue";
import { readContentText } from "../data/readClient";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { ReadState } from "../data/pageReadState";
import { AINodeTeammate } from "./aiNodeTeammate";
import { VariableValueView } from "../components/variableValueView";
import { JsonTreeView, parseJsonTreeText } from "../components/jsonTreeView";
import { useAINodeEditController } from "./graphAINodeEditor";
import { MessageContent } from "../components/messageMarkdown";
import { NodeKindIcon } from "./nodeKindVisual";
import { AINodeTaskDetail, useAINodeDefinition } from "./graphInspectorAINodeTask";
import { guardChecksForSelection, latestByCreatedAt, nodeDetailOperationId, nodeRunDetails } from "./graphInspectorNodeRun";
import "./inspector.css";

export type NodeDefinitionCoordinate = {
	sessionId: string;
	graphId: string;
	graphVersionId?: string;
	graphPreviewId?: string;
};

type GraphInspectorProps = {
	selection: GraphSelection | null;
	node?: GraphVisualNodeDTO;
	edge?: GraphVisualEdgeDTO;
	variable?: GraphVariableVisualDTO;
	nodes: readonly GraphVisualNodeDTO[];
	edges: readonly GraphVisualEdgeDTO[];
	flowRun?: FlowRunPageDTO;
	selectedNodeRunId?: string;
	/** While the canvas plays back the FlowRun: the selected node's state at the current playback step. */
	playback?: PlaybackNodeState | "pending";
	definitionCoordinate?: NodeDefinitionCoordinate;
	editableBaseSnapshotId?: string;
	saveBlockedReason?: string;
	hideClose?: boolean;
	headerAction?: ReactNode;
	inspectorExpanded?: boolean;
	onRestoreSplit?: () => void;
	onSavedRevision?: (result: CommandResultDTO) => void;
	recoveryNoticeVisible?: boolean;
	onOpenNodeRun?: (node: GraphVisualNodeDTO) => void;
	onOpenOperation?: (operationId: string, title: string) => void;
	onOpenSource?: (node: GraphVisualNodeDTO) => void;
	onLocateNode?: (nodeId: string) => void;
	onSelectNode?: (nodeId: string) => void;
	onDrillSubgraph?: (callPath: readonly string[]) => void;
	onToggleExpandSubgraph?: (callPathKey: string) => void;
	onClose: () => void;
};

function GraphInspector(props: GraphInspectorProps) {
	const tabIdBase = `inspector-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const closeButton = props.hideClose ? null : (
		<div className="graph-inspector-tools">
			{props.headerAction}
			<button
				type="button"
				className="icon-button graph-inspector-close"
				aria-label="Close inspector"
				onClick={props.onClose}
			>
				<X size={14} />
			</button>
		</div>
	);
	if (props.selection?.kind === "guard") {
		return <GuardInspector {...props} selection={props.selection} closeButton={closeButton} />;
	}
	if (props.selection?.kind === "variable" && props.variable) {
		return <VariableInspector {...props} variable={props.variable} closeButton={closeButton} />;
	}
	if (props.edge) {
		return <EdgeInspector {...props} edge={props.edge} closeButton={closeButton} />;
	}
	if (props.node) {
		return <NodeInspector {...props} node={props.node} closeButton={closeButton} tabIdBase={tabIdBase} />;
	}
	return null;
}

type BranchProps = GraphInspectorProps & { closeButton: ReactNode };

function GuardInspector(props: BranchProps & { selection: Extract<GraphSelection, { kind: "guard" }> }) {
	const { closeButton } = props;
	const selection = props.selection;
	const owner = props.nodes.find((node) => node.graph_node_id === selection.nodeId);
	// A node the playback has not reached yet has had no checks at that step.
	const guardChecks = props.playback === "pending" ? [] : guardChecksForSelection(props.flowRun, selection, props.selectedNodeRunId);
	const latestGuard = latestByCreatedAt(guardChecks);
	const guardConfig = owner?.guards?.find((guard) => guard.port === selection.port);
	const guardStatus = latestGuard?.outcome ?? "configured";
	const heading =
		selection.port === "in"
			? "Input guard"
			: selection.port === "out"
				? "Output guard"
				: "Guard detail";
	return (
		<aside className="graph-inspector">
			<div className="graph-inspector-fixed">
				<div className="graph-inspector-topbar">
					<div className="eyebrow">Inspector</div>
					{closeButton}
				</div>
				<div className="graph-inspector-heading">
					<h3>{heading} · {owner?.label ?? selection.nodeId}</h3>
					<span className={`state-chip ${statusClass(guardStatus)}`}>
						{displayStatusText(guardStatus)}
					</span>
				</div>
			</div>
			<div className="graph-inspector-body" data-inspector-scroll="true">
				<section className="inspector-outcome" aria-label="Guard result">
					{!latestGuard ? <p>No guard check has run for this selection.</p> : null}
					{latestGuard?.outcome === "failed" ? <p className="muted">Failure reason is not provided by this check summary.</p> : null}
					{latestGuard?.node_run_id ? <p className="muted">Attempt {props.flowRun?.nodes.find(item => item.node_run_id === latestGuard.node_run_id)?.attempt ?? "unavailable"}</p> : null}
				</section>
				{guardConfig?.code_preview ? (
					<section className="graph-inspector-code" aria-label="Guard rule">
						<h4 className="graph-inspector-section-title">
							Guard rule{guardConfig.code_truncated ? " · Preview" : ""}
						</h4>
						<SourceCodeViewer
							code={guardConfig.code_preview}
							language="typescript"
							formatKind={
								guardConfig.checker_kinds.length === 1 &&
								guardConfig.checker_kinds[0] === "typescript_guard"
									? "typescript-body"
									: "off"
							}
							defaultView="formatted"
							sourceTruncated={guardConfig.code_truncated}
						/>
						{guardConfig.code_truncated ? (
							<p className="muted">Preview truncated.</p>
						) : null}
					</section>
				) : null}
				<dl className="graph-inspector-table">
					<InspectorRow
						label="Protects"
						value={displayGuardProtects(selection, props.nodes, props.edges)}
						multiline
					/>
					<InspectorRow
						label="Configured"
						value={guardConfig?.checker_kinds.map((kind) => displayStatusText(kind)).join(", ")}
						multiline
					/>
					<InspectorRow
						label="Repair limit"
						value={
							guardConfig?.max_repair_attempts === undefined
								? undefined
								: String(guardConfig.max_repair_attempts)
						}
					/>
					<InspectorRow label={props.selectedNodeRunId ? "Checks · attempt" : "Checks · run"} value={String(guardChecks.length)} />
					<InspectorRow
						label="Result payload"
						value={displayGuardResult(latestGuard)}
					/>
				</dl>
			</div>
		</aside>
	);
}

function VariableInspector(props: BranchProps & { variable: GraphVariableVisualDTO }) {
	const { closeButton } = props;
	const variable = props.variable;
	return (
		<aside className="graph-inspector">
			<div className="graph-inspector-fixed">
				<div className="graph-inspector-topbar">
					<div className="eyebrow">Inspector</div>
					{closeButton}
				</div>
				<div className="graph-inspector-heading">
					<h3>{variable.name}</h3>
					<span className="state-chip">{variable.type}</span>
				</div>
			</div>
			<div className="graph-inspector-body" data-inspector-scroll="true">
				{variable.description ? <p>{variable.description}</p> : null}
				{props.definitionCoordinate && !props.definitionCoordinate.graphPreviewId ? (
					<InspectorVariableValue
						coordinate={props.definitionCoordinate}
						variableName={variable.name}
						flowRunId={props.flowRun?.flow_run_id}
					/>
				) : null}
				<dl className="graph-inspector-table">
					<InspectorRow
						label="Initial"
						value={
							variable.has_initial
								? variable.initial === undefined
									? "unset"
									: readableToolValue(variable.initial)
								: "unset"
						}
						multiline
					/>
					<InspectorRow
						label="Readers"
						value={variableNodeLabels(props.nodes, variable.reader_graph_node_ids)}
						multiline
					/>
					<InspectorRow
						label="Writers"
						value={variableNodeLabels(props.nodes, variable.writer_graph_node_ids)}
						multiline
					/>
				</dl>
			</div>
		</aside>
	);
}

function EdgeInspector(props: BranchProps & { edge: GraphVisualEdgeDTO }) {
	const { closeButton } = props;
	return (
		<aside className="graph-inspector">
			<div className="graph-inspector-fixed">
				<div className="graph-inspector-topbar">
					<div className="eyebrow">Inspector</div>
					{closeButton}
				</div>
				<div className="graph-inspector-heading">
					<h3>Execution handoff</h3>
					<span className={`state-chip ${props.edge.style_role}`}>
						{displayEdgeKind(props.edge.kind, props.edge.style_role)}
					</span>
				</div>
				{props.onSelectNode ? (
					<div className="graph-inspector-actions">
						<button type="button" className="text-button graph-inspector-action" onClick={() => props.onSelectNode?.(props.edge.from_node_id)}>Select source</button>
						<button type="button" className="text-button graph-inspector-action" onClick={() => props.onSelectNode?.(props.edge.to_node_id)}>Select target</button>
					</div>
				) : null}
			</div>
			<div className="graph-inspector-body" data-inspector-scroll="true">
				<dl className="graph-inspector-table">
					<InspectorRow
						label="From"
						multiline
						value={graphNodeLabel(props.nodes, props.edge.from_node_id)}
					/>
					<InspectorRow
						label="To"
						multiline
						value={graphNodeLabel(props.nodes, props.edge.to_node_id)}
					/>
					<InspectorRow label="Label" value={props.edge.label} />
					<InspectorRow
						label="Condition"
						multiline
						value={displayEdgeCondition(props.edge)}
					/>
					<InspectorRow
						label="Input name"
						value={props.edge.input_name}
					/>
				</dl>
			</div>
		</aside>
	);
}

function NodeInspector(props: BranchProps & { node: GraphVisualNodeDTO; tabIdBase: string }) {
	const { closeButton, tabIdBase } = props;
	const node = props.node;
	const isAINode = node.node_kind === "AINode";
	const summary = props.playback ? undefined : graphNodeStatusSummary(node, props.flowRun?.flow_status);
	const playbackMoment = props.playback;
	const displayedStatus = playbackMoment === "pending"
		? "not_run"
		: playbackMoment
			? playbackMoment.status
			: summary?.status ??
				(isTerminalFlowRunStatus(props.flowRun?.flow_status ?? "")
					? "not_run"
					: "ready");
	// At a current playback step a node still running (or not reached) has no result yet.
	const playbackWithoutResult = playbackMoment === "pending" || playbackMoment?.state === "running";
	const runtime = nodeRunDetails(props.flowRun, node, props.selectedNodeRunId);
	const operationId = nodeDetailOperationId(node, runtime);
	const actionLabel = props.playback === "pending"
		? undefined
		: isAINode && node.runtime?.node_run_id
			? "Open conversation"
			: operationId
				? "Open operation"
				: undefined;
	const openNodeRun = props.onOpenNodeRun;
	const canOpenSource = node.node_kind === "TypeScriptNode";
	const attemptFacts = new Map(
		props.flowRun?.presentation?.visits
			.filter((visit) => visit.graph_node_id === node.graph_node_id)
			.flatMap((visit) => visit.attempts)
			.map((attempt) => [attempt.node_run_id, attempt]),
	);
	const latestAttempt = runtime.latestNodeRun && attemptFacts.get(runtime.latestNodeRun.node_run_id);
	const failureReason = !playbackWithoutResult
		? (latestAttempt?.status === "failed" ? latestAttempt.error?.message : undefined)
			?? (props.flowRun?.recovery?.target?.producer_node_run_id === runtime.latestNodeRun?.node_run_id &&
				runtime.latestNodeRun?.has_error
					? props.flowRun?.latest_error?.message
					: undefined)
		: undefined;
	const result = failureReason ?? displayNodeResult(runtime.latestNodeResult);
	const latestOutput = latestByCreatedAt(runtime.outputs);
	const recoveryAlreadyShown = Boolean(failureReason && props.recoveryNoticeVisible);
	const statusSummary = summary?.label !== displayStatusText(displayedStatus) ? summary?.label : undefined;
	const decision = displayNodeDecision(runtime.latestNodeRun);
	const route = props.edges.find((edge) => edge.edge_id === runtime.latestNodeRun?.selected_edge_id);
	const input = props.flowRun?.presentation?.input_requests.find(
		(item) => item.node_run_id === runtime.latestNodeRun?.node_run_id,
	);

	const attemptNo = playbackMoment !== "pending" && runtime.latestNodeRun ? runtime.latestNodeRun.attempt : undefined;
	// Meaningful results default to Result; nodes without a result yet default to their Definition/Task tab.
	const hasMeaningfulResult = Boolean(
		!playbackWithoutResult &&
			(runtime.latestNodeResult ||
				runtime.outputs.length ||
				failureReason ||
				input ||
				decision !== undefined),
	);
	const hasState = Boolean(
		props.playback ||
			node.runtime?.status ||
			node.runtime?.execution_state ||
			runtime.latestNodeRun ||
			node.badges?.some((badge) => badge.kind === "output" || badge.status),
	);
	const showResult = hasMeaningfulResult || Boolean(props.playback) || (node.node_kind !== "StartNode" && hasState);
	const hasDefinitionTab = isAINode || Boolean(node.config_preview);
	const tabs: { id: InspectorTab; label: string }[] = [
		...(showResult ? [{ id: "result" as const, label: "Result" }] : []),
		...(hasDefinitionTab
			? [
					{
						id: "task" as const,
						label: isAINode
							? "Task"
							: node.node_kind === "DecisionNode"
								? "Rule"
								: node.config_preview?.label ?? "Definition",
					},
				]
			: []),
		{ id: "attempts", label: attemptNo ? `Attempts ${attemptNo}` : "Attempts" },
	];

	const definition = useAINodeDefinition(node, props.definitionCoordinate);
	const aiEdit = useAINodeEditController({
		enabled: isAINode && Boolean(props.definitionCoordinate),
		sessionId: props.definitionCoordinate?.sessionId ?? "",
		graphId: props.definitionCoordinate?.graphId ?? "",
		baseSnapshotId: props.editableBaseSnapshotId,
		graphNodeId: node.graph_node_id,
		prompt: definition.fullPrompt,
		teammateId: definition.teammateId,
		visitScope: definition.visitScope,
		saveBlockedReason: props.saveBlockedReason,
		onSaved: props.onSavedRevision,
	});

	const nodeTabKey = props.definitionCoordinate
		? `${props.definitionCoordinate.sessionId}:${props.definitionCoordinate.graphId}:${node.graph_node_id}`
		: node.graph_node_id;
	const [, setTabVersion] = useState(0);
	const manualTab = inspectorNodeTabMemory.get(nodeTabKey);
	const setTab = (next: InspectorTab) => {
		inspectorNodeTabMemory.set(nodeTabKey, next);
		setTabVersion((v) => v + 1);
	};
	const defaultTab: InspectorTab = aiEdit.showingEditor
		? "task"
		: hasMeaningfulResult
			? "result"
			: hasDefinitionTab
				? "task"
				: tabs[0]!.id;
	const wanted = manualTab ?? defaultTab;
	const shownTab: InspectorTab = tabs.some((item) => item.id === wanted) ? wanted : tabs[0]!.id;

	const locateFromError = props.onLocateNode
		? (nodeId: string) => {
				if (props.inspectorExpanded) props.onRestoreSplit?.();
				props.onLocateNode?.(nodeId);
			}
		: undefined;

	return (
		<aside className="graph-inspector graph-node-inspector">
			<div className="graph-inspector-fixed">
				<header className="graph-inspector-head">
					<div className="graph-inspector-topbar">
						<div className="inspector-kind">
							<NodeKindIcon kind={node.node_kind} className="inspector-kind-icon" />
							{displayNodeKind(node.node_kind)}
						</div>
						{closeButton}
					</div>
					<div className="graph-inspector-heading">
						<h3>{node.label}</h3>
						<span className={`state-chip ${statusClass(displayedStatus)}`}>
							{displayStatusText(displayedStatus)}
						</span>
					</div>
					{isAINode && props.definitionCoordinate ? (
						<AINodeTeammate sessionId={props.definitionCoordinate.sessionId} node={node} compact />
					) : null}
					<div className="graph-inspector-actions">
						{aiEdit.showingEditor ? (
							<>
								{aiEdit.confirmingCancel ? (
									<div className="graph-inspector-discard-confirm" role="group" aria-label="Confirm discard draft">
										<span className="graph-prompt-status">Discard unsaved changes?</span>
										<div className="graph-inspector-action-row">
											<button type="button" className="graph-inspector-action danger" onClick={aiEdit.confirmDiscard}>Discard</button>
											<button type="button" className="graph-inspector-action" onClick={aiEdit.keepEditing}>Keep editing</button>
										</div>
									</div>
								) : (
									<div className="graph-inspector-edit-controls">
										<div className="graph-inspector-action-row">
											<button
												type="button"
												className="graph-inspector-action primary graph-inspector-save-button"
												disabled={!aiEdit.canSave}
												onClick={() => void aiEdit.save()}
											>
												{aiEdit.isPending ? "Saving…" : "Save new revision"}
											</button>
											<button
												type="button"
												className="graph-inspector-action"
												disabled={aiEdit.isPending}
												onClick={aiEdit.requestCancel}
											>
												Cancel
											</button>
											{shownTab !== "task" ? (
												<button
													type="button"
													className="graph-inspector-action"
													onClick={() => setTab("task")}
												>
													Back to task edit
												</button>
											) : null}
										</div>
										<div
											className={`graph-inspector-edit-meta${aiEdit.error || aiEdit.merged.hasConflicts ? " is-error" : aiEdit.merged.hasDirty ? " is-dirty" : ""}`}
										>
											{shownTab === "task" ? (
												<span className="graph-inspector-editing-state">Editing task</span>
											) : null}
											{shownTab === "task" && aiEdit.statusText ? (
												<span className="graph-inspector-meta-sep" aria-hidden="true">·</span>
											) : null}
											<span
												className={`graph-prompt-status${aiEdit.error || aiEdit.merged.hasConflicts ? " is-error" : ""}`}
												aria-live="polite"
											>
												{aiEdit.statusText}
											</span>
										</div>
									</div>
								)}
							</>
						) : (
							<>
								{actionLabel && openNodeRun ? (
									<button
										type="button"
										className="text-button graph-inspector-action primary"
										onClick={() => openNodeRun(node)}
									>
										<ExternalLink size={14} /> {actionLabel}
									</button>
								) : null}
								{canOpenSource && props.onOpenSource ? (
									<button
										type="button"
										className="text-button graph-inspector-action"
										onClick={() => props.onOpenSource?.(node)}
									>
										<ExternalLink size={14} /> Open source
									</button>
								) : null}
								{aiEdit.canEdit ? (
									<button
										type="button"
										className="text-button graph-inspector-action"
										disabled={!aiEdit.readyToEdit}
										onClick={() => {
											setTab("task");
											aiEdit.openEditor();
										}}
									>
										Edit task
									</button>
								) : null}
								{props.onLocateNode && !props.inspectorExpanded ? (
									<button
										type="button"
										className="icon-button inspector-locate"
										aria-label="Locate node"
										title="Locate node"
										onClick={() => props.onLocateNode?.(node.graph_node_id)}
									>
										<LocateFixed size={14} />
									</button>
								) : null}
							</>
						)}
					</div>
				</header>
				<div
					className="graph-inspector-tabs"
					role="tablist"
					aria-label="Node details"
					onKeyDown={(event) => {
						// Left/Right move between tabs, Home/End jump to the ends (WAI-ARIA tabs).
						const at = tabs.findIndex((item) => item.id === shownTab);
						const next = event.key === "ArrowRight"
							? (at + 1) % tabs.length
							: event.key === "ArrowLeft"
								? (at - 1 + tabs.length) % tabs.length
								: event.key === "Home"
									? 0
									: event.key === "End"
										? tabs.length - 1
										: -1;
						if (next < 0) return;
						event.preventDefault();
						setTab(tabs[next]!.id);
						event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
					}}
				>
					{tabs.map((item) => (
						<button
							key={item.id}
							type="button"
							role="tab"
							id={`${tabIdBase}-${item.id}`}
							aria-controls={`${tabIdBase}-${item.id}-panel`}
							aria-selected={shownTab === item.id}
							tabIndex={shownTab === item.id ? 0 : -1}
							className={shownTab === item.id ? "active" : ""}
							onClick={() => setTab(item.id)}
						>
							{item.label}
						</button>
					))}
				</div>
			</div>
			<div className="graph-inspector-body" data-inspector-scroll="true">
				{playbackMoment ? (
					<p className="graphPlaybackInspector muted">
						{playbackMoment === "pending"
							? "Playback: not reached yet at this step."
							: `Playback: visit ${playbackMoment.visit_no} at this step${playbackMoment.state === "running" ? "; its result comes later" : ""}.`}
					</p>
				) : null}
				{node.subgraph_call_summary ? (
					<div className="graph-subgraph-summary-box">
						<p className="muted">
							Subgraph <strong>{node.subgraph_call_summary.target_graph_name}</strong> ({node.subgraph_call_summary.target_preview_id}) · {node.subgraph_call_summary.inner_node_count} nodes
						</p>
						{!playbackMoment && node.subgraph_call_summary.blocked_reason ? (
							<p className="graph-subgraph-blocked">{node.subgraph_call_summary.blocked_reason}</p>
						) : null}
						<div className="graph-inspector-actions">
							{props.onDrillSubgraph ? (
								<button type="button" className="text-button" onClick={() => props.onDrillSubgraph?.(node.subgraph_call_summary!.call_path)}>
									Drill into subgraph
								</button>
							) : null}
							{props.onToggleExpandSubgraph ? (
								<button type="button" className="text-button" onClick={() => props.onToggleExpandSubgraph?.(node.subgraph_call_summary!.call_path.join("/"))}>
									Expand inline
								</button>
							) : null}
						</div>
					</div>
				) : null}
				{node.subgraph_origin ? (
					<div className="graph-subgraph-readonly-notice" role="note">
						<strong>From subgraph {node.subgraph_origin.source_graph_name}</strong> ({node.subgraph_origin.source_preview_id}) · source node <code>{node.subgraph_origin.source_node_id}</code> via <code>{node.subgraph_origin.call_path.join(" > ")}</code>. Read-only inside parent Graph — edit the source Graph and update parent via <code>graph.update</code>.
					</div>
				) : null}
				{showResult ? (
					<div
						className="graph-inspector-tab"
						role="tabpanel"
						id={`${tabIdBase}-result-panel`}
						aria-labelledby={`${tabIdBase}-result`}
						hidden={shownTab !== "result"}
					>
						{!recoveryAlreadyShown && !playbackWithoutResult ? (
							<section className="inspector-outcome" aria-label="Node result">
								{failureReason ? (
									<p>{failureReason}</p>
								) : node.node_kind === "DecisionNode" ? (
									<>
										<h4>{decision !== undefined ? `Decision: ${decision}` : runtime.latestNodeRun ? "Decision value unavailable" : "Not evaluated"}</h4>
										<p>{route ? `Next: ${graphNodeLabel(props.nodes, route.to_node_id)}` : runtime.latestNodeRun?.selected_edge_id ? "Selected target unavailable" : "No route selected"}</p>
									</>
								) : input ? (
									<>
										<h4>{displayStatusText(input.status)}</h4>
										<p>{input.question}</p>
										{input.answer_preview ? <p>{input.answer_preview.text}</p> : null}
									</>
								) : result || runtime.outputs.length ? (
									<>
										{runtime.outputs.length ? <h4>Published output</h4> : null}
										{!failureReason && latestOutput ? (
											<InspectorResultContent key={latestOutput.output_emission_id} preview={latestOutput.output_preview} contentUrl={latestOutput.content_url} label="Published output JSON" />
										) : !failureReason && runtime.latestNodeResult ? (
											<InspectorResultContent key={runtime.latestNodeResult.node_result_id} preview={runtime.latestNodeResult.result_preview} contentUrl={runtime.latestNodeResult.content_url} label="Node result JSON" />
										) : (
											<p>{displayOutput(runtime.outputs) ?? result}</p>
										)}
									</>
								) : statusSummary ? (
									<p>{statusSummary}</p>
								) : (
									<p className="muted">No result yet.</p>
								)}
							</section>
						) : (
							<p className="muted">{playbackWithoutResult ? "No result at this step." : "The result is in the notice above."}</p>
						)}
					</div>
				) : null}
				<div
					className="graph-inspector-tab"
					role="tabpanel"
					id={`${tabIdBase}-attempts-panel`}
					aria-labelledby={`${tabIdBase}-attempts`}
					hidden={shownTab !== "attempts"}
				>
					<dl className="graph-inspector-table">
						{/* During playback, these rows describe the selected attempt at that step. */}
						<InspectorRow
							label="Current"
							value={(playbackMoment ? playbackMoment !== "pending" && playbackMoment.state === "running" : node.runtime?.current) ? "true" : undefined}
						/>
						<InspectorRow
							label="Attempt"
							value={attemptNo !== undefined ? String(attemptNo) : undefined}
						/>
						<InspectorRow label="Waiting" value={playbackMoment ? undefined : node.runtime?.waiting_kind} />
						<InspectorRow
							label="Guards"
							value={
								playbackMoment !== "pending" && runtime.guardChecks.length
									? displayGuardCounts(runtime.guardChecks)
									: undefined
							}
						/>
						<InspectorRow
							label="Outputs"
							value={
								!playbackWithoutResult && runtime.outputs.length
									? String(runtime.outputs.length)
									: undefined
							}
						/>
					</dl>
					{playbackMoment !== "pending" && runtime.nodeRuns.length ? (
						<ol className="inspector-attempt-list" aria-label="Node attempts">
							{runtime.nodeRuns
								.filter((run) => !playbackMoment || run.node_run_id === runtime.latestNodeRun?.node_run_id)
								.map((run) => {
									const status = playbackMoment ? playbackMoment.status : run.status;
									const error = !playbackWithoutResult && status === "failed" ? attemptFacts.get(run.node_run_id)?.error : undefined;
									return (
										<li key={run.node_run_id}>
											<div className="inspector-attempt-heading">
												<span>Attempt {run.attempt}</span>
												<span className={`state-chip ${statusClass(status)}`}>{displayStatusText(status)}</span>
											</div>
											{error ? <p className="inspector-attempt-error" title={error.message}>{error.message}</p> : null}
										</li>
									);
								})}
						</ol>
					) : null}
					{attemptNo === undefined ? <p className="muted">Not run yet.</p> : null}
				</div>
				<div
					className="graph-inspector-tab"
					role="tabpanel"
					id={`${tabIdBase}-task-panel`}
					aria-labelledby={`${tabIdBase}-task`}
					hidden={shownTab !== "task"}
				>
					{isAINode ? (
						<AINodeTaskDetail
							key={`${props.definitionCoordinate?.graphVersionId ?? props.definitionCoordinate?.graphPreviewId}:${node.graph_node_id}`}
							node={node}
							coordinate={props.definitionCoordinate}
							definition={definition}
							editController={aiEdit}
							nodeLabel={(nodeId) => graphNodeLabel(props.nodes, nodeId)}
							onLocateNode={locateFromError}
						/>
					) : node.config_preview ? (
						<section
							className="graph-inspector-code"
							aria-label={node.node_kind === "DecisionNode" ? "Decision rule" : node.config_preview.label}
						>
							<h4 className="graph-inspector-section-title">
								{node.node_kind === "DecisionNode" ? "Decision rule" : node.config_preview.label}
							</h4>
							{graphNodeSubtitle(node) ? <p>{graphNodeSubtitle(node)}</p> : null}
							<SourceCodeViewer
								code={node.config_preview.text}
								language={node.config_preview.language ?? "text"}
								jsonIncomplete={node.config_preview.truncated}
								sourceTruncated={node.config_preview.truncated}
								formatKind={
									node.node_kind === "TypeScriptNode" || node.node_kind === "DecisionNode"
										? "typescript-body"
										: "off"
								}
								defaultView="formatted"
							/>
							{node.config_preview.truncated ? (
								<p className="muted">Preview truncated.</p>
							) : null}
						</section>
					) : null}
				</div>
			</div>
		</aside>
	);
}

function InspectorVariableValue(props: {
	coordinate: NodeDefinitionCoordinate;
	variableName: string;
	flowRunId?: string;
}) {
	const { sessionId, graphId, graphVersionId } = props.coordinate;
	const detail = useReadQuery(
		qk.graphVariable(sessionId, graphId, props.variableName, props.flowRunId),
		({ readClient }) => readClient.graphVariable(sessionId, graphId, props.variableName, props.flowRunId),
	);
	const data = detail.displayData;
	const exact = data?.status === "ok" && data.session_id === sessionId &&
		data.graph_id === graphId && data.variable_name === props.variableName &&
		(!graphVersionId || data.declaration.graph_version_id === graphVersionId) &&
		(!graphVersionId || !data.current_value || data.current_value.graph_version_id === graphVersionId) &&
		(!props.flowRunId || data.current_value?.flow_run_id === props.flowRunId);
	return (
		<section className="inspector-variable-value" aria-label="Current variable value">
			<h4>Current value</h4>
			{exact && data.current_value ? (
				<>
					<p className="muted">{props.flowRunId ? "This run" : "Latest recorded run"} · {data.current_value.flow_status}</p>
					<VariableValueView sessionId={sessionId} graphId={graphId} variableName={props.variableName} value={data.current_value} />
				</>
			) : exact ? (
				<p className="muted">No recorded value for this variable.</p>
			) : data?.status === "ok" ? (
				<p className="muted">No value belongs to this Graph revision or FlowRun.</p>
			) : (
				<ReadState query={detail} label="variable value" />
			)}
		</section>
	);
}

type InspectorTab = "result" | "task" | "attempts";

/** Per-node manual Inspector tab choice for this page session. */
const inspectorNodeTabMemory = new Map<string, InspectorTab>();

function variableNodeLabels(
	nodes: readonly GraphVisualNodeDTO[],
	graphNodeIds: readonly string[],
): string {
	if (graphNodeIds.length === 0) return "none";
	return graphNodeIds
		.map((graphNodeId) => graphNodeLabel(nodes, graphNodeId))
		.join(", ");
}

function displayGuardProtects(
	selection: GraphGuardSelection,
	nodes: readonly GraphVisualNodeDTO[],
	edges: readonly GraphVisualEdgeDTO[],
): string {
	const owner = graphNodeLabel(nodes, selection.nodeId);
	if (selection.port === "in") {
		const sources = edges
			.filter((edge) => edge.to_node_id === selection.nodeId)
			.map((edge) => graphNodeLabel(nodes, edge.from_node_id));
		return sources.length
			? `Inputs arriving at ${owner} from ${sources.join(", ")}.`
			: `Inputs arriving at ${owner} before it runs.`;
	}
	if (selection.port === "out") {
		const targets = edges
			.filter((edge) => edge.from_node_id === selection.nodeId)
			.map((edge) => graphNodeLabel(nodes, edge.to_node_id));
		return targets.length
			? `Output produced by ${owner} before handoff to ${targets.join(", ")}.`
			: `Output produced by ${owner} before it leaves the node.`;
	}
	return `Guard checks attached to ${owner}.`;
}

/** The status chip owns the outcome; only distinct payload facts need a row. */
function displayGuardResult(
	check: FlowRunPageDTO["guard_checks"][number] | undefined,
): string | undefined {
	if (!check?.has_result) return check ? "No result payload" : undefined;
	if (check.result_ok === true) return check.outcome === "passed" ? undefined : "Reports success";
	if (check.result_ok === false) return check.outcome === "failed" ? undefined : "Reports failure";
	return "Recorded without a pass/fail value";
}

function displayNodeResult(
	result: FlowRunPageDTO["node_results"][number] | undefined,
): string | undefined {
	if (!result) return undefined;
	const text = displayTextPreview(result.result_preview)?.trim();
	return text
		? ["object", "array", "json"].includes(result.value_kind)
			? readableInternalJsonText(text)
			: text
		: displayStatusText(result.value_kind);
}

function InspectorResultContent(props: {
	preview: FlowRunPageDTO["node_results"][number]["result_preview"];
	contentUrl?: string;
	label: string;
}) {
	const [requested, setRequested] = useState(false);
	const url = props.contentUrl;
	const content = useQuery({
		queryKey: ["read", "graph-inspector-result-content", url],
		queryFn: readQueryFn(({ signal, timeoutMs }) => readContentText(url ?? "", signal, timeoutMs)),
		enabled: requested && Boolean(url),
		retry: false,
	});
	const fullText = content.data;
	const text = fullText ?? props.preview.text;
	const complete = fullText !== undefined || !props.preview.truncated;
	const parsed = complete ? parseJsonTreeText(text) : undefined;
	return (
		<div className="inspector-node-result-content">
			{parsed ? <JsonTreeView value={parsed.value} label={props.label} /> : <div className="result-excerpt result-markdown"><MessageContent text={text} /></div>}
			{!complete ? <p className="muted" role="note">Preview · {props.preview.omitted_chars} characters omitted. {url && !requested ? <button type="button" className="text-button" onClick={() => setRequested(true)}>Read full result</button> : null}</p> : null}
			{requested && content.isPending ? <p className="muted" role="status">Loading complete result…</p> : null}
			{content.isError ? <p className="muted" role="alert">Could not load the complete result. <button type="button" className="text-button" onClick={() => void content.refetch()}>Retry</button></p> : null}
		</div>
	);
}

function displayOutput(
	outputs: FlowRunPageDTO["output_node_emissions"],
): string | undefined {
	const latest = latestByCreatedAt(outputs);
	return displayTextPreview(latest?.output_preview);
}

function displayNodeDecision(
	nodeRun: NodeRunSummaryDTO | undefined,
): string | undefined {
	const decision = nodeRun?.decision_value;
	if (!decision) return undefined;
	if (decision.value_kind === "string") return decision.value;
	if (decision.value_kind === "number") return String(decision.value);
	if (decision.value_kind === "boolean") return String(decision.value);
	if (decision.value_kind === "null") return "null";
	if (decision.value_kind === "array")
		return `array with ${decision.item_count} items`;
	return `object keys: ${decision.keys.join(", ")}${decision.truncated_keys ? ", ..." : ""}`;
}

function displayGuardCounts(checks: FlowRunPageDTO["guard_checks"]): string {
	const failed = checks.filter(
		(check) => check.outcome === "failed" || check.result_ok === false,
	).length;
	const passed = checks.filter(
		(check) => check.outcome === "passed" || check.result_ok === true,
	).length;
	return `${checks.length} total, ${passed} passed, ${failed} failed`;
}

function InspectorRow(props: {
	label: string;
	value?: string;
	multiline?: boolean;
}) {
	if (!props.value) return null;
	return (
		<div className={`graph-inspector-row ${props.multiline ? "multiline" : ""}`}>
			<dt>{props.label}</dt>
			<dd>{props.value}</dd>
		</div>
	);
}

export { GraphInspector };
