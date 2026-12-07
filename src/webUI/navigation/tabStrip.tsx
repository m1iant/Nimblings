import { useTabAttention } from "./tabAttention";
import "../components/relativeTime"; // keeps module and stylesheet load order (file split)
import "../operations/backgroundAgentStopButton"; // keeps module and stylesheet load order (file split)
import { aiNodeTabFact } from "./tabRuntimeFacts";
import { IdentityAvatar } from "../identityAvatar";
import "../components/readableValueView"; // keeps module and stylesheet load order (file split)
import "../settings/agentModelBadge"; // keeps module and stylesheet load order (file split)
import {
	FileText,
	Network,
	Code2,
	MessageSquare,
	SquareTerminal,
	Play,
	X,
} from "lucide-react";
import {
	type KeyboardEvent,
} from "react";
import "../data/commandErrors"; // keeps module and stylesheet load order (file split)
import { StatusMarker } from "../components/statusMarker";
import { type WebTab } from "./tab";
import "../components/statusClass"; // keeps module and stylesheet load order (file split)
import { CONVERSATION_ITEMS_PER_READ } from "../conversations/conversationHistory";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { type TabActivity, statusActivity } from "./tabStatus";

function useAINodeTabRuntime(tab: WebTab, sessionId: string) {
	const query = useReadQuery(qk.flowRun(sessionId, tab.flowRunId ?? "__no_tab_flow__"), ({ readClient }) => readClient.flowRun(sessionId, tab.flowRunId ?? ""), { enabled: nodeVisitTab(tab) });
	const flowRun = query.displayData;
	const node = flowRun?.status === "ok" && flowRun.session_id === sessionId && flowRun.flow_run_id === tab.flowRunId && flowRun.graph_id === tab.graphId ? flowRun.nodes.find(node => node.node_run_id === tab.nodeRunId && node.graph_node_id === tab.graphNodeId) : undefined;
	const conversationId = node?.ai_node_runtime?.conversation_id ?? node?.ai_node_interaction?.conversation_id;
	const conversation = useReadQuery(qk.conversation(sessionId, conversationId ?? "__no_tab_conversation__", `node:${tab.nodeRunId}:${tab.graphNodeId ?? ""}`),
		({ readClient }) => readClient.conversation(sessionId, conversationId ?? "", { kind: "node_run", nodeRunId: tab.nodeRunId ?? "", graphNodeId: tab.graphNodeId }, { turnLimit: 1, itemLimit: CONVERSATION_ITEMS_PER_READ, actualTurns: true }),
		{ enabled: nodeVisitTab(tab) && Boolean(node && conversationId) });
	const fact = node && flowRun?.status === "ok" ? aiNodeTabFact(flowRun, node, conversation.displayData?.status === "ok" ? conversation.displayData : undefined) : undefined;
	const qualifier = node && flowRun?.status === "ok" ? `${flowRun.presentation ? `FlowRun ${flowRun.presentation.run_index} · ` : ""}Attempt ${node.attempt}` : "";
	const shortQualifier = node && flowRun?.status === "ok" ? `${flowRun.presentation ? `R${flowRun.presentation.run_index} · ` : ""}A${node.attempt}` : "";
	const teammateId = node && flowRun?.status === "ok" ? flowRun.graph.nodes.find(candidate => candidate.graph_node_id === node.graph_node_id)?.scope_refs.find(ref => ref.kind === "teammate")?.teammate_id : undefined;
	return { node, qualifier, shortQualifier, teammateId: teammateId, fact };
}

/** An AINode tab, or a node conversation's tab opened from that node's visit. */
export function nodeVisitTab(tab: WebTab) {
	return (tab.kind === "ai-node" || tab.kind === "agent") && Boolean(tab.flowRunId && tab.nodeRunId);
}

export function WorkspaceTabOverflowOption({ tab, sessionId }: { tab: WebTab; sessionId: string }) {
	const { qualifier } = useAINodeTabRuntime(tab, sessionId);
	return <option value={tab.id}>{tab.title}{qualifier ? ` · ${qualifier}` : ""}</option>;
}

export function WorkspaceTab(props: { tab: WebTab; sessionId: string; nimblingConversationId?: string; activity?: TabActivity; runtimeStatus?: string; workKey?: string; unread?: boolean; active: boolean; sessionPaused?: boolean; onActivate: () => void; onClose: () => void; onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void }) {
	const tab = props.tab;
	const { node, qualifier, shortQualifier, teammateId: teammateId, fact } = useAINodeTabRuntime(tab, props.sessionId);
	const fromNode = nodeVisitTab(tab);
	const recorded = fromNode ? statusActivity(fact?.status) : props.activity;
	const activity = props.sessionPaused && recorded === "working" ? "paused" : recorded;
	const runtimeStatus = fromNode ? fact?.status : props.runtimeStatus;
	const markerStatus = props.sessionPaused && runtimeStatus === "running" ? "paused" : runtimeStatus;
	const attention = useTabAttention({ sessionId: props.sessionId, tabId: tab.id, status: markerStatus, workKey: fact?.workKey ?? props.workKey, active: props.active, unread: props.unread });
	return (
		<div
			className={`tab tab-kind-${tab.kind} ${props.active ? "active" : ""}`}
			data-status-tone={attention.tone}
			data-attention={attention.attention ? "true" : undefined}
			role="presentation"
		>
			<button
				type="button"
				className="tab-trigger"
				title={`${tab.title}${qualifier ? ` · ${qualifier}` : ""}`}
				role="tab"
				id={tabElementId(tab.id)}
				aria-controls={tabPanelElementId(tab.id)}
				aria-label={`${tab.title}${qualifier ? ` · ${qualifier}` : ""}${activity === "paused" && props.sessionPaused ? " · Session paused; recorded work still open" : activity ? ` · ${activity}` : ""}`}
				aria-selected={props.active}
				tabIndex={props.active ? 0 : -1}
				onClick={() => { attention.acknowledge(); props.onActivate(); }}
				onKeyDown={(event) => props.onKeyDown(event)}
			>
				<TabIdentity tab={tab} activity={activity} status={markerStatus} unread={attention.unread} />
				<IdentityAvatar captainSessionId={tab.kind === "captain" ? props.sessionId : undefined}
					teammateId={tab.kind === "teammate" ? tab.teammateId : teammateId} nimblingConversationId={props.nimblingConversationId ?? tab.nimblingConversationId}
					name={tab.kind === "agent" && !teammateId ? tab.title : undefined} />
				<span className="tab-label">{tab.kind === "flowrun" ? tab.title.replace(/ · FlowRun \d+$/, "") : tab.title}</span>
				{qualifier ? <span className="tab-type tab-execution" title={qualifier}>{shortQualifier}</span> : null}
			</button>
			{!tab.pinned ? (
				<button
					type="button"
					className="tab-close"
					aria-label={`Close ${tab.title}`}
					onClick={() => props.onClose()}
				>
					<X size={13} aria-hidden="true" />
				</button>
			) : null}
		</div>

	);
}

export function tabElementId(tabId: string) {
	return `nimblings-tab-${encodeURIComponent(tabId)}`;
}

export function tabPanelElementId(tabId: string) {
	return `nimblings-tabpanel-${encodeURIComponent(tabId)}`;
}

function TabIdentity({ tab, activity, status, unread }: { tab: WebTab; activity?: TabActivity; status?: string; unread?: boolean }) {
	const graphFamily = ["graph", "flowrun", "output", "variable", "typescript-source"].includes(tab.kind);
	const Icon = tab.kind === "reopen-report" ? FileText : tab.kind === "operation" ? Code2 : tab.kind === "flowrun" ? Play : graphFamily ? Network : MessageSquare;
	const type = tab.kind === "flowrun" ? (tab.title.match(/ · (FlowRun \d+)$/)?.[1] ?? "FlowRun")
		: tab.kind === "graph" ? "Graph" : tab.kind === "output" ? "Output" : tab.kind === "operation" ? "Operation" : tab.kind === "variable" ? "Variable" : tab.kind === "typescript-source" ? "Source" : undefined;
	// Live work shows the shared status marker (same colours and motion as the sidebar); otherwise the family icon.
	const live = status !== undefined;
	if (tab.kind === "captain" && !live) return null;
	return <>{live ? <StatusMarker status={status} unread={unread} className="tab-family-icon tab-status-marker" /> : <Icon size={15} className={`tab-family-icon${activity === "ended" ? " tab-ended-icon" : ""}`} aria-hidden="true" />}{type ? <span className="tab-type tab-category">{type}</span> : null}</>;
}
