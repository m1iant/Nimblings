import type { ConversationPageDTO, ConversationTurnSummaryDTO } from "../../server";
import { roomStatusText } from "../graphs/blockedAINodes";
import { isActiveTurn } from "./conversationStatus";
import { turnDisplayStatus } from "../flowRuns/runStatus";
import { displayStatusText } from "../components/statusText";

type Delegation = NonNullable<ConversationTurnSummaryDTO["delegation"]>;

export function delegationSourceName(parent: Delegation, teammates: ReadonlyMap<string, string>): string {
	const teammate = parent.parent_teammate_id ? teammates.get(parent.parent_teammate_id) : undefined;
	if (parent.parent_node?.node_label) return teammate ? `${parent.parent_node.node_label} (${teammate})` : parent.parent_node.node_label;
	return teammate ?? (parent.parent_actor_kind === "captain" ? "Captain" : parent.parent_label);
}

function nodeSource(node: NonNullable<ConversationTurnSummaryDTO["node_ref"]>): string {
	return `AINode · ${node.graph_name ? `${node.graph_name} / ` : ""}${node.node_label}`;
}

/** Live occupancy owns the heading and queue; a retained historical window never does. */
export function currentConversationWork(page: ConversationPageDTO, teammates: ReadonlyMap<string, string>, sessionPaused = false): { source?: string; status: string } {
	if (page.conversation.status === "closed") return { status: "Closed" };
	const active = [...page.recent_turns].reverse().filter(turn => isActiveTurn(turn.status));
	const turn = active.find(turn => turn.status !== "queued") ?? active[0];
	const room = page.room;
	let source: string | undefined;
	if (turn?.delegation) {
		const parent = turn.delegation;
		source = `Task from ${delegationSourceName(parent, teammates)}${parent.mode ? ` · ${parent.mode}` : ""}`;
	} else if (room) {
		const ref = [...page.recent_turns].reverse().find(turn => turn.node_run_id === room.node_run_id)?.node_ref;
		source = nodeSource({ ...ref, flow_run_id: room.flow_run_id, graph_node_id: room.graph_node_id, node_label: room.node_label });
	} else if (turn) source = turn.node_ref ? nodeSource(turn.node_ref) : "Conversation";
	const isCaptain = page.conversation.owner.kind === "actor" && page.conversation.owner.actor_kind === "captain";
	const turnState = turn ? displayStatusText(turnDisplayStatus(turn), { isCaptain }) : "Idle";
	const status = room && room.state !== "working" ? roomStatusText(room)
		: sessionPaused && turn ? `Session paused · Turn ${turnState.toLowerCase()}` : room && !turn ? "Working" : turnState;
	return { source, status };
}
