import type { ConversationPageDTO, ElementTreeNodeDTO, FlowRunPageDTO, NodeRunSummaryDTO } from "../../server";
import type { WebTab } from "./tab";
import { nodeRunDisplayStatus, turnDisplayStatus } from "../flowRuns/runStatus";
import { isTerminalMarkerStatus } from "../components/statusMarker";

/** A visit can contain several Turns. Never borrow a newer visit's room or Turn. */
export function aiNodeTabFact(flowRun: FlowRunPageDTO, node: NodeRunSummaryDTO, conversation?: ConversationPageDTO) {
	const conversationId = node.ai_node_runtime?.conversation_id ?? node.ai_node_interaction?.conversation_id;
	const currentTurnId = node.ai_node_runtime?.turn_id ?? node.ai_node_interaction?.turn_id;
	const exact = conversation?.session_id === flowRun.session_id && conversation.conversation_id === conversationId ? conversation : undefined;
	const turns = exact?.recent_turns.filter(turn => turn.node_run_id === node.node_run_id) ?? [];
	const turn = currentTurnId ? turns.find(turn => turn.turn_id === currentTurnId) : [...turns].sort((a, b) => b.turn_ordinal - a.turn_ordinal)[0];
	const terminalStatus = isTerminalMarkerStatus(node.status) ? node.status : isTerminalMarkerStatus(flowRun.flow_status) ? flowRun.flow_status : undefined;
	const terminal = Boolean(terminalStatus);
	const blocked = !terminal ? flowRun.presentation?.blocked_ai_nodes?.find(room => room.node_run_id === node.node_run_id && room.flow_run_id === flowRun.flow_run_id) : undefined;
	const room = !terminal && exact?.room?.node_run_id === node.node_run_id && exact.room.flow_run_id === flowRun.flow_run_id ? exact.room : undefined;
	const interrupting = blocked?.reason === "interrupting" || room?.state === "interrupting";
 const waiting = !interrupting && Boolean(blocked || room?.state === "questionnaire" || room?.state === "waiting_reply" || node.ai_node_interaction?.state === "waiting_interaction");
	// Started and unfinished work shows as running through tool calls, spawned Agents, FlowRuns and the
	// `ready` between them; only waiting for the user shows as waiting.
	const turnStatus = turn === undefined ? undefined : turnDisplayStatus(turn);
	return {
		status: terminalStatus ?? (interrupting ? "waiting_tool" : waiting ? "waiting_input" : turnStatus && !isTerminalMarkerStatus(turnStatus) ? turnStatus : nodeRunDisplayStatus(node)),
		workKey: `${node.node_run_id}:${currentTurnId ?? turn?.turn_id ?? ""}${blocked ? `:${blocked.since}` : ""}`,
	};
}

/** Spawned actors are intentionally absent from sidebar items, but their exact
 * latest Turn still identifies new work in an open Tab. */
export function tabTreeWorkKey(tab: WebTab, roots: readonly ElementTreeNodeDTO[]): string | undefined {
	const nodes: ElementTreeNodeDTO[] = [];
	const visit = (node: ElementTreeNodeDTO) => { nodes.push(node); node.children?.forEach(visit); };
	roots.forEach(visit);
	if (tab.kind === "agent" && tab.conversationTurnId) return tab.conversationTurnId;
	const node = tab.kind === "captain" ? nodes.find(node => node.kind === "captain_agent")
		: tab.kind === "teammate" ? nodes.find(node => node.kind === "teammate" && node.target_ref.kind === "teammate" && node.target_ref.teammate_id === tab.teammateId)
		: tab.kind === "agent" ? nodes.find(node => (node.kind === "actor" || node.kind === "nimbling") && node.page_ref?.target_ref.kind === "conversation" && node.page_ref.target_ref.conversation_id === tab.conversationId)
		: undefined;
	const ref = node?.related_refs?.find(ref => ref.kind === "conversation_turn");
	return ref?.kind === "conversation_turn" ? ref.turn_id : undefined;
}
