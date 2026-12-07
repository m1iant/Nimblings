import { idSchema } from "../../core";
import { graphTabMode, type WebTab } from "./tab";

type GraphWorkspaceState = {
	tabs: WebTab[];
	activeGraphId?: string;
	recentTabIds: string[];
};

type BrowserStorage = Pick<Storage, "getItem" | "setItem">;

const EMPTY_GRAPH_WORKSPACE: GraphWorkspaceState = {
	tabs: [],
	recentTabIds: ["captain"],
};

export function readGraphWorkspaceState(
	sessionId: string,
	storage: BrowserStorage = sessionStorage,
): GraphWorkspaceState {
	if (!stableId(sessionId)) return EMPTY_GRAPH_WORKSPACE;
	try {
		const raw = storage.getItem(graphWorkspaceStorageKey(sessionId));
		if (!raw) return EMPTY_GRAPH_WORKSPACE;
		const parsed = JSON.parse(raw) as unknown;
		if (!plainRecord(parsed) || !Array.isArray(parsed.tabs)) {
			return EMPTY_GRAPH_WORKSPACE;
		}
		const tabs = parsed.tabs.flatMap((candidate) => {
			const tab = parseStoredGraphTab(candidate);
			return tab ? [tab] : [];
		});
		const uniqueTabs = [...new Map(tabs.map((tab) => [tab.id, tab])).values()];
		const activeGraphId = stableId(parsed.active_graph_id)
			? parsed.active_graph_id
			: undefined;
		const availableTabIds = new Set([
			"captain",
			...uniqueTabs.map((tab) => tab.id),
		]);
		const recentTabIds = Array.isArray(parsed.recent_tab_ids)
			? parsed.recent_tab_ids.filter(
					(value): value is string =>
						typeof value === "string" && availableTabIds.has(value),
				)
			: [];
		return {
			tabs: uniqueTabs,
			recentTabIds: recentTabIds.length ? recentTabIds : ["captain"],
			...(activeGraphId &&
			uniqueTabs.some((tab) => tab.graphId === activeGraphId)
				? { activeGraphId }
				: {}),
		};
	} catch {
		return EMPTY_GRAPH_WORKSPACE;
	}
}

export function storeGraphWorkspaceState(
	sessionId: string,
	tabs: readonly WebTab[],
	activeTabId: string,
	recentTabIds: readonly string[],
	storage: BrowserStorage = sessionStorage,
): void {
	if (!stableId(sessionId)) return;
	const graphTabs = tabs.flatMap((tab) => {
		if (!validGraphTab(tab)) return [];
		return [
			{
				graph_id: tab.graphId,
				graph_mode: graphTabMode(tab),
				title: tab.title,
				...(tab.graphPreviewId ? { graph_preview_id: tab.graphPreviewId } : {}),
				...(tab.graphVersionId ? { graph_version_id: tab.graphVersionId } : {}),
				...(tab.graphFlowRunId
					? { graph_flow_run_id: tab.graphFlowRunId }
					: {}),
			},
		];
	});
	const activeGraphId = tabs.find(
		(tab) => tab.id === activeTabId && validGraphTab(tab),
	)?.graphId;
	try {
		storage.setItem(
			graphWorkspaceStorageKey(sessionId),
			JSON.stringify({
				version: 3,
				tabs: graphTabs,
				recent_tab_ids: recentTabIds.filter(
					(tabId) => tabId === "captain" || graphTabs.some((tab) => `graph:${tab.graph_id}` === tabId),
				),
				...(activeGraphId ? { active_graph_id: activeGraphId } : {}),
			}),
		);
	} catch {
		// Browser-local tab restoration must not block the workspace.
	}
}

export function graphWorkspaceStorageKey(sessionId: string): string {
	return `nimblings.graphWorkspace:${sessionId}`;
}

function parseStoredGraphTab(value: unknown): WebTab | undefined {
	if (!plainRecord(value)) return undefined;
	const graphId = value.graph_id;
	const title = value.title;
	const graphPreviewId = value.graph_preview_id;
	const graphVersionId = value.graph_version_id;
	const flowRunId = value.graph_flow_run_id;
	const mode = value.graph_mode;
	if (
		!stableId(graphId) ||
		typeof title !== "string" ||
		title.trim().length === 0 ||
		title.length > 4_096 ||
		(graphPreviewId !== undefined && !stableId(graphPreviewId)) ||
		(graphVersionId !== undefined && !stableId(graphVersionId)) ||
		(flowRunId !== undefined && !stableId(flowRunId)) ||
		(mode !== undefined && mode !== "latest" && mode !== "version" && mode !== "run") ||
		(mode === "run" && !flowRunId) ||
		(flowRunId !== undefined && graphVersionId === undefined) ||
		Boolean(graphPreviewId) === Boolean(graphVersionId)
	) {
		return undefined;
	}
	return {
		id: `graph:${graphId}`,
		kind: "graph",
		title,
		graphId,
		// Legacy stored coordinates remain fixed; equality with Latest is not user intent.
		graphMode: mode ?? (flowRunId ? "run" : "version"),
		...(graphPreviewId ? { graphPreviewId } : {}),
		...(graphVersionId ? { graphVersionId } : {}),
		...(flowRunId ? { graphFlowRunId: flowRunId } : {}),
	};
}

function validGraphTab(tab: WebTab): tab is WebTab & { graphId: string } {
	return (
		tab.kind === "graph" &&
		stableId(tab.graphId) &&
		tab.id === `graph:${tab.graphId}` &&
		(graphTabMode(tab) !== "run" || Boolean(tab.graphFlowRunId)) &&
		Boolean(tab.graphPreviewId) !== Boolean(tab.graphVersionId) &&
		(!tab.graphPreviewId || stableId(tab.graphPreviewId)) &&
		(!tab.graphVersionId || stableId(tab.graphVersionId)) &&
		(!tab.graphFlowRunId ||
			(Boolean(tab.graphVersionId) && stableId(tab.graphFlowRunId)))
	);
}

function stableId(value: unknown): value is string {
	return idSchema.safeParse(value).success;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}
