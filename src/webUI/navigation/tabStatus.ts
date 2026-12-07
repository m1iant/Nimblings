import type { ElementTreeNodeDTO } from "../../server";
import { type RunStatusSubject } from "../flowRuns/runStatus";
import { displayRunStatus } from "../../core";
import { graphTabMode, type WebTab } from "./tab";
import {
	type SessionRuntimeIndex,
	type TreeItem,
} from "../sessions/sessionTree";

export type TabActivity = "working" | "waiting" | "paused" | "idle" | "ended";

export function statusActivity(status: string | undefined, subject: RunStatusSubject = {}): TabActivity | undefined {
	if (!status) return undefined;
	// A tool call, a spawned Agent or a FlowRun is the work's own progress; Captain waiting for its Agent stays waiting.
	status = displayRunStatus(status, { isCaptain: subject.isCaptain });
	if (status === "running") return "working";
	if (status === "paused") return "paused";
	if (["waiting_agent", "waiting_input", "waiting_interaction", "queued", "pausing"].includes(status)) return "waiting";
	if (["idle", "ready", "open"].includes(status)) return "idle";
	if (["closed", "archived", "succeeded", "failed", "cancelled", "completed", "interrupted"].includes(status)) return "ended";
	return undefined;
}

/**
 * The sidebar item a tab shows, so the tab marker and the sidebar marker share one status,
 * one unread value and one read mark. A tab pinned to an earlier Turn of an Agent resolves to
 * nothing: its Conversation's newer work is not what that tab shows.
 */
export function treeItemForTab(tab: WebTab | undefined, items: readonly TreeItem[]): TreeItem | undefined {
	if (!tab) return undefined;
	const matches = (item: TreeItem): boolean => {
		const target = item.pageRef?.target_ref;
		switch (tab.kind) {
			case "captain": return item.kind === "captain";
			case "teammate": return item.kind === "teammate" && target?.kind === "teammate" && target.teammate_id === tab.teammateId;
			case "graph": {
				// The tab shows the latest Graph result only in latest mode; a tab fixed to a Run shows that Run
				// (the Graph's latest result only when it is that Run); a fixed revision or Preview shows no Run result.
				const mode = graphTabMode(tab);
				if (mode === "run" && tab.graphFlowRunId) {
					if (item.kind === "flow" && item.graphId === tab.graphId && target?.kind === "flow_run" && target.flow_run_id === tab.graphFlowRunId) return true;
					return item.kind === "graph" && item.graphId === tab.graphId && item.terminalKey?.startsWith(`${tab.graphFlowRunId}:`) === true;
				}
				return mode === "latest" && !tab.graphPreviewId && item.kind === "graph" && item.graphId === tab.graphId;
			}
			case "operation": return (item.kind === "process" && item.processOperationId === tab.operationId) || (item.kind === "background_agent" && item.backgroundAgent?.agentSpawnId === tab.operationId);
			case "flowrun": return item.kind === "flow" && target?.kind === "flow_run" && target.flow_run_id === tab.flowRunId;
			case "agent": return (item.kind === "agent" || item.kind === "nimbling") && target?.kind === "conversation" && target.conversation_id === tab.conversationId
				&& (!tab.conversationTurnId || tab.conversationTurnId === item.terminalKey);
			default: return false;
		}
	};
	const find = (list: readonly TreeItem[]): TreeItem | undefined => {
		for (const item of list) { if (matches(item)) return item; const nested = item.children ? find(item.children) : undefined; if (nested) return nested; }
		return undefined;
	};
	return find(items);
}

/** The navigation node behind an Agent conversation tab: a spawned Agent (`actor`) or a sidebar nimbling (`nimbling`). */
function agentNodeForTab(nodes: readonly ElementTreeNodeDTO[], conversationId: string): ElementTreeNodeDTO | undefined {
	return nodes.find((node) => (node.kind === "actor" || node.kind === "nimbling") && node.page_ref?.target_ref.kind === "conversation" && node.page_ref.target_ref.conversation_id === conversationId);
}

/** The status behind a tab as people see it, for the shared status marker (the sidebar shows the same one). */
export function tabRuntimeStatus(tab: WebTab, roots: readonly ElementTreeNodeDTO[], index: SessionRuntimeIndex): string | undefined {
	const status = recordedTabStatus(tab, roots, index);
	return status === undefined ? undefined : displayRunStatus(status, { isCaptain: tab.kind === "captain" });
}

function recordedTabStatus(tab: WebTab, roots: readonly ElementTreeNodeDTO[], index: SessionRuntimeIndex): string | undefined {
	const nodes: ElementTreeNodeDTO[] = [];
	const visit = (node: ElementTreeNodeDTO) => { nodes.push(node); node.children?.forEach(visit); };
	roots.forEach(visit);
	if (tab.kind === "captain") return nodes.find((node) => node.kind === "captain_agent")?.status;
	if (tab.kind === "teammate" && tab.teammateId) return nodes.find((node) => node.kind === "teammate" &&
		node.target_ref.kind === "teammate" && node.target_ref.teammate_id === tab.teammateId)?.status;
	if (tab.kind === "agent" && tab.conversationId) {
		const actor = agentNodeForTab(nodes, tab.conversationId);
		const latestRef = actor?.related_refs?.find((ref) => ref.kind === "conversation_turn");
		// A tab pinned to an earlier Turn keeps that Turn's ended look (tabActivity says "ended"); the Conversation's newer Turn is not its status.
		if (tab.conversationTurnId && latestRef?.kind === "conversation_turn" && latestRef.turn_id !== tab.conversationTurnId) return undefined;
		return actor?.status;
	}
	const flowRunId = tab.kind === "flowrun" ? tab.flowRunId : tab.kind === "ai-node" ? tab.flowRunId : tab.kind === "graph" ? tab.graphFlowRunId ?? (tab.graphVersionId ? index.flowRunIdByGraphVersion.get(tab.graphVersionId) : undefined) : undefined;
	return flowRunId ? index.flowRunStatusById.get(flowRunId) : undefined;
}

export function tabActivity(tab: WebTab, roots: readonly ElementTreeNodeDTO[], index: SessionRuntimeIndex, sessionPaused = false): TabActivity | undefined {
	const nodes: ElementTreeNodeDTO[] = [];
	const visit = (node: ElementTreeNodeDTO) => { nodes.push(node); node.children?.forEach(visit); };
	roots.forEach(visit);
	const combine = (activity: TabActivity | undefined) => sessionPaused && activity === "working" ? "paused" : activity;
	if (tab.kind === "captain") {
		const activity = statusActivity(nodes.find((node) => node.kind === "captain_agent")?.status, { isCaptain: true });
		return combine(activity);
	}
	if (tab.kind === "teammate" && tab.teammateId) return combine(statusActivity(nodes.find((node) => node.kind === "teammate" &&
		node.target_ref.kind === "teammate" && node.target_ref.teammate_id === tab.teammateId)?.status));
	if (tab.kind === "agent" && tab.conversationId) {
		const actor = agentNodeForTab(nodes, tab.conversationId);
		const latestRef = actor?.related_refs?.find((ref) => ref.kind === "conversation_turn");
		if (tab.conversationTurnId && latestRef?.kind === "conversation_turn" && latestRef.turn_id !== tab.conversationTurnId) return "ended";
		return combine(statusActivity(actor?.status));
	}
	const flowRunId = tab.kind === "flowrun" ? tab.flowRunId : tab.kind === "ai-node" ? tab.flowRunId : tab.kind === "graph" ? tab.graphFlowRunId ?? (tab.graphVersionId ? index.flowRunIdByGraphVersion.get(tab.graphVersionId) : undefined) : undefined;
	const activity = flowRunId ? statusActivity(index.flowRunStatusById.get(flowRunId)) : undefined;
	return combine(activity);
}
