import type { ConversationItemDTO, ConversationTurnSummaryDTO } from "../../server";
import { assistantTextMatchesItems } from "../../core";
import { useTheme } from "../components/theme";
import { notebookRelativeTime } from "../operations/notebookToolLabel";
import { fullTimeText, RelativeTime, useSharedClock } from "../components/relativeTime";
import { ConversationTurnActivity } from "./conversationTurnActivity";
import { isTerminalConversationTurn } from "./conversationStatus";
import { MessageContent } from "../components/messageMarkdown";
import { type WebTab } from "../navigation/tab";
import { openFlowRunOutputTab } from "../navigation/openTab";
import { formatDateTime } from "../components/timeFormat";
import { displayStatusText } from "../components/statusText";


export function ConversationTurnFailureRow(props: {
	metadataInParent?: boolean;
	turn: ConversationTurnSummaryDTO;
	/** A repair attempt of the same node follows this Guard rejection. */
	repairFollows?: boolean;
}) {
	if (!isExceptionalTerminalStatus(props.turn.status)) return null;
	const guardKind = props.turn.failure?.category === "output_guard" ? "output guard" : props.turn.failure?.category === "input_guard" ? "input guard" : undefined;
	if (props.repairFollows && guardKind) {
		// Not a failure of the node: its Guard sent the work back and the next attempt below repairs it.
		return (
			<article className="message-row conversation-turn conversation-failure conversation-guard-rejected" role="status"
				data-turn-id={props.turn.turn_id} data-turn-status={props.turn.status}>
				<div className="message-bubble">
					<strong>Rejected by its {guardKind}</strong>
					<span>{props.turn.failure?.message} A repair attempt follows.</span>
				</div>
			</article>
		);
	}
	const status = displayStatusText(props.turn.status);
	const notice = props.turn.status === "failed" ? props.turn.failure : undefined;
	const message = notice?.message ?? (props.turn.status === "cancelled"
		? "This request was stopped."
		: props.turn.status === "interrupted"
			? "This request was interrupted before completion."
			: "This request could not be completed.");
	const recoveryHint = notice?.recovery_hint ?? (props.turn.status === "failed"
		? "Review any work already recorded before trying again."
		: "Review any work already recorded before continuing.");
	return (
		<article
			className="message-row conversation-turn conversation-failure"
			role="status"
			data-turn-id={props.turn.turn_id}
			data-turn-status={props.turn.status}
		>
			<div className="message-bubble">
				{props.metadataInParent ? null : <strong>Turn {status}</strong>}
				<span>{message} {recoveryHint}</span>
			</div>
		</article>
	);
}

export function ConversationTurnLifecycleRow(props: {
	metadataInParent?: boolean;
	sessionId: string;
	turn: ConversationTurnSummaryDTO;
	readStateUncertain?: boolean;
	openTab?: (tab: WebTab) => void;
	repairFollows?: boolean;
}) {
	if (!isTerminalConversationTurn(props.turn.status)) {
		return <ConversationTurnActivity {...props} />;
	}
	const endedAt = conversationTurnEndTime(props.turn);
	return <>
		<ConversationTurnTerminalContent {...props} />
		{endedAt && !props.metadataInParent ? (
			<div className="conversation-turn-ended" data-turn-id={props.turn.turn_id}>
				<ConversationTurnEndTime endedAt={endedAt} />
			</div>
		) : null}
	</>;
}

function ConversationTurnEndTime(props: { endedAt: string }) {
	const notebook = useTheme().theme === "notebook";
	const title = `Turn ended (${fullTimeText(props.endedAt)})`;
	if (!notebook) return <RelativeTime value={props.endedAt} title="Turn ended" />;
	return <NotebookRelativeTime value={props.endedAt} title={title} />;
}

/** Notebook's margin time: the same short time as everywhere, `Yesterday` on its own line over the clock. */
function NotebookRelativeTime(props: { value: string; title: string }) {
	const now = useSharedClock();
	const relative = notebookRelativeTime(props.value, now);
	if (!relative) return <time dateTime={props.value} title={props.title}>{formatDateTime(props.value)}</time>;
	return <time dateTime={props.value} title={props.title} className="notebook-time">
		{relative.day ? <span className="notebook-time-day">{relative.day}</span> : null}
		<span className="notebook-time-clock">{relative.time}</span>
	</time>;
}

export function conversationTurnEndTime(turn: ConversationTurnSummaryDTO): string | undefined {
	return isTerminalConversationTurn(turn.status) && turn.terminal_at && Number.isFinite(Date.parse(turn.terminal_at))
		? turn.terminal_at : undefined;
}

function ConversationTurnTerminalContent(props: {
	metadataInParent?: boolean;
	turn: ConversationTurnSummaryDTO;
	openTab?: (tab: WebTab) => void;
	repairFollows?: boolean;
}) {
	if (isExceptionalTerminalStatus(props.turn.status)) {
		return <ConversationTurnFailureRow turn={props.turn} repairFollows={props.repairFollows} metadataInParent={props.metadataInParent} />;
	}
	const finalResult = completedTurnFinalResult(props.turn);
	if (finalResult) {
		return (
			<ConversationFinalResultRow
				text={finalResult.text}
				turnId={props.turn.turn_id}
				omittedChars={finalResult.omittedChars}
				fullOutputTab={props.turn.final_result_ref ? openFlowRunOutputTab({
					flowRunId: props.turn.final_result_ref.flow_run_id,
					nodeResultId: props.turn.final_result_ref.node_result_id,
					title: "AINode result · Output",
				}) : undefined}
				openTab={props.openTab}
			/>
		);
	}
	if (props.metadataInParent || !showLifecycleBoundary(props.turn)) return null;
	return (
		<article
			className="message-row conversation-turn conversation-lifecycle"
			role="status"
			data-turn-id={props.turn.turn_id}
			data-turn-status={props.turn.status}
		>
			<div className="message-bubble working-bubble">
				<span>{displayStatusText(props.turn.status, { isCaptain: props.turn.actor.kind === "actor" && props.turn.actor.actor_kind === "captain" })}</span>
			</div>
		</article>
	);
}

/** The published NodeResult of a completed node-owned Turn. The server sets
 * `final_result_preview` only on the Turn that owns the result. */
export function ConversationFinalResultRow(props: {
	text: string;
	turnId?: string;
	omittedChars?: number;
	/** The whole result in its own tab; offered when this preview omits part of it. */
	fullOutputTab?: WebTab;
	openTab?: (tab: WebTab) => void;
}) {
	const { fullOutputTab, openTab } = props;
	return (
		<article
			className="message-row conversation-turn assistant conversation-final-result"
			aria-label="AINode result"
			data-testid="ai-node-final-result"
			data-turn-id={props.turnId}
		>
			<div className="message-bubble">
				<MessageContent text={props.text} />
				{props.omittedChars ? (
					<p className="muted" role="note" data-testid="ai-node-result-omission">
						Result preview · {props.omittedChars} characters omitted.{" "}
						{fullOutputTab && openTab ? (
							<button type="button" className="text-button" onClick={() => openTab(fullOutputTab)}>Open full output</button>
						) : null}
					</p>
				) : null}
			</div>
		</article>
	);
}

export function visibleConversationFinalResult(
	resultText: string | undefined,
	items: readonly ConversationItemDTO[],
): string | undefined {
	const normalized = resultText?.trim();
	if (!normalized) return undefined;
	const alreadyVisible = items.some((item) => {
		if (item.item_kind !== "assistant_output" || item.body.kind !== "text") {
			return false;
		}
		return !item.body.truncated && assistantTextMatchesItems(item.body.text, normalized);
	});
	return alreadyVisible ? undefined : normalized;
}

export function showLifecycleBoundary(turn: ConversationTurnSummaryDTO): boolean {
	if (turn.status !== "completed") return true;
	if (completedTurnFinalResult(turn)) return true;
	return !turn.items.some((item) => item.item_kind === "assistant_output");
}

/** The final result a completed Turn still needs to show: its published
 * NodeResult text unless an assistant Item already carries the same text. */
function completedTurnFinalResult(
	turn: ConversationTurnSummaryDTO,
): { text: string; omittedChars: number } | undefined {
	if (turn.status !== "completed" || !turn.final_result_preview) return undefined;
	const text = visibleConversationFinalResult(
		turn.final_result_preview.text,
		turn.items,
	);
	if (text === undefined) return undefined;
	return { text, omittedChars: turn.final_result_preview.omitted_chars };
}

function isExceptionalTerminalStatus(status: string): boolean {
	return ["failed", "cancelled", "interrupted"].includes(status);
}
