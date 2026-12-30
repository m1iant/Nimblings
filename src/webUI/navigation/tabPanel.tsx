import { lazy } from "react";
import { readQueryFn } from "../data/readQueryAttempt";
import { ReopenReportPanel } from "../sessions/reopenReport";
import "./tabAttention"; // keeps module and stylesheet load order (file split)
import "../components/relativeTime"; // keeps module and stylesheet load order (file split)
import "../operations/backgroundAgentStopButton"; // keeps module and stylesheet load order (file split)
import { aiNodeOwningConversationId } from "../conversations/aiNodeConversation";
import "../components/readableValueView"; // keeps module and stylesheet load order (file split)
import "../settings/agentModelBadge"; // keeps module and stylesheet load order (file split)
import type { SessionPageDTO } from "../../server";
import "../data/commandErrors"; // keeps module and stylesheet load order (file split)
import { useQueryClient } from "@tanstack/react-query";
import { graphTabMode, type WebTab } from "./tab";
import { openTeammateConversationTab, openAgentExecutionTab } from "./openTab";
import "../components/statusClass"; // keeps module and stylesheet load order (file split)
import { TeammateConversationPanel } from "../conversations/pageTeammateConversation";
import { AINodeHarnessPanel } from "../graphs/pageAINode";
import { ArtifactPanel } from "../operations/pageArtifact";
import { TeammateManagerPanel } from "../settings/pageTeammates";
import { ConversationPanel } from "../conversations/pageConversation";
import { AgentElementPage } from "../conversations/agentElementPage";
import { OperationPanel } from "../operations/pageOperation";
import { AcceptedMessagePanel, CommandDetailPanel } from "../conversations/pageMessageCommand";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { nodeVisitTab } from "./tabStrip";
import type { ActiveSubgraphContext } from "../graphs/subgraphCanvasProjection";

const FlowRunPanel = lazy(() => import("../flowRuns/pageFlowRun").then(module => ({ default: module.FlowRunPanel })));
const FlowRunOutputPanel = lazy(() => import("../flowRuns/pageFlowOutput").then(module => ({ default: module.FlowRunOutputPanel })));
const GraphPanel = lazy(() => import("../graphs/pageGraph").then(module => ({ default: module.GraphPanel })));
const GraphVariablePanel = lazy(() => import("../graphs/pageGraphDetails").then(module => ({ default: module.GraphVariablePanel })));
const TypeScriptSourcePanel = lazy(() => import("../graphs/pageGraphDetails").then(module => ({ default: module.TypeScriptSourcePanel })));

/** A conversation tab; one opened from a node visit also shows that FlowRun's live tool operations. */
function AgentConversationTabPanel(props: { sessionId: string; tab: WebTab; conversationId: string; headerActions: React.ReactNode; openTab: (tab: WebTab) => void }) {
	const flowRunId = nodeVisitTab(props.tab) ? props.tab.flowRunId : undefined;
	const flowRun = useReadQuery(qk.flowRun(props.sessionId, flowRunId ?? "__no_tab_flow__"), ({ readClient }) => readClient.flowRun(props.sessionId, flowRunId ?? ""), { enabled: Boolean(flowRunId) });
	const data = flowRun.displayData?.status === "ok" ? flowRun.displayData : undefined;
	return (
		<ConversationPanel
			sessionId={props.sessionId}
			conversationId={props.conversationId}
			turnId={props.tab.conversationTurnId}
			showComposer={true}
			headerActions={props.headerActions}
			runtimeOperations={data ? [...data.active_operations, ...data.recent_operations] : undefined}
			openTab={props.openTab}
		/>
	);
}

export function TabPanel(props: {
	sessionId: string;
	session?: SessionPageDTO;
	tab: WebTab;
	openTab: (tab: WebTab) => void;
	isTabActive?: (tabId: string) => boolean;
	onGraphFocusChange: (graphId: string, focus: WebTab["graphFocus"]) => void;
	onVariableFocusChange: (graphId: string, sourceKey: string, names: readonly string[] | undefined) => void;
	onActiveSubgraphChange?: (active: ActiveSubgraphContext | null) => void;
	onTabTitleChange: (tabId: string, title: string) => void;
	onFlowRunAvailable: (graphId: string, flowRunId: string) => void;
}) {
	if (props.tab.kind === "reopen-report") return <ReopenReportPanel sessionId={props.sessionId} openTab={props.openTab} />;
	if (props.tab.kind === "captain" && props.tab.elementId) {
		return (
			<AgentElementPage
				sessionId={props.sessionId}
				elementId={props.tab.elementId}
				openTab={props.openTab}
			/>
		);
	}
	if (props.tab.kind === "agent" && props.tab.conversationId) {
		const parent = props.tab.returnTab ?? (props.tab.parentConversationId && props.tab.parentTurnId
			? openAgentExecutionTab({ conversationId: props.tab.parentConversationId, turnId: props.tab.parentTurnId, title: "Parent task" })
			: undefined);
		return (
			<div className="page-stack">
				<AgentConversationTabPanel
					key={`${props.sessionId}:${props.tab.conversationId}:${props.tab.conversationTurnId ?? "all"}`}
					sessionId={props.sessionId}
					tab={props.tab}
					conversationId={props.tab.conversationId}
					headerActions={<>{parent ? <button type="button" className="text-button" onClick={() => props.openTab(parent)}>← Parent</button> : null}{props.tab.conversationTurnId ? <button type="button" className="text-button" onClick={() => props.openTab({id: `agent:${props.tab.conversationId}`, kind: "agent", conversationId: props.tab.conversationId, title: props.tab.title})}>Full conversation</button> : null}</>}
					openTab={props.openTab}
				/>
			</div>
		);
	}
	if (props.tab.kind === "agent" && props.tab.elementId) {
		return (
			<AgentElementPage
				sessionId={props.sessionId}
				elementId={props.tab.elementId}
				openTab={props.openTab}
			/>
		);
	}
	if (props.tab.kind === "teammate" && props.tab.teammateId) {
		return (
			<TeammateConversationPanel
				key={`${props.sessionId}:${props.tab.teammateId}`}
				sessionId={props.sessionId}
				teammateId={props.tab.teammateId}
				openTab={props.openTab}
			/>
		);
	}
	if (props.tab.kind === "graph") {
		if (
			!props.session ||
			!props.tab.graphId ||
			(!props.tab.graphPreviewId && !props.tab.graphVersionId) ||
			Boolean(props.tab.graphPreviewId) === Boolean(props.tab.graphVersionId)
		) {
			return (
				<div className="empty-panel">This Graph target is not available.</div>
			);
		}
		return (
			<GraphPanel
				sessionId={props.sessionId}
				session={props.session}
				graphId={props.tab.graphId}
				mode={graphTabMode(props.tab)}
				graphPreviewId={props.tab.graphPreviewId}
				graphVersionId={props.tab.graphVersionId}
				runtimeFlowRunId={props.tab.graphFlowRunId}
				awaitingRunId={props.tab.graphAwaitingRunId}
				openRunTab={tab => {
					// Read current selection at completion, rather than the Run's old render.
					if (props.isTabActive?.(props.tab.id) ?? true) props.openTab(tab);
				}}
				onRunAvailable={props.onFlowRunAvailable}
				focusSelection={props.tab.graphFocus}
				onFocusSelectionChange={(selection) =>
					props.onGraphFocusChange(props.tab.graphId as string, selection)
				}
				onVariableFocusChange={(sourceKey, names) =>
					props.onVariableFocusChange(props.tab.graphId as string, sourceKey, names)
				}
				onActiveSubgraphChange={props.onActiveSubgraphChange}
				openTab={props.openTab}
			/>
		);
	}
	if (props.tab.kind === "flowrun" && props.tab.flowRunId) {
		return (
			<FlowRunPanel
				sessionId={props.sessionId}
				flowRunId={props.tab.flowRunId}
				title={props.tab.title}
				onTitle={(title) => props.onTabTitleChange(props.tab.id, title)}
				openTab={props.openTab}
			/>
		);
	}
	if (props.tab.kind === "output" && props.tab.flowRunId && (props.tab.nodeResultId || props.tab.outputEmissionId)) {
		return (
			<FlowRunOutputPanel
				sessionId={props.sessionId}
				flowRunId={props.tab.flowRunId}
				nodeResultId={props.tab.nodeResultId}
				outputEmissionId={props.tab.outputEmissionId}
				title={props.tab.title}
				openTab={props.openTab}
			/>
		);
	}
	if (
		props.tab.kind === "variable" &&
		props.tab.graphId &&
		props.tab.variableName
	) {
		return (
			<GraphVariablePanel
				sessionId={props.sessionId}
				graphId={props.tab.graphId}
				variableName={props.tab.variableName}
				graphPreviewId={props.tab.graphPreviewId}
				flowRunId={props.tab.selectedFlowRunId}
				openTab={props.openTab}
			/>
		);
	}
	if (
		props.tab.kind === "typescript-source" &&
		props.tab.graphNodeId &&
		Boolean(props.tab.graphPreviewId) !== Boolean(props.tab.graphVersionId)
	) {
		return (
			<TypeScriptSourcePanel
				sessionId={props.sessionId}
				graphNodeId={props.tab.graphNodeId}
				graphPreviewId={props.tab.graphPreviewId}
				graphVersionId={props.tab.graphVersionId}
			/>
		);
	}
	if (
		props.tab.kind === "ai-node" &&
		props.tab.graphId &&
		props.tab.graphNodeId &&
		props.tab.flowRunId &&
		props.tab.nodeRunId
	) {
		return (
			<AINodeHarnessPanel
				key={`${props.tab.flowRunId}:${props.tab.nodeRunId}`}
				sessionId={props.sessionId}
				graphId={props.tab.graphId}
				graphNodeId={props.tab.graphNodeId}
				flowRunId={props.tab.flowRunId}
				nodeRunId={props.tab.nodeRunId}
				openTab={props.openTab}
			/>
		);
	}
	if (props.tab.kind === "operation" && props.tab.operationId) {
		return (
			<OperationPanel
				sessionId={props.sessionId}
				operationId={props.tab.operationId}
				returnTab={props.tab.returnTab}
				snapshotEventSeq={props.tab.snapshotEventSeq}
				openTab={props.openTab}
			/>
		);
	}
	if (props.tab.kind === "artifact" && props.tab.artifactId) {
		return (
			<ArtifactPanel
				sessionId={props.sessionId}
				artifactId={props.tab.artifactId}
				snapshotEventSeq={props.tab.snapshotEventSeq}
			/>
		);
	}
	if (props.tab.kind === "message" && props.tab.messageId) {
		return (
			<AcceptedMessagePanel
				sessionId={props.sessionId}
				messageId={props.tab.messageId}
				snapshotEventSeq={props.tab.snapshotEventSeq}
			/>
		);
	}
	if (props.tab.kind === "command" && props.tab.commandId) {
		return (
			<CommandDetailPanel
				sessionId={props.sessionId}
				commandId={props.tab.commandId}
				snapshotEventSeq={props.tab.snapshotEventSeq}
			/>
		);
	}
	if (props.tab.kind === "teammates") {
		return (
			<TeammateManagerPanel
				key={props.sessionId}
				sessionId={props.sessionId}
				selectionRequest={props.tab}
			/>
		);
	}
	if (props.tab.conversationId) {
		return (
			<ConversationPanel
				sessionId={props.sessionId}
				conversationId={props.tab.conversationId}
				openTab={props.openTab}
			/>
		);
	}
	return <div className="empty-panel">This item has no readable page.</div>;
}

/** The single conversation tab for an AINode execution, from its exact NodeRun's owning Conversation. */
export async function aiNodeConversationTab(client: ReturnType<typeof useQueryClient>, sessionId: string, tab: WebTab): Promise<WebTab | undefined> {
	if (!tab.flowRunId || !tab.nodeRunId) return undefined;
	try {
		const flowRunId = tab.flowRunId;
		const flowRun = await client.fetchQuery({ queryKey: qk.flowRun(sessionId, flowRunId), queryFn: readQueryFn(({ readClient }) => readClient.flowRun(sessionId, flowRunId)) });
		if (flowRun.status !== "ok") return undefined;
		const node = flowRun.nodes.find((item) => item.node_run_id === tab.nodeRunId);
		const conversationId = node ? aiNodeOwningConversationId(node) : undefined;
		if (!node || !conversationId) return undefined;
		const graphNode = flowRun.graph.nodes.find((item) => item.graph_node_id === node.graph_node_id);
		const teammateId = graphNode?.scope_refs.find((ref) => ref.kind === "teammate")?.teammate_id;
		if (teammateId) {
			const teammate = await client.fetchQuery({ queryKey: qk.teammate(sessionId, teammateId), queryFn: readQueryFn(({ readClient }) => readClient.teammate(sessionId, teammateId)) });
			if (teammate.status === "ok" && teammate.teammate.runtime_actor?.primary_conversation_id === conversationId)
				return openTeammateConversationTab(teammateId, teammate.teammate.name);
		}
		// The node fields keep the tab's status marker on this node visit (the tree has no row for it).
		return { id: `agent:${conversationId}`, kind: "agent", title: graphNode?.label ?? tab.title, conversationId,
			graphId: flowRun.graph_id, graphNodeId: node.graph_node_id, flowRunId: flowRunId, nodeRunId: node.node_run_id };
	} catch {
		return undefined;
	}
}
