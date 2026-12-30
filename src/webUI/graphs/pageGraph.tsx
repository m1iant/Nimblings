import { ChevronDown, Play } from "lucide-react";
import {
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { type SessionPageDTO } from "../../server";
import { type GraphExecutionProfile } from "../../graph";
import { type GraphVisualNodeDTO } from "../../graphCanvas";
import { commandRefusal, type RunRefusal } from "../data/commandErrors";
import { FlowRunBlockers } from "../flowRuns/flowRunBlockers";
import { useConfirmGraphPreviewCommand, useRunGraphVersionCommand } from "../data/commandHooks";
import { type GraphTabMode, type WebTab } from "../navigation/tab";
import { openOperationTab, openTypeScriptSourceTab } from "../navigation/openTab";
import { flowRunTabFromResult } from "../data/commandResultTarget";
import { statusClass } from "../components/statusClass";
import { type GraphSelection } from "./graphFocus";
import { displayStatusText } from "../components/statusText";
import { flowRunFirstReadQueryState, flowRunReadPollInterval, FlowRunRestartButton } from "../flowRuns/pageFlowRun";
import { FlowRunControls } from "../flowRuns/flowRunControls";
import { flowRunHasAction } from "../sessions/sessionCurrentWorkControls";
import { isFlowRunFirstReadPending, observeFlowRunFirstReadResult, subscribeFlowRunFirstReadPending } from "../flowRuns/flowRunFirstRead";
import { nodeDetailOperationId, nodeRunDetails } from "./graphInspectorNodeRun";
import { ReadOnlyFallback } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { GraphCanvas } from "./graphCanvasView";
import type { ActiveSubgraphContext } from "./subgraphCanvasProjection";
import {
	confirmPreviewAndRun,
	graphPreviewPrimaryAction,
	GraphRevisionCard,
	flowRunRequestedBy,
} from "./graphRevisionCard";


export function flowRunFailureDismissalKey(sessionId: string, graphId: string): string {
	return `nimblings:graphRunFailure:${encodeURIComponent(sessionId)}:${encodeURIComponent(graphId)}`;
}
export function readFlowRunFailureDismissal(key: string): string | null {
	try { return localStorage.getItem(key); } catch { return null; }
}
export function useFlowRunFailureDismissal(sessionId: string, graphId: string) {
	const key = flowRunFailureDismissalKey(sessionId,graphId);
	const [value,setValue] = useState(() => ({key,commandId:readFlowRunFailureDismissal(key)}));
	const commandId = value.key === key ? value.commandId : readFlowRunFailureDismissal(key);
	useEffect(() => {
		const changed = (event: StorageEvent) => { if (event.key === key || event.key === null) setValue({key,commandId:readFlowRunFailureDismissal(key)}); };
		window.addEventListener("storage",changed);
		return () => window.removeEventListener("storage",changed);
	},[key]);
	return {commandId,dismiss: (id: string) => {
		try { localStorage.setItem(key,id); } catch { /* Keep dismissal for this mounted page when browser storage is unavailable. */ }
		setValue({key,commandId:id});
	}};
}


export function GraphPanel(props: {
	sessionId: string;
	session: SessionPageDTO;
	graphId: string;
	mode?: GraphTabMode;
	graphVersionId?: string;
	graphPreviewId?: string;
	runtimeFlowRunId?: string;
	awaitingRunId?: string;
	onRunAvailable?: (graphId: string, flowRunId: string) => void;
	focusSelection?: GraphSelection | null;
	onFocusSelectionChange?: (selection: GraphSelection | null) => void;
	onVariableFocusChange?: (sourceKey: string, variableNames: readonly string[] | undefined) => void;
	onActiveSubgraphChange?: (active: ActiveSubgraphContext | null) => void;
	openTab: (tab: WebTab) => void;
	openRunTab?: (tab: WebTab) => void;
}) {
	const runGraphVersion = useRunGraphVersionCommand();
	const confirmGraphPreview = useConfirmGraphPreviewCommand();
	const [runError, setRunError] = useState<RunRefusal | null>(null);
	const [savedNotice, setSavedNotice] = useState<string | null>(null);
	const failureDismissal = useFlowRunFailureDismissal(props.sessionId,props.graphId);
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [locateRequest, setLocateRequest] = useState<{ graphId: string; nodeId: string; sequence: number }>();
	useEffect(() => {
		if (!savedNotice) return;
		const timer = setTimeout(() => setSavedNotice(null), 4000);
		return () => clearTimeout(timer);
	}, [savedNotice]);
	const graphSummary = props.session.graphs.find(
		(graph) => graph.graph_id === props.graphId,
	);
	const activeFlowRun = props.session.active_flow_runs.find(
		(flowRun) => flowRun.graph_id === props.graphId,
	);
	const overlayFlowRunId = graphOverlayFlowRunId({
		graphId: props.graphId, graphVersionId: props.graphVersionId,
		mode: props.mode,
		awaitingFlowRunId: props.awaitingRunId,
		explicitFlowRunId: props.runtimeFlowRunId, active: activeFlowRun,
		latest: graphSummary?.latest_flow_run,
	});
	const preview = useReadQuery(
		qk.graphPreview(
			props.sessionId,
			props.graphPreviewId ?? "__no_graph_preview__",
		),
		({ readClient }) => readClient.graphPreview(props.sessionId, props.graphPreviewId ?? ""),
		{ enabled: Boolean(props.graphPreviewId) },
	);
	const graph = useReadQuery(
		qk.graphVersion(
			props.sessionId,
			props.graphVersionId ?? "__no_graph_version__",
		),
		({ readClient }) => readClient.graphVersion(props.sessionId, props.graphVersionId ?? ""),
		{ enabled: Boolean(props.graphVersionId) },
	);
	const flow = useReadQuery(
		qk.flowRun(props.sessionId, overlayFlowRunId ?? "__no_flow_run__"),
		({ readClient }) => readClient.flowRun(props.sessionId, overlayFlowRunId ?? ""),
		{ enabled: Boolean(overlayFlowRunId), refetchInterval: (query) => flowRunReadPollInterval(
			query.state.data, Boolean(overlayFlowRunId && isFlowRunFirstReadPending(props.sessionId, overlayFlowRunId)), Boolean(query.state.error),
		) },
	);
	const firstReadPending = useSyncExternalStore(subscribeFlowRunFirstReadPending,
		() => Boolean(overlayFlowRunId && isFlowRunFirstReadPending(props.sessionId, overlayFlowRunId)), () => false);
	const firstReadState = flowRunFirstReadQueryState(flow, firstReadPending);
	const reconciledRun = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (overlayFlowRunId) observeFlowRunFirstReadResult(props.sessionId, overlayFlowRunId, {
			status: firstReadState.rawStatus, hasError: firstReadState.hasError,
		});
	}, [props.sessionId, overlayFlowRunId, firstReadState.rawStatus, firstReadState.hasError]);
	useEffect(() => {
		const data = flow.displayData;
		if (props.awaitingRunId && props.awaitingRunId === overlayFlowRunId &&
			reconciledRun.current !== props.awaitingRunId && data?.status === "ok" &&
			data.flow_run_id === props.awaitingRunId && data.graph_id === props.graphId && data.graph_version_id === props.graphVersionId) {
			reconciledRun.current = props.awaitingRunId;
			// Refresh after durable visibility, including runs skipped by the Session's recent window.
			props.onRunAvailable?.(props.graphId, props.awaitingRunId);
		}
	}, [props.awaitingRunId, props.graphId, props.graphVersionId, props.onRunAvailable, overlayFlowRunId, flow.displayData]);
	const previewData =
		props.graphPreviewId &&
		(preview.displayData?.status === "ok" ||
			preview.displayData?.status === "invalid") &&
		preview.displayData.graph_preview_id === props.graphPreviewId &&
		preview.displayData.graph_id === props.graphId
			? preview.displayData
			: undefined;
	const data =
		props.graphVersionId &&
		graph.displayData?.status === "ok" &&
		graph.displayData.graph_version_id === props.graphVersionId &&
		graph.displayData.graph_id === props.graphId
			? graph.displayData
			: undefined;
	if (!previewData && !data) {
		if (props.graphPreviewId) return <ReadOnlyFallback query={preview} />;
		if (props.graphVersionId) return <ReadOnlyFallback query={graph} />;
		return <div className="empty-panel">No Graph is available yet.</div>;
	}
	const flowRunPage =
		overlayFlowRunId &&
		flow.displayData?.status === "ok" &&
		flow.displayData.flow_run_id === overlayFlowRunId &&
		flow.displayData.graph_id === props.graphId &&
		(!props.graphVersionId ||
			flow.displayData.graph_version_id === props.graphVersionId)
			? flow.displayData
			: undefined;
	const visibleGraph = flowRunPage?.graph ?? data?.graph ?? previewData?.graph;
	const currentNodes =
		visibleGraph?.nodes.filter((node) => node.runtime?.current) ?? [];
	const graphStatus =
		flowRunPage?.control_state ?? flowRunPage?.flow_status ??
		(data ? "confirmed" : (previewData?.status ?? "draft"));
	const graphStatusLabel =
		!flowRunPage && !data && previewData?.status === "ok"
			? "Ready to run"
			: displayStatusText(graphStatus);
	const revisionOrdinal = data?.revision_ordinal ?? previewData?.revision_ordinal;
	const name = data?.name ?? previewData?.name ?? graphSummary?.name ?? "Graph";
	const executionProfile =
		data?.execution_profile ??
		previewData?.execution_profile ??
		graphSummary?.execution_profile;
	if (!executionProfile) {
		return <div className="empty-panel">No Graph profile is available.</div>;
	}
	const activeSessionFlowRun = props.session.active_flow_runs[0];
	const previewPrimaryAction = previewData
		? graphPreviewPrimaryAction(previewData)
		: undefined;
	const showsRun = Boolean(data || previewPrimaryAction === "run_latest");
	const runDisabled =
		Boolean(activeSessionFlowRun) ||
		runGraphVersion.isPending ||
		confirmGraphPreview.isPending;
	const runUnavailableReason = activeSessionFlowRun
		? activeSessionFlowRun.graph_id === props.graphId
			? "Finish or stop the current run before starting another."
			: `${props.session.graphs.find(graph => graph.graph_id === activeSessionFlowRun.graph_id)?.name ?? "Another Graph"} has an active run.`
		: undefined;
	const runConfirmedGraph = async () => {
		if (!data || runDisabled) return;
		setRunError(null);
		try {
			const result = await runGraphVersion.mutateAsync({
				sessionId: props.sessionId,
				graphId: data.graph_id,
				graphVersionId: data.graph_version_id,
				requestedBy: flowRunRequestedBy(data),
			});
			const tab = flowRunTabFromResult(result, { graphId: props.graphId, graphVersionId: data.graph_version_id,
				title: name, mode: props.mode ?? "version", focus: props.focusSelection });
			if (tab) (props.openRunTab ?? props.openTab)(tab);
			else setRunError({message:"The FlowRun did not return its execution target."});
		} catch (caught) {
			setRunError(commandRefusal(caught));
		}
	};
	const runPreviewGraph = async () => {
		if (!previewData || previewPrimaryAction !== "run_latest" || runDisabled)
			return;
		setRunError(null);
		try {
			const outcome = await confirmPreviewAndRun(
				{ confirm: confirmGraphPreview, run: runGraphVersion },
				props.sessionId,
				previewData,
				flowRunRequestedBy(previewData),
				{ graphId: props.graphId, title: name, mode: props.mode ?? "latest", focus: props.focusSelection },
			);
			if ("tab" in outcome) (props.openRunTab ?? props.openTab)(outcome.tab);
			else setRunError({message:outcome.error});
		} catch (caught) {
			setRunError(commandRefusal(caught));
		}
	};
	const openNodeRun = (node: GraphVisualNodeDTO) => {
		const nodeRunId = node.runtime?.node_run_id;
		const flowRunId = flowRunPage?.flow_run_id ?? overlayFlowRunId;
		if (node.node_kind === "AINode" && nodeRunId && flowRunId) {
			props.openTab({
				id: `ai-node:${props.graphId}:${node.graph_node_id}`,
				kind: "ai-node",
				title: node.label,
				graphId: props.graphId,
				graphNodeId: node.graph_node_id,
				graphVersionId: flowRunPage?.graph_version_id ?? props.graphVersionId,
				flowRunId: flowRunId,
				nodeRunId,
			});
			return;
		}
		const operationId = nodeDetailOperationId(
			node,
			nodeRunDetails(flowRunPage, node),
		);
		if (operationId) {
			props.openTab(openOperationTab(operationId, `${node.label} operation`));
		}
	};
	const openNodeSource = (node: GraphVisualNodeDTO) => {
		props.openTab(
			openTypeScriptSourceTab({
				graphNodeId: node.graph_node_id,
				graphPreviewId: props.graphPreviewId,
				graphVersionId: props.graphVersionId,
				title: `${node.label} source`,
			}),
		);
	};
	// An AINode can be edited only here, on the Latest tab. After a save nothing opens a tab: the save refreshed
	// the Session read before resolving, and a Latest tab follows it to the new revision (syncLatestGraphTab).
	// Opening the tab here would sync it against this render's older Session read instead.
	const editableBaseSnapshotId = props.mode === "latest" &&
		(!flowRunPage || flowRunPage.graph_version_id === data?.graph_version_id)
		? data?.graph_version_id ?? (previewData ? `snapshot_${previewData.graph_preview_id}` : undefined)
		: undefined;

	return (
		<div
			className="graph-page graph-runtime-page"
			data-graph-id={props.graphId}
			data-graph-preview-id={previewData?.graph_preview_id}
			data-graph-version-id={data?.graph_version_id}
			data-run-command-pending={runGraphVersion.isPending || confirmGraphPreview.isPending}
		>
			<header className="graph-runtime-strip">
				{showsRun ? <button type="button" className="primary-button" disabled={runDisabled}
					title={runUnavailableReason} aria-describedby={runUnavailableReason ? `graph-run-unavailable-${props.graphId}` : undefined}
					onClick={() => void (data ? runConfirmedGraph() : runPreviewGraph())}><Play size={15} /> Run</button> : null}
				<span className="graph-runtime-identity" title={revisionOrdinal !== undefined ? `${name} · V${revisionOrdinal}` : name}>
					<strong className="graph-runtime-name">{name}</strong>
					{revisionOrdinal !== undefined ? <span className="graph-runtime-rev muted">V{revisionOrdinal}</span> : null}
				</span>
				{flowRunPage?.presentation ? <span className="graph-run-index">FlowRun {flowRunPage.presentation.run_index}</span> : null}
				<span className={`state-chip ${statusClass(graphStatus)}`}>{graphStatusLabel}</span>
				{savedNotice ? <span className="graph-saved-notice" role="status">{savedNotice}</span> : null}
				<div className="graph-current-nodes">
					<span className="muted">Current:</span>
					{currentNodes.length ? currentNodes.map(node => {
						const callPath = node.subgraph_origin?.call_path ?? node.subgraph_boundary?.call_path;
						const pathSuffix = callPath?.length ? ` (${callPath.join(" › ")})` : "";
						const displayLabel = `${node.label}${pathSuffix}`;
						return <button key={node.graph_node_id} type="button" className="text-button graph-current-node"
							title={displayLabel} aria-label={`Locate current node: ${displayLabel}`}
							onClick={() => setLocateRequest(previous => ({ graphId: props.graphId, nodeId: node.graph_node_id, sequence: (previous?.sequence ?? 0) + 1 }))}>{displayLabel}</button>;
					}) : <span className="muted">—</span>}
				</div>
				{flowRunPage && !flowRunPage.work_protection &&
					["flow_run.pause", "flow_run.resume"].some(action => flowRunHasAction(flowRunPage, action))
					? <FlowRunControls key={flowRunPage.flow_run_id} flow={flowRunPage} openTab={props.openTab} inline /> : null}
				<button type="button" className="icon-button graph-details-toggle" aria-label="Graph details" title="Graph details"
					aria-expanded={detailsOpen} aria-controls={`graph-details-${props.graphId}`} onClick={() => setDetailsOpen(!detailsOpen)}><ChevronDown size={16} /></button>
			</header>
			<section className="graph-runtime-details" id={`graph-details-${props.graphId}`} hidden={!detailsOpen} aria-label="Graph details">
				<h2>{name}</h2>
				<div className="graph-runtime-view">
					<span className="muted">V{data?.revision_ordinal ?? previewData?.revision_ordinal} · {props.mode === "latest" ? "Latest" : props.mode === "run" ? "Fixed run" : "Fixed revision"}</span>
					{props.mode !== "latest" ? <button type="button" className="text-button" onClick={() => props.openTab({ id: `graph:${props.graphId}`, kind: "graph", title: name, graphId: props.graphId, graphMode: "latest" })}>View latest</button> : null}
				</div>
				<GraphExecutionProfileAdvice profile={executionProfile} />
				{runUnavailableReason ? <p id={`graph-run-unavailable-${props.graphId}`} className="muted graph-run-advice">{runUnavailableReason}</p> : null}
			{flowRunPage ? <FlowRunRestartButton sessionId={props.sessionId} flow={flowRunPage} openTab={props.openTab} /> : null}
			{flowRunPage?.work_protection ? <FlowRunControls key={flowRunPage.flow_run_id} flow={flowRunPage} openTab={props.openTab} /> : null}
			{activeFlowRun && activeFlowRun.graph_version_id !== (flowRunPage?.graph_version_id ?? data?.graph_version_id ?? props.graphVersionId) ? (
				<p className="muted graph-run-advice">Another revision is running. <button type="button" className="text-button" onClick={() => props.openTab({
					id: `graph:${props.graphId}`, kind: "graph", title: name, graphId: props.graphId, graphMode: "run",
					graphVersionId: activeFlowRun.graph_version_id, graphFlowRunId: activeFlowRun.flow_run_id,
				})}>View running revision</button></p>
			) : null}
			{previewData ? (
				<GraphRevisionCard
					sessionId={props.sessionId}
					preview={previewData}
					openTab={props.openTab}
					mode={props.mode}
					hideRunAction={previewPrimaryAction === "run_latest"}
				/>
			) : null}
			</section>
			{overlayFlowRunId && firstReadState.phase === "pending" ? <p className="muted" role="status">FlowRun is starting…</p> : null}
			{props.awaitingRunId && !firstReadPending ? <p className="muted graph-run-advice">Waiting for the latest Graph view. <button type="button" className="text-button" onClick={() => { if (props.awaitingRunId) props.onRunAvailable?.(props.graphId, props.awaitingRunId); }}>Refresh Graph</button></p> : null}
			{overlayFlowRunId && firstReadState.phase === "unavailable" && !flowRunPage ? <ReadOnlyFallback query={flow} /> : null}
			{runError ? (
				<FlowRunBlockers sessionId={props.sessionId} refusal={runError} openTab={props.openTab} />
			) : null}
			{!runError && !runGraphVersion.isPending && !confirmGraphPreview.isPending && graphSummary?.latest_failed_queued_run && graphSummary.latest_failed_queued_run.command_id !== failureDismissal.commandId ? (
				<div data-testid="graph-run-failure"><FlowRunBlockers sessionId={props.sessionId}
					refusal={{message:graphSummary.latest_failed_queued_run.message,details:graphSummary.latest_failed_queued_run.details}}
					title={graphSummary.latest_failed_queued_run.details?.blockers.length ? "The last FlowRun could not start. Handle these items, then Run again." : "The last FlowRun could not start."} openTab={props.openTab}
					onDismiss={() => failureDismissal.dismiss(graphSummary.latest_failed_queued_run!.command_id)} /></div>
			) : null}
			{visibleGraph ? (
				<div className="graph-canvas" data-testid="graph-canvas">
					<GraphCanvas
						key={props.graphId}
						locateRequest={locateRequest}
						graph={visibleGraph}
						sessionId={props.sessionId}
						graphId={props.graphId}
						exportName={`${name} V${data?.revision_ordinal ?? previewData?.revision_ordinal ?? ""}`}
						flowRun={flowRunPage}
						selection={props.focusSelection}
						onSelectionChange={props.onFocusSelectionChange}
						onRelatedVariablesChange={props.onVariableFocusChange}
						onActiveSubgraphChange={props.onActiveSubgraphChange}
						onOpenNodeRun={openNodeRun}
						onOpenSource={openNodeSource}
						onOpenOperation={(operationId, title) =>
							props.openTab(openOperationTab(operationId, title))
						}
						editableBaseSnapshotId={editableBaseSnapshotId}
						onSavedRevision={() => setSavedNotice("Revision saved")}
						saveBlockedReason={
							activeFlowRun
								? "A FlowRun of this Graph is still active. You can edit this draft and save after the run ends."
								: undefined
						}
					/>
				</div>
			) : (
				<div className="empty-panel">No graph visualization is available.</div>
			)}
		</div>
	);
}

function GraphExecutionProfileAdvice(props: { profile: GraphExecutionProfile }) {
	const labels = <>
		<span className={`state-chip profile ${executionProfileTone(props.profile.rerun)}`}>Rerun: {displayStatusText(props.profile.rerun)}</span>
		<span className={`state-chip profile ${executionProfileTone(props.profile.recovery)}`}>Recovery: {displayStatusText(props.profile.recovery)}</span>
	</>;
	const reason = <section className="muted graph-profile-reason" aria-label="Execution profile reason">{props.profile.reason}</section>;
	return <section className="graph-profile-advice" aria-label="Execution profile">{labels}{reason}</section>;
}

function executionProfileTone(value: string): string {
	if (value === "safe" || value === "resume") return "success";
	if (value === "conditional" || value === "restart") return "warning";
	if (value === "not_recommended" || value === "manual") return "danger";
	return "neutral";
}

/** An automatic overlay belongs only to the displayed immutable Snapshot. */
export function graphOverlayFlowRunId(input: {
	graphId: string; graphVersionId?: string; explicitFlowRunId?: string;
	awaitingFlowRunId?: string;
	mode?: GraphTabMode;
	active?: { graph_id: string; graph_version_id: string; flow_run_id: string };
	latest?: { graph_id: string; graph_version_id: string; flow_run_id: string };
}): string | undefined {
	if (!input.graphVersionId) return undefined;
	if (input.mode === "run" || (!input.mode && input.explicitFlowRunId)) return input.explicitFlowRunId;
	if (input.awaitingFlowRunId) return input.awaitingFlowRunId;
	for (const candidate of [input.active, input.latest]) {
		if (candidate?.graph_id === input.graphId && candidate.graph_version_id === input.graphVersionId) return candidate.flow_run_id;
	}
	return input.explicitFlowRunId;
}
