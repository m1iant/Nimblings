import { openReopenItemCount, ReopenReportEntryView, useReopenReports } from "./reopenReport";
import { ReadState } from "../data/pageReadState";
import { SessionStopButtons, SessionStopStatus } from "./sessionStopControls";
import { inputStateKey } from "../conversations/input/conversationInputProvider";
import { Pause, Play } from "lucide-react";
import type { SessionPageDTO } from "../../server";
import { createClientCommandId } from "../data/commandClient";
import {
	InputActionFeedback,
	useConversationInputAction,
} from "../conversations/input/conversationInputAction";
import { prepareSessionExecutionControl } from "../conversations/input/conversationInputTransport";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import "../conversation-input-controls.css";
import "../ui-attention.css";

export function useSessionExecutionState(sessionId: string) {
	const query = useReadQuery(qk.session(sessionId), ({ readClient }) =>
		readClient.sessionPage(sessionId),
	);
	return query.displayData?.status === "ok"
		? query.displayData.execution_control
		: undefined;
}

/** Fixed Session shell controls, shared by every page. */
export function SessionExecutionControl(props: {
	onOpenReopenReport?: () => void;
	sessionId: string;
	session?: SessionPageDTO;
}) {
	const state = props.session?.execution_control;
	return (
		<section className="session-execution-control" aria-label="Session execution">
			<div className="input-control-row">
				<span className="session-state" data-status={state?.status ?? "unknown"}>
					<span className="session-state-mark" aria-hidden="true" />
					{state ? state.status === "running" ? "Session active" : `Session ${state.status}` : "Session state unavailable"}
				</span>
				<SessionExecutionAction sessionId={props.sessionId} state={state} />
				<SessionStopButtons sessionId={props.sessionId} session={props.session} />
			</div>
			{state && state.status !== "running" ? <p className="muted session-paused-note" title="New execution waits. You can still add and edit queued inputs. Stop and Kill keep the Session paused.">New work waits until you continue.</p> : null}
			{props.session && props.onOpenReopenReport
				? <SessionAttention sessionId={props.sessionId} session={props.session} onOpenReopenReport={props.onOpenReopenReport} />
				: <SessionStopStatus sessionId={props.sessionId} session={props.session} />}
		</section>
	);
}

function SessionAttention(props: { sessionId: string; session: SessionPageDTO; onOpenReopenReport: () => void }) {
	const query = useReopenReports(props.sessionId);
	const reports = query.displayData?.status === "ok" ? query.displayData.reports : [];
	const entry = <ReopenReportEntryView compact reports={reports} onOpen={props.onOpenReopenReport} />;
	const hasOpenItems = openReopenItemCount(reports) > 0;
	return <>
		<ReadState query={query} label="reopen report" />
		<SessionStopStatus sessionId={props.sessionId} session={props.session} reopenEntry={hasOpenItems ? entry : undefined} />
		{!hasOpenItems ? entry : null}
	</>;
}

function SessionExecutionAction(props: {
	sessionId: string;
	state?: SessionPageDTO["execution_control"];
	compact?: boolean;
}) {
	const action = useConversationInputAction(inputStateKey(props.sessionId, "session-control"));
	const state = props.state;
	const run = () => {
		if (!state || action.locked) return;
		action.run(() =>
			prepareSessionExecutionControl(
				{
					sessionId: props.sessionId,
					clientCommandId: createClientCommandId(),
					requestedBy: { actor_id: "actor_captain" },
				},
				{
					action: state.status === "running" ? "pause" : "continue",
					expectedControlSequence: state.control_sequence,
				},
			),
		);
	};
	const isRunning = state?.status === "running";
	const actionLabel = isRunning ? "Pause Session" : "Continue Session";
	const actionTooltip = !state
		? "Session state unavailable"
		: isRunning
			? "Pause Session — Hold new execution while keeping queued inputs editable."
			: "Continue Session — Resume Session execution.";
	return <div className={props.compact ? "session-execution-compact" : "session-execution-action"}>
			<button
					type="button"
					className="text-button session-control-icon-btn"
					onClick={run}
					disabled={!state || action.locked}
					title={actionTooltip}
					aria-label={actionLabel}
				>
					{isRunning ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
					<span className="sr-only">{actionLabel}</span>
				</button>
			{/* "Session paused/active" beside it is the confirmation; only a failure needs words here. */}
			<InputActionFeedback action={action} errorsOnly />
		</div>;
}

export function SessionExecutionNotice(props: { sessionId: string }) {
	const state = useSessionExecutionState(props.sessionId);
	return state && state.status !== "running" ? (
		<p className="session-execution-notice" role="status">
			Session {state.status}. Use Continue Session to allow execution.
		</p>
	) : null;
}
