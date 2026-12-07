import { RotateCcw } from "lucide-react";
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ConversationPageDTO } from "../../server";
import { commandErrorMessage } from "../data/commandErrors";
import { useAbandonInterruptedTurnCommand, useControlCaptainTurnCommand, useResumeAgentTurnCommand } from "../data/commandHooks";

/**
 * Resolve an interrupted reply using the storage recovery fact: Captain's, or with `kind="agent"` a Teammate's own
 * direct chat reply, which goes to the Teammate's route. Stopping a reply is the Interrupt button there
 * (`ConversationInterruptButton`); the Session shell no longer carries a Captain Stop.
 */
export function CaptainTurnControls(props: {
	sessionId: string;
	conversation: ConversationPageDTO;
	actorId: string;
	compact?: boolean;
	kind?: "captain" | "agent";
}) {
	const pending = props.conversation.pending_resume;
	const turnId = pending?.source_turn_id;
	const queuedBehind = turnId ? props.conversation.queued_behind_resume_count ?? 0 : 0;
	const captainControl = useControlCaptainTurnCommand();
	const agentResume = useResumeAgentTurnCommand();
	const abandon = useAbandonInterruptedTurnCommand();
	const client = useQueryClient();
	const sending = useRef(false);
	const control = props.kind === "agent" ? agentResume : captainControl;
	const [error, setError] = useState<string | null>(null);
	if (!turnId || !pending) return null;
	const busy = control.isPending || abandon.isPending;
	const run = async (action: "resume" | "abandon") => {
		if (sending.current || busy || (action === "resume" ? !pending.can_resume : !pending.can_abandon)) return;
		sending.current = true;
		setError(null);
		try {
			const target = captainTurnControlCommandTarget(
				{
					sessionId: props.sessionId,
					conversationId: props.conversation.conversation_id,
					turnId,
					actorId: props.actorId,
				},
				"resume",
			);
			if (action === "abandon") {
				await abandon.mutateAsync({ sessionId: target.sessionId, conversationId: target.conversationId, turnId: target.turnId, expectedRetryableEventSeq: pending.retryable_event_seq, requestedBy: target.requestedBy });
			} else if (props.kind === "agent") {
				await agentResume.mutateAsync({ sessionId: target.sessionId, conversationId: target.conversationId, turnId: target.turnId, requestedBy: target.requestedBy });
			} else {
				await captainControl.mutateAsync(target);
			}
		} catch (caught) {
			setError(commandErrorMessage(caught));
		} finally {
			try {
				if (action === "resume") await client.invalidateQueries({ queryKey: ["read", props.sessionId] });
			} finally { sending.current = false; }
		}
	};
	return (
		<span
			className={`captain-turn-controls captain-resume-control${props.compact ? " compact" : ""}`}
			data-turn-id={turnId}
			data-resume-route={props.kind === "agent" ? "agent-turns" : "captain-turns"}
		>
			<span className="captain-resume-actions">
			<button
				type="button"
				className="text-button"
				disabled={busy || !pending.can_resume}
				data-control-action="resume"
				title="Run this interrupted reply again, keeping its recorded history."
				onClick={() => void run("resume")}
			>
				<RotateCcw size={14} /> Resume
			</button>
			<button type="button" className="text-button" data-control-action="abandon" disabled={busy || !pending.can_abandon} onClick={() => void run("abandon")}>Abandon</button>
			</span>
			{pending.had_work ? <span className="captain-recovery-note" role="status">{pending.exit_kind === "closed" ? "Previous host closed normally. " : pending.exit_kind === "lost" ? "Previous host was lost. " : ""}This reply was interrupted while work was in progress. Resuming it may be risky.</span> : null}
			<span className="captain-recovery-note">If the model never answered this message, it won't see it in later requests. Work it already did stays in the history. Nothing is deleted from this page. After you abandon it, you can't resume it.</span>
			{props.conversation.reopen_state && !props.conversation.reopen_state.queue_held && props.conversation.reopen_state.pending_ordinary_count > 0 ? <span className="captain-recovery-note" role="status">Queue released. This conversation still needs Resume or Abandon before it continues.</span> : null}
			{pending.blockers.length ? <ul className="captain-recovery-blockers">{pending.blockers.map((blocker, index) => <li key={`${blocker.action}:${blocker.code}:${index}`}>{blocker.message}</li>)}</ul> : null}
			{queuedBehind > 0 ? (
				<span className="captain-resume-queued" data-queued-behind-resume={queuedBehind}>
					{" "}{queuedBehind === 1 ? "1 message or notice is queued behind it." : `${queuedBehind} messages and notices are queued behind it.`}
				</span>
			) : null}
			{error ? (
				<span className="command-error inline-error" role="alert">{error}</span>
			) : null}
		</span>
	);
}

export type CaptainTurnControlAction = "pause" | "continue" | "resume";

export function captainTurnControlCommandTarget(
	target: {
		sessionId: string;
		conversationId: string;
		turnId: string;
		actorId: string;
	},
	action: CaptainTurnControlAction,
) {
	return {
		sessionId: target.sessionId,
		conversationId: target.conversationId,
		turnId: target.turnId,
		action,
		requestedBy: {
			actor_id: target.actorId,
			conversation_id: target.conversationId,
		},
	};
}

