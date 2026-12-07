import { ConversationRoomNotice, roomStatusText } from "./blockedAINodes";
import { ConversationHeader } from "../conversations/conversationHeader";
import { CircleCheck, CircleStop } from "lucide-react";
import type { ConversationPageDTO, ConversationRoomDTO, ConversationTurnSummaryDTO, NodeRunSummaryDTO } from "../../server";
import { roomComposerPlaceholder } from "./blockedAINodes";
import { ConversationInterruptButton } from "../conversations/conversationInterruptButton";
import { ConversationInputComposer } from "../conversations/input/conversationInputComposer";
import { ConversationQueuePanel } from "../conversations/input/conversationQueuePanel";
import { SessionExecutionNotice } from "../sessions/sessionExecutionControl";
import { type WebTab } from "../navigation/tab";
import { statusClass } from "../components/statusClass";
import { ConversationPanel } from "../conversations/pageConversation";
import { MessageContent } from "../components/messageMarkdown";
import { displayStatusText, isTerminalFlowRunStatus, isTerminalNodeStatus } from "../components/statusText";
import { aiNodeComposerPlaceholder } from "../conversations/conversationLabels";
import { ReadOnlyFallback, ReadState } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { AINodeTeammate } from "./aiNodeTeammate";
import { AgentModelBadge } from "../settings/agentModelBadge";
import { aiNodeTabFact } from "../navigation/tabRuntimeFacts";
import { aiNodeOwningConversationId } from "../conversations/aiNodeConversation";


export function AINodeHarnessPanel(props: {
	sessionId: string;
	graphId: string;
	graphNodeId: string;
	flowRunId: string;
	nodeRunId: string;
	openTab: (tab: WebTab) => void;
}) {
	const flowRun = useReadQuery(qk.flowRun(props.sessionId, props.flowRunId), ({ readClient }) =>
		readClient.flowRun(props.sessionId, props.flowRunId),
	);
	const graphVersionId =
		flowRun.displayData?.status === "ok"
			? flowRun.displayData.graph_version_id
			: undefined;
	const graphVersion = useReadQuery(
		qk.graphVersion(props.sessionId, graphVersionId ?? "__no_graph_version__"),
		({ readClient }) => readClient.graphVersion(props.sessionId, graphVersionId ?? ""),
		{ enabled: Boolean(graphVersionId) },
	);
	const data = flowRun.displayData;
	const node =
		data?.status === "ok" && data.graph_id === props.graphId
			? data.nodes.find(
					(item) =>
						item.node_run_id === props.nodeRunId &&
						item.graph_node_id === props.graphNodeId,
				)
			: undefined;
	const conversationId = node ? aiNodeOwningConversationId(node) : undefined;
	const conversation = useReadQuery(
		qk.conversation(
			props.sessionId,
			conversationId ?? "__no_conversation__",
			"all",
		),
		({ readClient }) => readClient.conversation(props.sessionId, conversationId ?? "", undefined, { turnLimit: 1, itemLimit: 40, actualTurns: true }),
		{ enabled: Boolean(conversationId) },
	);
	if (data?.status !== "ok") return <ReadOnlyFallback query={flowRun} />;
	if (data.graph_id !== props.graphId) {
		return (
			<div className="empty-panel">
				This AINode Graph target is not available.
			</div>
		);
	}
	if (!node) {
		return (
			<div className="page-stack">
				<ReadState query={flowRun} label="Conversation" />
				<div className="empty-panel">Node run is not available.</div>
			</div>
		);
	}
	const graphNode = data.graph.nodes.find(
		(item) => item.graph_node_id === props.graphNodeId,
	);
	const conversationData = conversation.displayData;
	const owningConversationId =
		conversationId &&
		conversationData?.status === "ok" &&
		conversationData.session_id === props.sessionId &&
		conversationData.conversation_id === conversationId &&
		conversationData.conversation.conversation_id === conversationId &&
		conversationData.conversation.status === "open"
			? conversationId
			: undefined;
	const confirmedGraphVersion =
		graphVersion.displayData?.status === "ok" &&
		graphVersion.displayData.graph_id === props.graphId &&
		graphVersion.displayData.graph_version_id === graphVersionId
			? graphVersion.displayData
			: undefined;
	const authoredNode = confirmedGraphVersion
		? confirmedGraphVersion.graph_payload.nodes.find(
				(item) => item.graph_node_id === props.graphNodeId,
			)
		: undefined;
	const initialTask =
		authoredNode?.kind === "AINode"
			? authoredNode.config.initial_prompt
			: undefined;
	// The node's room tells a plain-text wait apart from work: the NodeRun stays running either way.
	const room = conversationData?.status === "ok" && conversationData.room?.node_run_id === node.node_run_id
		? conversationData.room
		: undefined;
	const runtimeStatus = aiNodeTabFact(data, node, conversationData?.status === "ok" ? conversationData : undefined).status;
	const waitingLabel = room && room.state !== "working" ? roomStatusText(room) : undefined;
	const readOnlyExecution = isTerminalFlowRunStatus(data.flow_status) ||
		isTerminalNodeStatus(node.status);
	return (
		<div
			className="page-stack ai-node-harness-page"
			data-graph-id={props.graphId}
			data-graph-node-id={props.graphNodeId}
			data-separate-main-panel-tab="true"
			data-ai-node-internals-inline="false"
			data-flowrun-inline="false"
		>
			<ConversationHeader title={graphNode?.label ?? node.graph_node_id}
				qualifier={`${data.presentation ? `FlowRun ${data.presentation.run_index} · ` : ""}Attempt ${node.attempt}`}
				status={<span className={`state-chip ${statusClass(runtimeStatus)}`}>{waitingLabel ?? displayStatusText(runtimeStatus)}</span>}>
				<div className="ai-node-briefing">
					<AINodeTeammate sessionId={props.sessionId} node={graphNode} compact />
					<AgentModelBadge selection={conversationData?.status === "ok" ? conversationData.conversation.model_selection : undefined} readOnly={readOnlyExecution} />
					{authoredNode?.kind === "AINode" ? <AINodeContextProvenance contextMode={authoredNode.config.context_mode} origin={confirmedGraphVersion?.fork_captain_origin} /> : null}
				</div>
				{authoredNode?.kind === "AINode" ? <AINodeInitialTask prompt={initialTask} revision={confirmedGraphVersion?.revision_ordinal} /> : <ReadState query={graphVersion} label="initial task" />}
			</ConversationHeader>
			{conversationId ? (
				<ConversationPanel
					sessionId={props.sessionId}
					conversationId={conversationId}
					openTab={props.openTab}
					showComposer={false}
					showHeader={false}
					runtimeOperations={[
						...data.active_operations,
						...data.recent_operations,
					]}
				/>
			) : (
				<div className="empty-panel">
					No owning conversation is available yet.
				</div>
			)}
			{conversationId ? (
				<ConversationQueuePanel
					key={`queue:${conversationId}`}
					sessionId={props.sessionId}
					queueScope={`conversation:${conversationId}`}
					queuedInputs={conversationData?.status === "ok" ? conversationData.queued_inputs : []}
					representedInputs={conversationData?.status === "ok" ? conversationData.recent_turns.flatMap(turn => [...(turn.input_item ? [turn.input_item] : []), ...(turn.applied_inputs ?? []), ...turn.items]) : []}
					// ConversationPanel owns the deferred transcript and its display handoff.
					adoptableInputs={[]}
					requestedBy={aiNodeRequestedBy(node, owningConversationId)}
					readOnlyQueue={readOnlyExecution ? {
						inputs: conversationData?.status === "ok" ? conversationData.queued_inputs : [],
						hasMore: conversationData?.status === "ok" && conversationData.has_more_queued_inputs,
						refresh: () => { void conversation.refetch(); },
					} : undefined}
					canManage={Boolean(
						owningConversationId === conversationId && !readOnlyExecution,
					)}
				/>
			) : null}
			<AINodeHarnessControls
				sessionId={props.sessionId}
				flowStatus={data.flow_status}
				node={node}
				owningConversationId={owningConversationId}
				room={room}
				conversationTurns={conversationData?.status === "ok" ? conversationData.recent_turns : []}
				turnInterrupt={conversationData?.status === "ok" ? conversationData.turn_interrupt : undefined}
				openTab={props.openTab}
			/>
		</div>
	);
}

function AINodeContextProvenance(props: { contextMode: "fresh" | "fork_captain"; origin?: { captain_conversation_id: string; captain_turn_id: string; through_event_seq: number } }) {
	return <span className="ai-node-context" title={props.origin ? `Captain conversation ${props.origin.captain_conversation_id}, turn ${props.origin.captain_turn_id}, through event ${props.origin.through_event_seq}` : undefined}>
		<span className="muted">Context</span> {props.contextMode === "fresh" ? "Fresh" : props.origin ? "Fork Captain · at Graph creation" : "Fork Captain · source unavailable"}
	</span>;
}

function AINodeInitialTask(props: { prompt?: string; revision?: number }) {
	return <details className="ai-node-task">
		<summary>Initial task{props.revision !== undefined ? ` · Revision ${props.revision}` : " · Viewed revision"}</summary>
		{props.prompt ? <div className="ai-node-task-body"><MessageContent text={props.prompt} /></div> : <p className="muted">Initial prompt unavailable for this revision.</p>}
	</details>;
}

function AINodeHarnessControls(props: {
	sessionId: string;
	flowStatus: string;
	node: NodeRunSummaryDTO;
	owningConversationId?: string;
	/** This node's room, when its agent is in it: the box says where a message goes. */
	room?: ConversationRoomDTO;
	/** The owning Conversation's recent Turns; the interrupt button targets the running one. */
	conversationTurns?: readonly ConversationTurnSummaryDTO[];
	/** The owning Conversation's Interrupt answer from the server: what the button may do, and why not. */
	turnInterrupt?: ConversationPageDTO["turn_interrupt"];
	openTab: (tab: WebTab) => void;
}) {
	const status = props.node.status.toLowerCase();
	const requestedBy = aiNodeRequestedBy(
		props.node,
		props.owningConversationId,
	);
	const terminalOwner = isTerminalNodeStatus(status)
		? "AINode"
		: isTerminalFlowRunStatus(props.flowStatus)
			? "FlowRun"
			: undefined;
	const terminalStatus =
		terminalOwner === "AINode" ? status : props.flowStatus;
	if (terminalOwner) {
		return (
			<AINodeReadOnlyNotice
				label={`${terminalOwner} ${displayStatusText(terminalStatus)}`}
				description={`This terminal ${terminalOwner} is read-only and no longer accepts messages.`}
				status={terminalStatus}
			/>
		);
	}
	if (!props.owningConversationId) {
		return (
			<AINodeReadOnlyNotice
				label="AINode controls unavailable"
				description="This NodeRun does not have its exact open owning Conversation. Messages are read-only."
				status="waiting_conversation"
			/>
		);
	}
	return (
		<div className="page-stack ai-node-input-controls">
			<ConversationRoomNotice room={props.room} openTab={props.openTab} retry={{ sessionId: props.sessionId, conversationId: props.owningConversationId }} />
			<SessionExecutionNotice sessionId={props.sessionId} />
			<ConversationInputComposer
				key={`${props.sessionId}:${props.owningConversationId}:${props.node.node_run_id}`}
				sessionId={props.sessionId}
				target={{
					kind: "ainode",
					conversationId: props.owningConversationId,
					nodeRunId: props.node.node_run_id,
				}}
				requestedBy={requestedBy}
				placeholder={props.room ? roomComposerPlaceholder(props.room, false) : aiNodeComposerPlaceholder()}
				disabled={props.room?.state === "interrupting"}
				actionControls={<ConversationInterruptButton sessionId={props.sessionId} conversationId={props.owningConversationId}
					interrupt={props.turnInterrupt} turns={props.conversationTurns ?? []} requestedBy={{ actor_id: requestedBy.actor_id, conversation_id: props.owningConversationId }} />}
			/>
		</div>
	);
}

export function aiNodeRequestedBy(
	node: NodeRunSummaryDTO,
	conversationId: string | undefined,
): { actor_id: string; conversation_id?: string; turn_id?: string } {
	const actorId = node.ai_node_runtime?.actor_id;
	if (!actorId || actorId === "actor_captain") return { actor_id: "actor_captain" };
	return {
		actor_id: actorId,
		conversation_id: conversationId,
		turn_id:
			node.ai_node_runtime?.turn_id ?? node.ai_node_interaction?.turn_id,
	};
}

function AINodeReadOnlyNotice(props: {
	label: string;
	description: string;
	status: string;
}) {
	const succeeded = props.status.toLowerCase() === "succeeded";
	return (
		<div
			className={`composer ai-node-composer composer-complete ${statusClass(props.status)}`}
			role="status"
			aria-label={props.label}
		>
			{succeeded ? (
				<CircleCheck size={18} aria-hidden="true" />
			) : (
				<CircleStop size={18} aria-hidden="true" />
			)}
			<div>
				<strong>{props.label}</strong>
				<span>{props.description}</span>
			</div>
		</div>
	);
}
