import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { TabPanel } from "../../../../../webUI/navigation/tabPanel";
import type { SessionPageDTO } from "../../../../../server";
import { commandResultDTOSchema } from "../../../../../core";
import { graphTabMode, type WebTab } from "../../../../../webUI/navigation/tab";
import { aiNodeExecutionTab, tabFromRuntimeRef } from "../../../../../webUI/navigation/openTab";
import { reconcileFlowRunReceipt, syncLatestGraphTab } from "../../../../../webUI/graphs/graphTabSync";
import { flowRunTabFromResult } from "../../../../../webUI/data/commandResultTarget";
import { clearFlowRunFirstReadPending, isFlowRunFirstReadPending, observeFlowRunFirstReadResult } from "../../../../../webUI/flowRuns/flowRunFirstRead";
import { graphOverlayFlowRunId } from "../../../../../webUI/graphs/pageGraph";
import { retainedGraphNodePositions } from "../../../../../webUI/graphs/graphCanvasElements";
import { graphViewStorageKey } from "../../../../../webUI/graphs/graphViewStorage";
import { flowRunReadPollInterval } from "../../../../../webUI/flowRuns/pageFlowRun";
import { readGraphWorkspaceState, storeGraphWorkspaceState } from "../../../../../webUI/navigation/workspaceState";

const sessionId = "session_latest";
const latest: WebTab = { id: "graph:graph_one", kind: "graph", title: "Graph one", graphId: "graph_one", graphMode: "latest", graphVersionId: "snapshot_1", graphFocus: { kind: "node", id: "work" } };

afterEach(() => { clearFlowRunFirstReadPending(sessionId, "flow_2"); });

describe("Latest Graph tab synchronization", () => {
	it("keeps Run completion on its originating tab while ordinary navigation stays available", () => {
		let activeId=latest.id;
		const openTab=vi.fn();
		const props={sessionId,session:session({saved:1}),tab:latest,openTab,isTabActive:(id:string)=>activeId===id,
			onGraphFocusChange:()=>{},onVariableFocusChange:()=>{},onTabTitleChange:()=>{},onFlowRunAvailable:()=>{}};
		const panel=TabPanel(props) as ReactElement<{openRunTab?:(tab:WebTab)=>void;openTab:(tab:WebTab)=>void}>;
		const complete=panel.props.openRunTab??panel.props.openTab;
		activeId="reopen-report";complete({...latest,graphFlowRunId:"flow_2"});
		expect(openTab).not.toHaveBeenCalled();
		activeId=latest.id;complete({...latest,graphFlowRunId:"flow_2"});
		expect(openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({graphFlowRunId:"flow_2"}));
		activeId="reopen-report";panel.props.openTab({id:"captain",kind:"captain",title:"Captain"});
		expect(openTab).toHaveBeenCalledTimes(2);
	});
	it("follows newer previews and confirmed Captain runs in one tab without borrowing old runtime", () => {
		const preview = syncLatestGraphTab(latest, session({ preview: 2, run: 1 }));
		expect(preview).toMatchObject({ id: latest.id, graphMode: "latest", graphPreviewId: "preview_2", graphVersionId: undefined, graphFlowRunId: undefined, graphFocus: latest.graphFocus });
		expect(graphOverlayFlowRunId({ graphId: "graph_one", graphVersionId: preview.graphVersionId, active: run(1) })).toBeUndefined();
		const running = syncLatestGraphTab(preview, session({ saved: 2, run: 2 }));
		expect(running).toMatchObject({ id: latest.id, graphMode: "latest", graphPreviewId: undefined, graphVersionId: "snapshot_2", graphFlowRunId: "flow_2", graphFocus: latest.graphFocus });
		const nextPreview = syncLatestGraphTab(running, session({ saved: 2, preview: 3, run: 2 }));
		expect(nextPreview.graphPreviewId).toBe("preview_3");
		expect(nextPreview.graphFlowRunId).toBeUndefined();
	});

	it("ignores older preview summaries and keeps explicit revisions/runs fixed even when they once matched Latest", () => {
		expect(syncLatestGraphTab(latest, session({ saved: 3, preview: 2 })).graphVersionId).toBe("snapshot_3");
		const fixed = tabFromRuntimeRef({ kind: "graph_version", graph_id: "graph_one", graph_version_id: "snapshot_1" });
		if (!fixed) throw new Error("Missing revision tab");
		expect(graphTabMode(fixed)).toBe("version");
		expect(syncLatestGraphTab(fixed, session({ saved: 3, run: 3 }))).toBe(fixed);
		expect(graphOverlayFlowRunId({ graphId: "graph_one", graphVersionId: "snapshot_1", mode: "version", active: run(1) })).toBe("flow_1");
		expect(graphOverlayFlowRunId({ graphId: "graph_one", graphVersionId: "snapshot_1", mode: "version", active: run(2) })).toBeUndefined();
		const task = aiNodeExecutionTab({ id: "node", kind: "ai-node", title: "Original task", graphId: "graph_one", graphVersionId: "snapshot_1", graphNodeId: "work", flowRunId: "flow_1", nodeRunId: "node_old" });
		if (!task) throw new Error("Missing exact task tab");
		expect(task.kind).toBe("ai-node");
		expect(syncLatestGraphTab(task, session({ saved: 3, run: 3 }))).toBe(task);
	});

	it("keeps the actual Run receipt through a stale Session read and converges when the Session observes it", () => {
		const result = commandResultDTOSchema.parse({ status: "accepted", command_id: "run_command", command_type: "graph.run", target_ref: { kind: "flow_run", session_id: sessionId, flow_run_id: "flow_2" } });
		const target = flowRunTabFromResult(result, { graphId: "graph_one", graphVersionId: "snapshot_2", title: "Graph one", mode: "latest", focus: latest.graphFocus });
		if (!target) throw new Error("Missing Run target");
		expect(target).toMatchObject({ id: latest.id, kind: "graph", graphMode: "latest", graphVersionId: "snapshot_2", graphFlowRunId: "flow_2", graphAwaitingRunId: "flow_2", graphPreviewId: undefined });
		expect(syncLatestGraphTab(target, session({ preview: 2, run: 1 }))).toBe(target);
		expect(isFlowRunFirstReadPending(sessionId, "flow_2")).toBe(true);
		expect(flowRunReadPollInterval({ status: "not_found" }, true, false)).toBe(500);
		observeFlowRunFirstReadResult(sessionId, "flow_2", { status: "ok", hasError: false });
		const observed = syncLatestGraphTab(target, session({ saved: 2, run: 2 }));
		expect(observed.graphAwaitingRunId).toBeUndefined();
		expect(observed.graphFlowRunId).toBe("flow_2");
		expect(syncLatestGraphTab(observed, session({ saved: 2, preview: 3, run: 2 })).graphPreviewId).toBe("preview_3");
	});

	it("does not invent a Run or borrow runtime from another Graph", () => {
		const input = { graphId: "graph_one", graphVersionId: "snapshot_1", title: "Graph one", mode: "latest" as const };
		expect(flowRunTabFromResult(commandResultDTOSchema.parse({ status: "accepted", command_id: "command", command_type: "graph.run" }), input)).toBeUndefined();
		const foreignSession = session({ saved: 1 });
		foreignSession.active_flow_runs = [{ ...run(1), graph_id: "graph_other" }];
		expect(syncLatestGraphTab(latest, foreignSession).graphFlowRunId).toBeUndefined();
	});

	it("keeps a fixed revision live across Run receipts and later Captain runs of that revision", () => {
		const result = commandResultDTOSchema.parse({ status: "accepted", command_id: "run_command", command_type: "graph.run", target_ref: { kind: "flow_run", session_id: sessionId, flow_run_id: "flow_2" } });
		const target = flowRunTabFromResult(result, { graphId: "graph_one", graphVersionId: "snapshot_1", title: "Original revision", mode: "version", focus: latest.graphFocus });
		if (!target) throw new Error("Missing fixed revision Run target");
		expect(target).toMatchObject({ id: latest.id, graphMode: "version", graphVersionId: "snapshot_1", graphFlowRunId: "flow_2", graphAwaitingRunId: "flow_2" });
		// A stale read must not replace the new receipt with the preceding run.
		expect(syncLatestGraphTab(target, session({ saved: 1, run: 1 }))).toBe(target);
		expect(graphOverlayFlowRunId({ graphId: "graph_one", graphVersionId: "snapshot_1", mode: "version", explicitFlowRunId: "flow_2", awaitingFlowRunId: "flow_2", active: run(1) })).toBe("flow_2");
		const observed = session({ saved: 1 });
		const secondRun = { ...run(2), graph_version_id: "snapshot_1" };
		observed.active_flow_runs = [secondRun];
		const observedGraph = observed.graphs[0];
		if (!observedGraph) throw new Error("Missing observed Graph fixture");
		observedGraph.latest_flow_run = secondRun;
		const settledReceipt = syncLatestGraphTab(target, observed);
		expect(settledReceipt).toMatchObject({ graphMode: "version", graphVersionId: "snapshot_1", graphFlowRunId: "flow_2", graphAwaitingRunId: undefined });
		const nextRun = { ...run(3), graph_version_id: "snapshot_1" };
		const later = session({ saved: 2, preview: 3 });
		later.active_flow_runs = [nextRun];
		const laterGraph = later.graphs[0];
		if (!laterGraph) throw new Error("Missing later Graph fixture");
		laterGraph.latest_flow_run = nextRun;
		const followed = syncLatestGraphTab(settledReceipt, later);
		expect(followed).toMatchObject({ id: latest.id, title: "Original revision", graphMode: "version", graphVersionId: "snapshot_1", graphFlowRunId: "flow_3", graphFocus: latest.graphFocus });
		expect(graphOverlayFlowRunId({ graphId: "graph_one", graphVersionId: "snapshot_1", mode: "version", explicitFlowRunId: "flow_2", active: nextRun })).toBe("flow_3");
		// A different revision's run cannot overlay this canvas or change its source.
		expect(syncLatestGraphTab(followed, session({ saved: 4, run: 4 }))).toBe(followed);
		expect(graphOverlayFlowRunId({ graphId: "graph_one", graphVersionId: "snapshot_1", mode: "version", explicitFlowRunId: followed.graphFlowRunId, active: run(4) })).toBe("flow_3");
		const historical = { ...followed, graphMode: "run" as const, graphFlowRunId: "flow_2" };
		expect(syncLatestGraphTab(historical, later)).toBe(historical);
		expect(graphOverlayFlowRunId({ graphId: "graph_one", graphVersionId: "snapshot_1", mode: "run", explicitFlowRunId: "flow_2", active: nextRun })).toBe("flow_2");
	});

	it("reconciles a fixed-revision receipt outside the recent window without pinning an execution", () => {
		const waiting: WebTab = { ...latest, graphMode: "version", graphFlowRunId: "flow_2", graphAwaitingRunId: "flow_2" };
		const fresh = session({ saved: 3, run: 3 });
		fresh.recent_flow_runs = [{ ...run(9), graph_version_id: "snapshot_1" }];
		const reconciled = reconcileFlowRunReceipt(waiting, "graph_one", "flow_2", fresh);
		expect(reconciled).toMatchObject({ graphMode: "version", graphVersionId: "snapshot_1", graphFlowRunId: "flow_9", graphAwaitingRunId: undefined });
		const rows = new Map<string, string>();
		const storage = { getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value); } };
		storeGraphWorkspaceState(sessionId, [reconciled], reconciled.id, [reconciled.id], storage);
		const restored = readGraphWorkspaceState(sessionId, storage).tabs[0];
		if (!restored) throw new Error("Missing restored fixed revision");
		expect(restored).toMatchObject({ graphMode: "version", graphVersionId: "snapshot_1", graphFlowRunId: "flow_9" });
		expect(graphTabMode(restored)).toBe("version");
	});

	it("reconciles a receipt skipped by recent-run pagination from a fresh Session without changing explicit navigation", () => {
		const waiting: WebTab = { ...latest, graphVersionId: "snapshot_2", graphFlowRunId: "flow_2", graphAwaitingRunId: "flow_2" };
		const fresh = session({ saved: 2, run: 9 });
		const graph = fresh.graphs[0];
		if (!graph) throw new Error("Missing Graph fixture");
		graph.latest_flow_run = { ...run(9), graph_version_id: "snapshot_2" };
		fresh.active_flow_runs = [graph.latest_flow_run];
		fresh.recent_flow_runs = [9, 8, 7, 6, 5].map((index) => ({ ...run(index), graph_version_id: "snapshot_2" }));
		expect(syncLatestGraphTab(waiting, fresh)).toBe(waiting);
		const reconciled = reconcileFlowRunReceipt(waiting, "graph_one", "flow_2", fresh);
		expect(reconciled).toMatchObject({ id: latest.id, graphVersionId: "snapshot_2", graphFlowRunId: "flow_9", graphAwaitingRunId: undefined });
		const userNavigated: WebTab = { ...waiting, graphMode: "run", graphFlowRunId: "flow_1", graphAwaitingRunId: undefined };
		expect(reconcileFlowRunReceipt(userNavigated, "graph_one", "flow_2", fresh)).toBe(userNavigated);
		const laterReceipt = { ...waiting, graphAwaitingRunId: "flow_10" };
		expect(reconcileFlowRunReceipt(laterReceipt, "graph_one", "flow_2", fresh)).toBe(laterReceipt);
	});

	it("persists the explicit mode, so equal coordinates do not turn a fixed view into Latest", () => {
		const rows = new Map<string, string>();
		const storage = { getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value); } };
		storeGraphWorkspaceState(sessionId, [latest], latest.id, [latest.id], storage);
		const restored = readGraphWorkspaceState(sessionId, storage).tabs[0];
		if (!restored) throw new Error("Missing restored Latest");
		expect(restored.graphMode).toBe("latest");
		expect(syncLatestGraphTab(restored, session({ saved: 2 })).graphVersionId).toBe("snapshot_2");
		storeGraphWorkspaceState(sessionId, [{ ...latest, graphMode: "version" }], latest.id, [latest.id], storage);
		const fixed = readGraphWorkspaceState(sessionId, storage).tabs[0];
		if (!fixed) throw new Error("Missing restored version");
		expect(fixed.graphMode).toBe("version");
		expect(syncLatestGraphTab(fixed, session({ saved: 2 })).graphVersionId).toBe("snapshot_1");
		expect(readGraphWorkspaceState("another_session", storage).tabs).toEqual([]);
	});

	it("retains the Graph canvas state coordinate through revision and Run transitions", () => {
		// The key names only the Session and the Graph, so a new layout (preview → GraphVersion → Run) keeps the view.
		expect(graphViewStorageKey(sessionId, "graph_one")).toBe(`nimblings.graphView:${sessionId}:graph_one`);
		expect(graphViewStorageKey(sessionId, "graph_one")).not.toBe(graphViewStorageKey(sessionId, "graph_other"));
		expect(graphViewStorageKey(sessionId, "graph_one")).not.toBe(graphViewStorageKey("another_session", "graph_one"));
	});

	it("lets a new layout move untouched nodes while keeping explicit drags and same-layout runtime positions", () => {
		const current = [{ id: "A", position: { x: 30, y: 80 } }, { id: "B", position: { x: 200, y: 80 } }];
		const dragged = new Set(["A"]);
		const positions = retainedGraphNodePositions(current, dragged, true);
		expect(positions).toEqual({ A: { x: 30, y: 80 } });
		const revisedLayout = [{ id: "A", position: { x: 0, y: 0 } }, { id: "X", position: { x: 200, y: 0 } }, { id: "B", position: { x: 400, y: 0 } }];
		expect(revisedLayout.map((node) => positions[node.id] ?? node.position)).toEqual([{ x: 30, y: 80 }, { x: 200, y: 0 }, { x: 400, y: 0 }]);
		expect(retainedGraphNodePositions(current, dragged, false)).toEqual({ A: current[0]?.position, B: current[1]?.position });
	});
});

function run(revision: number) {
	return { graph_id: "graph_one", graph_version_id: `snapshot_${revision}`, flow_run_id: `flow_${revision}`, status: "running", created_at: "2026-09-23T00:00:00Z" };
}

function session(input: { saved?: number; preview?: number; run?: number } = {}): SessionPageDTO {
	const revision = input.saved ?? 1;
	const flowRun = input.run ? run(input.run) : undefined;
	return { status: "ok", kind: "session", session_id: sessionId, session_status: "open",
		graphs: [{ graph_id: "graph_one", selected_graph_version_id: `snapshot_${revision}`, revision_ordinal: revision, snapshot_count: revision, name: "Graph one", execution_profile: { rerun: "safe", recovery: "resume", reason: "Safe fixture" }, variables: [], created_at: "2026-09-23T00:00:00Z", updated_at: "2026-09-23T00:00:00Z", ...(flowRun ? { latest_flow_run: flowRun } : {}) }],
		preview_graphs: input.preview ? [{ graph_id: "graph_one", graph_preview_id: `preview_${input.preview}`, name: "New revision", revision_ordinal: input.preview, eligible_for_confirmation: true, created_at: "2026-09-23T00:00:00Z" }] : [],
		active_flow_run_ids: flowRun ? [flowRun.flow_run_id] : [], active_flow_runs: flowRun ? [flowRun] : [],
		recovery: { recovery_flow_run_ids: [], interrupted_flow_run_ids: [] } };
}
