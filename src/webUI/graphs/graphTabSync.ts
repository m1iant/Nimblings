import type { SessionPageDTO } from "../../server";
import { graphTabMode, type WebTab } from "../navigation/tab";

/** Latest follows structure; a fixed revision follows only its matching executions. */
export function syncLatestGraphTab(tab: WebTab, session?: SessionPageDTO): WebTab {
	if (tab.kind !== "graph" || !tab.graphId || !session || graphTabMode(tab) === "run") return tab;
	const saved = session.graphs.find((graph) => graph.graph_id === tab.graphId);
	const preview = session.preview_graphs?.find((graph) => graph.graph_id === tab.graphId);
	const active = session.active_flow_runs.find((flowRun) => flowRun.graph_id === tab.graphId);
	const observedRuns = [...session.active_flow_runs, ...(session.recent_flow_runs ?? []), ...(saved?.latest_flow_run ? [saved.latest_flow_run] : [])];
	if (tab.graphAwaitingRunId &&
		!observedRuns.some((flowRun) => flowRun.graph_id === tab.graphId && flowRun.flow_run_id === tab.graphAwaitingRunId)) return tab;
	if (graphTabMode(tab) === "version") {
		const run = [active, saved?.latest_flow_run, ...(session.recent_flow_runs ?? [])].find(
			(flowRun) => flowRun && flowRun.graph_id === tab.graphId && flowRun.graph_version_id === tab.graphVersionId,
		);
		const flowRunId = run?.flow_run_id ?? tab.graphFlowRunId;
		return flowRunId === tab.graphFlowRunId && !tab.graphAwaitingRunId ? tab : {
			...tab, graphFlowRunId: flowRunId, graphAwaitingRunId: undefined,
		};
	}
	if (preview && (!saved || preview.revision_ordinal > saved.revision_ordinal)) {
		return { ...tab, graphMode: "latest", title: preview.name, graphPreviewId: preview.graph_preview_id,
			graphVersionId: undefined, graphFlowRunId: undefined, graphAwaitingRunId: undefined };
	}
	if (!saved) return tab;
	const run = [active, saved.latest_flow_run].find((flowRun) => flowRun && flowRun.graph_id === tab.graphId && flowRun.graph_version_id === saved.selected_graph_version_id);
	return { ...tab, graphMode: "latest", title: saved.name, graphPreviewId: undefined,
		graphVersionId: saved.selected_graph_version_id, graphFlowRunId: run?.flow_run_id, graphAwaitingRunId: undefined };
}

/** Called only after a successful Session read begun after the Run became readable or its lease expired. */
export function reconcileFlowRunReceipt(tab: WebTab, graphId: string, flowRunId: string, freshSession: SessionPageDTO): WebTab {
	if (tab.kind !== "graph" || tab.graphId !== graphId || graphTabMode(tab) === "run" || tab.graphAwaitingRunId !== flowRunId) return tab;
	return syncLatestGraphTab({ ...tab, graphAwaitingRunId: undefined }, freshSession);
}

/** A pending revision can have a different name from the selected Snapshot. */
export function graphTabTitle(tab: WebTab, session?: SessionPageDTO): string {
	if (tab.kind !== "graph" || !tab.graphId) return tab.title;
	if (tab.graphPreviewId) {
		return session?.preview_graphs?.find(
			(preview) => preview.graph_id === tab.graphId &&
				preview.graph_preview_id === tab.graphPreviewId,
		)?.name ?? tab.title;
	}
	return session?.graphs.find((graph) => graph.graph_id === tab.graphId)?.name ?? tab.title;
}
