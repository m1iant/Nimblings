import { queueActionUnavailableText } from "./input/queueActionPresentation";
import { CirclePause } from "lucide-react";
import { useState } from "react";
import type { ConversationPageDTO, ConversationTurnSummaryDTO } from "../../server";
import { commandErrorMessage } from "../data/commandErrors";
import { useInterruptConversationCommand } from "../data/commandHooks";
import { qk } from "../data/queryKeys";
import { queryClient } from "../data/queryClient";

export function conversationInterruptUnavailableText(reason: string): string {
	return queueActionUnavailableText(reason);
}

/**
 * What a Captain or direct chat Interrupt does (the stored effect is the Turn-only stop, `this_turn_only` in
 * `execution-scope-stop.ts`): the Turn and what it waits for in the foreground end (a foreground command, a foreground Agent, a
 * graph.run call). A Flow is never part of a Turn's scope, so a Flow that graph.run started keeps running; only the wait for it
 * ends. Everything the Turn started in the background keeps running.
 */
export const INTERRUPT_REPLY_HINT =
	"Stops this reply and what it is waiting for in the foreground. Background commands, background agents, reminders and FlowRuns keep running. The conversation stays open.";

/**
 * "Interrupt conversation" sits beside Send (Captain, a Teammate's direct chat, a node room) and only touches this Conversation: an
 * AINode Turn ends while its node stays open and waits for a reply after cleanup; a Captain or direct chat reply stops.
 * Whether it can be pressed is the server's answer (`turn_interrupt`, the same rule the command applies): a foreground round that
 * belongs to its caller, a node of a paused Session and a cleanup still under way are greyed out with the reason. When nothing
 * is replying (or an older server gave no answer) there is nothing to interrupt and no button, on every page.
 */
export function ConversationInterruptButton(props: {
	sessionId: string;
	conversationId: string;
	interrupt: ConversationPageDTO["turn_interrupt"];
	capability?: { available: true } | { available: false; reason: string };
	/** Only used to word the tooltip for a node task that stays open. */
	turns?: readonly ConversationTurnSummaryDTO[];
	requestedBy?: { actor_id: string; conversation_id?: string };
}) {
	const interrupt = useInterruptConversationCommand();
	const [error, setError] = useState<string | null>(null);
	const state = props.capability?.available === false ? props.capability : props.interrupt;
	if (!state || (!state.available && state.reason === "interrupt_turn_unavailable")) return null;
	const target = state.available ? (props.turns ?? []).find((turn) => turn.turn_id === state.expected_turn_id) : undefined;
	const inNode = Boolean(target?.node_run_id);
	const run = async () => {
		if (!state.available) return;
		setError(null);
		try {
			await interrupt.mutateAsync({
				sessionId: props.sessionId,
				conversationId: props.conversationId,
				expectedTurnId: state.expected_turn_id,
				requestedBy: props.requestedBy,
			});
			await queryClient.invalidateQueries({ queryKey: qk.conversation(props.sessionId, props.conversationId).slice(0, 4) });
			if (target?.node_ref) {
				await queryClient.invalidateQueries({ queryKey: qk.flowRun(props.sessionId, target.node_ref.flow_run_id) });
			}
		} catch (caught) {
			setError(commandErrorMessage(caught));
		}
	};
	return (
		<span className="conversation-interrupt-control">
			<button
				type="button"
				className="text-button conversation-interrupt-button"
				disabled={!state.available || interrupt.isPending}
				onClick={() => void run()}
				{...(state.available ? { "data-interrupt-turn-id": state.expected_turn_id } : {})}
				title={
					!state.available
						? conversationInterruptUnavailableText(state.reason)
						: inNode
							? `Stops this reply and its foreground work. The task in ${target?.node_ref?.node_label ?? "this node"} stays open, waiting for your reply after cleanup. Other branches keep running.`
							: INTERRUPT_REPLY_HINT
				}
			>
				<CirclePause size={14} /> Interrupt
			</button>
			{/* Why it cannot be pressed is the button's tooltip and its accessible description, not a sentence beside Send. */}
			{state.available ? null : <span className="visually-hidden interrupt-unavailable-reason" data-testid="interrupt-unavailable-reason">{conversationInterruptUnavailableText(state.reason)}</span>}
			{error ? <span className="command-error inline-error" role="alert">{error}</span> : null}
		</span>
	);
}
