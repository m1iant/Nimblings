import { useContext, useRef } from "react";
import type { ConversationTurnSummaryDTO } from "../../server";
import { useLiveModelActivity } from "../data/liveModelActivity";
import { useLiveModelTextSnapshot } from "../data/liveModelText";



import "../components/timeFormat"; // keeps module and stylesheet load order (file split)
import "../components/statusText"; // keeps module and stylesheet load order (file split)
import "../flowRuns/runStatus"; // keeps module and stylesheet load order (file split)
import { useOnlineStatus } from "../data/readQuery";
import { type LiveStatus } from "../data/liveConnection";
import { useTickingNow } from "../components/useNow";
import { ConversationActivityContext } from "./conversationActivityContext";
import { conversationTurnActivityPresentation } from "./conversationTurnActivityText";
import { type HeldThinking } from "./conversationActivityTypes";
import { heldThinkingPresentation } from "../components/thinkingSummary";
import { isTerminalConversationTurn } from "./conversationStatus";

/** The Turn owns progress; streamed text and individual ModelCalls do not. */
export function ConversationTurnActivity(props: {
	sessionId: string;
	turn: ConversationTurnSummaryDTO;
	readStateUncertain?: boolean;
}) {
	const connection = useContext(ConversationActivityContext);
	const { live, sessionStatus } = connection;
	const online = useOnlineStatus();
	const activity = useLiveModelActivity(
		props.sessionId,
		props.turn.active_model_call_id ?? "",
	);
	const text = useLiveModelTextSnapshot(
		props.sessionId,
		props.turn.active_model_call_id ?? "",
	);
	const now = useTickingNow(500, !isTerminalConversationTurn(props.turn.status));
	const uncertain =
		props.readStateUncertain ||
		connection.readStateUncertain ||
		!online ||
		!["Live", "Refreshing"].includes(live);
	const current = conversationTurnActivityPresentation({
		turn: props.turn,
		live,
		sessionStatus,
		uncertain: Boolean(uncertain),
		text,
		selectedToolId: activity?.tool_id,
		selectedToolAt: activity?.sent_at,
		now,
	});
	const held = useRef<HeldThinking>(undefined);
	if (current?.summary) held.current = { turn_id: props.turn.turn_id, model_call_id: props.turn.active_model_call_id, summary: current.summary, last_shown_at: now, summary_sent_at: text.lastReasoningDeltaSentAt };
	const lingering = heldThinkingPresentation({ held: held.current, current, turn: props.turn, uncertain: Boolean(uncertain), sessionStatus, now,
		lastVisibleTextSentAt: text.lastVisibleDeltaSentAt, selectedToolSentAt: activity?.sent_at ? Date.parse(activity.sent_at) : undefined });
	// A brief reconnect or refresh only hides it; another Turn drops it.
	if (held.current && held.current.turn_id !== props.turn.turn_id) held.current = undefined;
	const presentation = lingering ?? current;
	if (!presentation) return null;
	return (
		<article
			className="message-row conversation-turn conversation-lifecycle conversation-working"
			role="status"
			aria-live="polite"
			data-testid="turn-activity"
			data-turn-id={props.turn.turn_id}
			data-turn-status={props.turn.status}
			data-thinking={presentation.kind === "thinking" ? lingering ? "held" : "true" : undefined}
		>
			<div className="message-bubble working-bubble">
				{presentation.animated ? (
					<span className="working-dots" aria-hidden="true">
						<i />
						<i />
						<i />
					</span>
				) : null}
				<span className="turn-activity-text">
					<span>
						{presentation.label}
						{presentation.detail ? (
							<span className="turn-activity-detail">
								{" "}
								· {presentation.detail}
							</span>
						) : null}
					</span>
					{presentation.summary ? <span className="turn-activity-summary" data-testid="thinking-summary">
						{presentation.summary.title ? <strong className="turn-activity-summary-title">{presentation.summary.title}</strong> : null}
						{presentation.summary.title && presentation.summary.text ? " · " : null}
						{presentation.summary.text}
					</span> : null}
				</span>
			</div>
		</article>
	);
}
