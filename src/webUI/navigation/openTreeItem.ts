import { type WebTab } from "./tab";
import { openTeammateConversationTab, openOperationTab, openVariableTab, tabFromRuntimeRef } from "./openTab";
import {
	graphTreeItemId,
	type TreeItem,
} from "../sessions/sessionTree";

export function openTreeItem(item: TreeItem, openTab: (tab: WebTab) => void, onGraphFocus: (graphId: string, focus: WebTab["graphFocus"]) => void, detail = false) {
	if (item.backgroundWork?.notice) {
		const recipient = item.backgroundWork.notice.recipient;
		if (recipient.kind === "captain") openTab({ id: "captain", kind: "captain", title: "Captain agent", pinned: true });
		else if (recipient.teammate_id) openTab(openTeammateConversationTab(recipient.teammate_id, "Teammate"));
		return;
	}
	if (item.kind === "process") {
		if (item.processOperationId) openTab(openOperationTab(item.processOperationId, item.label));
		return;
	}
	if (item.kind === "background_agent") {
		const agent = item.backgroundAgent;
		if (agent) {
			openTab(openOperationTab(agent.agentSpawnId, agent.title));
		}
		return;
	}
	if (item.kind === "captain") {
		openTab({
			id: "captain",
			kind: "captain",
			title: item.label,
			pinned: true,
			elementId: item.id,
		});
		return;
	}
	if (item.kind === "graph_variable" && item.graphId && item.variableName) {
		if (detail || item.subgraphScoped) {
			openTab(openVariableTab({
				graphId: item.graphId,
				variableName: item.variableName,
				graphPreviewId: item.graphPreviewId,
				flowRunId: item.flowRunId,
			}));
		} else {
			const focus = { kind: "variable" as const, id: item.variableName };
			onGraphFocus(item.graphId, focus);
			openTab({
				id: graphTreeItemId(item.graphId),
				kind: "graph",
				title: item.graphName ?? "Graph",
				graphId: item.graphId,
				graphMode: "latest",
				graphFocus: focus,
			});
		}
		return;
	}
	const ref = item.pageRef;
	if (!ref) return;
	if (ref.page_kind === "teammate" && ref.target_ref.kind === "teammate") {
		openTab(openTeammateConversationTab(ref.target_ref.teammate_id, item.label));
		return;
	}
	if (item.kind === "graph" && item.graphId && item.graphVersionId) {
		openTab({
			id: `graph:${item.graphId}`,
			kind: "graph",
			title: item.label,
			graphId: item.graphId,
			graphMode: "latest",
			graphVersionId: item.graphVersionId,
			elementId: item.id,
		});
		return;
	}
	if (
		item.kind === "graph_node" &&
		item.graphId &&
		ref.target_ref.kind === "graph_node"
	) {
		openTab({
			id: `graph:${item.graphId}`,
			kind: "graph",
			title: item.label,
			graphId: item.graphId,
			graphVersionId: ref.target_ref.graph_version_id,
			graphMode: "latest",
			graphFocus: {
				kind: "node",
				id: ref.target_ref.graph_node_id,
			},
		});
		return;
	}
	if (
		item.kind === "graph_node" &&
		item.graphId &&
		ref.target_ref.kind === "graph_preview_node"
	) {
		openTab({
			id: `graph:${item.graphId}`,
			kind: "graph",
			title: item.label,
			graphId: item.graphId,
			graphPreviewId: ref.target_ref.graph_preview_id,
			graphMode: "latest",
			graphFocus: {
				kind: "node",
				id: ref.target_ref.graph_node_id,
			},
		});
		return;
	}
	const tab = tabFromRuntimeRef(ref.target_ref, {
		graphId: item.graphId,
		title: item.label,
	});
	if (
		((ref.page_kind === "graph" ||
			ref.page_kind === "graph_preview" ||
			ref.page_kind === "graph_version") &&
			tab?.kind === "graph") ||
		(ref.page_kind === "flow_run" && tab?.kind === "flowrun") ||
		(ref.page_kind === "operation_detail" && tab?.kind === "operation") ||
		(ref.page_kind === "conversation" && tab?.kind === "agent")
	) {
		openTab({
			...tab,
			...(item.kind === "graph" ? { graphMode: "latest" as const } : {}),
			...(item.kind === "nimbling" ? { nimblingConversationId: tab.conversationId } : {}),
			title: item.label,
			...(item.kind === "flow" ? { titleIsDefault: true as const } : {}),
			elementId: item.id,
		});
		return;
	}
	if (
		item.kind === "graph" ||
		item.kind === "graph_node" ||
		item.kind === "flow"
	) {
		openTab({
			id: `unavailable:${ref.element_id}`,
			kind: "operation",
			title: item.label,
			elementId: ref.element_id,
		});
		return;
	}
	openTab({
		id: `element:${ref.element_id}`,
		kind: "agent",
		title: item.label,
		elementId: ref.element_id,
	});
}
