import { IdentityAvatar } from "../identityAvatar";
import { RelativeTime } from "../components/relativeTime";
import { MessageCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useInterruptConversationCommand } from "../data/commandHooks";
import { commandErrorMessage } from "../data/commandErrors";
import type { BlockedAINodeDTO, ConversationRoomDTO } from "../../server";
import type { WebTab } from "../navigation/tab";

/** The node's own page, where the person answers inside the node's room. */
function aiNodeRoomTab(room: Pick<BlockedAINodeDTO, "graph_id" | "graph_node_id" | "graph_version_id" | "node_label" | "flow_run_id" | "node_run_id">): WebTab {
	return {
		id: `ai-node:${room.graph_id}:${room.graph_node_id}`, kind: "ai-node", title: room.node_label,
		graphId: room.graph_id, graphNodeId: room.graph_node_id, graphVersionId: room.graph_version_id,
		flowRunId: room.flow_run_id, nodeRunId: room.node_run_id,
	};
}

/**
 * The AINodes that wait for the person, one row each: parallel branches may
 * wait at the same time. The answer is given in the node's conversation.
 */
export function BlockedAINodeList(props: {
	items: readonly BlockedAINodeDTO[] | undefined;
	openTab: (tab: WebTab) => void;
}) {
	const items = props.items ?? [];
	if (items.length === 0) return null;
	return (
		<section className="blocked-ai-nodes" aria-label="AINodes needing attention">
			<div className="eyebrow">
				{items.length === 1 ? "1 AINode needs attention" : `${items.length} AINodes need attention`}
			</div>
			{items.map((item) => (
				<article key={item.node_run_id} className="blocked-ai-node" data-node-run-id={item.node_run_id} data-reason={item.reason}>
					<div className="blocked-ai-node-title">
						<strong>{item.node_label}</strong>
						{item.teammate_name ? <span className="muted"><IdentityAvatar teammateId={item.teammate_id} />{item.teammate_name}</span> : null}
						<span className="state-chip">{roomStatusText({ state: item.reason, waiting_reason: item.waiting_reason, interrupt_cleanup: item.interrupt_cleanup })}</span>
						{item.since ? <RelativeTime className="muted" value={item.since} /> : null}
					</div>
					{item.preview ? <p className="blocked-ai-node-preview">{item.preview}</p> : null}
					<button type="button" className="text-button" onClick={() => props.openTab(aiNodeRoomTab(item))}>
						<MessageCircle size={14} /> Open conversation
					</button>
				</article>
			))}
		</section>
	);
}

/** The Graph of a node's run with that node selected on the canvas. */
export function showNodeInGraphTab(room: Pick<ConversationRoomDTO, "graph_id" | "graph_version_id" | "flow_run_id" | "graph_node_id">): WebTab {
	return {
		id: `graph:${room.graph_id}`, kind: "graph", title: "Graph", graphId: room.graph_id, graphMode: "run",
		graphVersionId: room.graph_version_id, graphFlowRunId: room.flow_run_id,
		graphFocus: { kind: "node", id: room.graph_node_id },
	};
}

/** Above an agent's message box: the node room it is in, so the person knows where a message goes. */
export function ConversationRoomNotice(props: { room: ConversationRoomDTO | undefined; openTab: (tab: WebTab) => void; retry?: { sessionId: string; conversationId: string }; children?: ReactNode }) {
	const { room } = props;
	if (!room) return null;
	const state = roomStatusText(room);
	return (
		<div className="conversation-room-notice" role="status" data-room-state={room.state}>
			<span>In <strong>{room.node_label}</strong> · {state}</span>
			<button type="button" className="text-button" onClick={() => props.openTab(showNodeInGraphTab(room))}>Show in graph</button>
			{room.state === "interrupting" && room.interrupt_cleanup?.state === "blocked" && !room.interrupt_cleanup.error_codes.includes("interrupt_host_restarted") && props.retry
				? <RetryNodeInterrupt {...props.retry} cleanup={room.interrupt_cleanup} /> : null}
			{props.children}
		</div>
	);
}

/** Where a message typed into this agent's box goes right now. */
export function roomComposerPlaceholder(
	room: ConversationRoomDTO | undefined,
	busy: boolean,
	delegatedWorking = false,
): string {
	if (!room) {
		if (delegatedWorking) return "Guide this delegated task · it reads this before its next step";
		return busy ? "Message this Agent · queued while working" : "Message this Agent";
	}
	if (room.state === "interrupting") return "Wait for Interrupt to finish · your draft stays here";
	if (room.state === "working") return `Guide ${room.node_label} · it reads this before its next step`;
	if (room.state === "questionnaire") return `Write to ${room.node_label} instead of answering the questionnaire`;
	return `Reply to ${room.node_label}`;
}

const CLEANUP_REASONS: Record<string, string> = {
	interrupt_tool_cleanup_pending: "foreground work is still ending",
	interrupt_child_owner_unavailable: "the host cannot confirm that a sub-agent ended",
	interrupt_tool_owner_unavailable: "the host cannot confirm that foreground work ended",
	interrupt_tool_cleanup_failed: "foreground work could not finish ending",
	interrupt_shell_cleanup_failed: "a foreground command could not be stopped",
	interrupt_shell_confirmation_pending: "a command stopped, but its confirmation could not be saved",
	interrupt_shell_owner_unavailable: "the host cannot confirm that a command ended",
	interrupt_mcp_cleanup_unavailable: "the host cannot confirm that an external tool ended",
	interrupt_mcp_cleanup_failed: "an external tool could not finish ending",
	interrupt_observation_write_failed: "the cleanup result could not be saved",
	interrupt_host_restarted: "the host restarted before cleanup was confirmed; Continue acknowledges the unknown outcome",
};
export function roomStatusText(room: Pick<ConversationRoomDTO, "state" | "waiting_reason" | "interrupt_cleanup">): string {
	if (room.state === "interrupting" && room.interrupt_cleanup?.error_codes.includes("interrupt_host_restarted"))
		return "Cleanup unconfirmed after restart · choose Continue to acknowledge the unknown outcome, then reply.";
	if (room.state === "interrupting") return room.interrupt_cleanup?.state === "blocked"
		? `Interrupt could not finish · ${room.interrupt_cleanup.error_codes.map(code => CLEANUP_REASONS[code] ?? "cleanup is unconfirmed").join("; ")}. Retry, or Stop FlowRun.` : "Interrupting…";
	if (room.state === "waiting_reply" && room.waiting_reason === "user_interrupt") return "Interrupted · waiting for your reply";
	return room.state === "working" ? "Working" : room.state === "questionnaire" ? "Waiting for your answer" : "Waiting for your reply";
}
function RetryNodeInterrupt(props: { sessionId: string; conversationId: string; cleanup: NonNullable<ConversationRoomDTO["interrupt_cleanup"]> }) {
	const mutation = useInterruptConversationCommand();
	const [error, setError] = useState<string>();
	const retry = async () => {
		setError(undefined);
		try { await mutation.mutateAsync({ sessionId: props.sessionId, conversationId: props.conversationId,
			clientCommandId: props.cleanup.client_command_id, expectedTurnId: props.cleanup.old_turn_id, requestedBy: { actor_id: "actor_captain" } }); }
		catch (caught) { setError(commandErrorMessage(caught)); }
	};
	return <><button type="button" className="text-button" disabled={mutation.isPending} onClick={() => void retry()}>Retry Interrupt</button>
		{error ? <span role="alert">{error}</span> : null}</>;
}
