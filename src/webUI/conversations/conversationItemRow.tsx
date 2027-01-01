import { memo } from "react";
import { type ConversationItemDTO, type ConversationTurnSummaryDTO, type ConversationTurnRepairContextDTO } from "../../server";
import { inputSource } from "./input/conversationInputsNavigator";
import { ConversationUnlinkedToolCall } from "./conversationToolRequest";
import { type WebTab } from "../navigation/tab";
import { displayStatusText } from "../components/statusText";
import { ConversationAgentSpawnNoticeRow, ConversationNoticeDetails, ConversationRuntimeNoticeRow } from "./conversationRuntimeNoticeRow";
import { ConversationItemBody } from "./conversationItemBody";



/** A Guard-repair Turn opens with the server-authored repair prompt as its
 * `system` input Item. The card shows why the Guard rejected the value; the
 * prompt text itself stays available under "Show prompt". */
export function ConversationGuardRepairCard(props: {
	item: ConversationItemDTO;
	turn: ConversationTurnSummaryDTO;
	context: ConversationTurnRepairContextDTO;
}) {
	const context = props.context;
	const attempt =
		context.repair_attempt === undefined
			? undefined
			: context.max_repair_attempts === undefined
				? `repair ${context.repair_attempt}`
				: `repair ${context.repair_attempt} of ${context.max_repair_attempts}`;
	return (
		<article
			className="message-row conversation-turn tool conversation-guard-repair"
			data-item-id={props.item.item_id}
			data-item-kind={props.item.item_kind}
			data-producer-turn-id={props.item.producer_turn_id}
			data-turn-id={props.turn.turn_id}
			data-guard-id={context.guard_id}
		>
			<div className="message-bubble">
				<div className="eyebrow">Guard repair</div>
				<p className="guard-repair-headline">
					{context.target_label === context.source_label ? (
						<>
							<strong>{context.target_label}</strong> rejected its own output
						</>
					) : (
						<>
							<strong>{context.target_label}</strong> rejected the output from{" "}
							<strong>{context.source_label}</strong>
						</>
					)}
				</p>
				{context.reason ? (
					<p className="guard-repair-reason">{context.reason}</p>
				) : null}
				{context.expected !== undefined ? (
					<div className="guard-repair-value">
						<span>Expected</span>
						<code>{context.expected}</code>
					</div>
				) : null}
				{context.actual !== undefined ? (
					<div className="guard-repair-value">
						<span>Actual</span>
						<code>{context.actual}</code>
					</div>
				) : null}
				{attempt ? <p className="guard-repair-attempt muted">{attempt}</p> : null}
				<details className="guard-repair-prompt">
					<summary>Show prompt</summary>
					<div className="guard-repair-prompt-body">
						<ConversationItemBody item={props.item} />
					</div>
				</details>
			</div>
		</article>
	);
}



function ConversationItemRowView(props: {
	item: ConversationItemDTO;
	turn: ConversationTurnSummaryDTO;
	ownerActorName?: string;
	openTab?: (tab: WebTab) => void;
}) {
	if (props.item.runtime_notice?.kind === "agent_spawn_result") {
		return <ConversationAgentSpawnNoticeRow item={props.item} notice={props.item.runtime_notice} openTab={props.openTab} />;
	}
	if (props.item.runtime_notice?.kind === "session_stop_summary") {
		const notice = props.item.runtime_notice;
		return (
			<article
				className="message-row conversation-turn tool conversation-session-stop-summary"
				data-item-id={props.item.item_id}
				data-runtime-notice="session_stop_summary"
				data-stop-action-ids={notice.stop_action_ids.join(" ")}
				{...(notice.reminder ? { "data-reminder": "true" } : {})}
			>
				<div className="message-bubble">
					<div className="eyebrow">{notice.title}</div>
					<ConversationItemBody item={props.item} />
				</div>
			</article>
		);
	}
	if (props.item.runtime_notice?.kind === "runtime_notice") {
		const actor = props.turn.actor;
		const recipientLabel = actor?.kind === "actor" && actor.actor_kind === "captain" ? "Captain"
			: props.ownerActorName ?? (actor?.kind === "actor" && actor.actor_kind === "nimbling" ? "Nimbling" : "this conversation");
		return <ConversationRuntimeNoticeRow recipientLabel={recipientLabel} item={props.item} notice={props.item.runtime_notice} openTab={props.openTab} />;
	}
	if (props.item.runtime_notice?.kind === "flow_terminal") {
		const notice = props.item.runtime_notice;
		return (
			<article
				className="message-row conversation-turn tool conversation-flow-terminal"
				data-item-id={props.item.item_id}
				data-runtime-notice="flow_terminal"
				data-flow-run-id={notice.flow_run_id}
			>
				<div className="message-bubble">
					<div className="eyebrow">FlowRun {notice.status.replaceAll("_", " ")}</div>
					<ConversationNoticeDetails item={props.item} />
				</div>
			</article>
		);
	}
	if (props.item.compaction) return <ConversationCompactionRow item={props.item} compaction={props.item.compaction} />;
	if (props.item.item_kind === "tool_call" && !props.item.tool) {
		return <ConversationUnlinkedToolCall item={props.item} />;
	}
	if (
		props.turn.repair_context &&
		props.item.item_kind === "system" &&
		props.item.item_id === props.turn.input_item_id
	) {
		return (
			<ConversationGuardRepairCard
				item={props.item}
				turn={props.turn}
				context={props.turn.repair_context}
			/>
		);
	}
	if (props.item.reasoning) return null;
	const role = itemRole(props.item);
	const label = itemLabel(props.item);
	const steer = props.item.steer;
	const appliedGuide = role === "user" && props.item.conversation_id === props.turn.conversation_id &&
		steer?.status === "applied" && steer.target_turn_id === props.turn.turn_id && steer.application;
	const inlineImages = new Set(props.item.body.kind === "text"
		? props.item.body.parts?.flatMap((part) => part.type === "image" || part.type === "file" ? [part.artifact_id] : [])
		: []);
	const attachments = props.item.artifact_refs.filter((artifact) =>
		!inlineImages.has(artifact.artifact_id));
	return (
		<article
			className={`message-row conversation-turn ${role}${props.item.refusal ? " conversation-refusal" : ""}`}
			aria-label={`${role === "assistant" ? "Assistant" : role === "user" ? "User" : "Tool"} message`}
			data-item-id={props.item.item_id}
			data-item-kind={props.item.item_kind}
			data-message-phase={props.item.message_phase}
			data-refusal={props.item.refusal ? "true" : undefined}
			data-producer-turn-id={props.item.producer_turn_id}
			data-margin-label={role === "user" ? props.item.item_id === props.turn.input_item_id ? inputSource(props.turn, props.item).margin : "You" : undefined}
		>
			<div className="message-bubble">
				{appliedGuide ? <span className="conversation-guide-marker">Guide</span> : null}
				{role === "tool" ? <div className="eyebrow">{label}</div> : null}
				{props.item.refusal ? <div className="eyebrow conversation-refusal-eyebrow">Model declined to answer</div> : null}
				<ConversationItemBody item={props.item} />
				{attachments.length > 0 ? (
					<ul className="conversation-artifact-refs" aria-label="Attachments">
						{attachments.map((artifact) => (
							<li key={`${artifact.role}:${artifact.ordinal}:${artifact.artifact_id}`}>
								{artifact.role}: {artifact.artifact_id}
							</li>
						))}
					</ul>
				) : null}
			</div>
		</article>
	);
}

/**
 * Compaction is a step the runtime took, shown in place as one line: how large the history it summarised was
 * and how large the summary that replaces it is. The summary text itself stays internal.
 */
function ConversationCompactionRow(props: {
	item: ConversationItemDTO;
	compaction: NonNullable<ConversationItemDTO["compaction"]>;
}) {
	const { source_tokens: before, checkpoint_tokens: after, input_tokens: read } = props.compaction;
	const count = (tokens: number) => tokens.toLocaleString("en-US");
	const sizes = before === undefined ? `summary ~${count(after)} tokens` : `~${count(before)} → ~${count(after)} tokens`;
	const title = [
		"Earlier history was summarised here; later requests start from the summary.",
		before === undefined ? undefined : `About ${count(before)} tokens of history were replaced by a summary of about ${count(after)}.`,
		read === undefined ? undefined : `The summarising call read ${count(read)} tokens in all, instructions and tools included.`,
	].filter(Boolean).join(" ");
	return (
		<div
			className="conversation-compaction"
			role="note"
			data-item-id={props.item.item_id}
			data-item-kind={props.item.item_kind}
			title={title}
		>
			<span className="conversation-compaction-label">Context compacted</span>
			<span className="conversation-compaction-sizes">{sizes}</span>
		</div>
	);
}

function itemRole(item: ConversationItemDTO): "user" | "assistant" | "tool" {
	if (item.item_kind === "user_input") return "user";
	if (item.item_kind === "assistant_output") return "assistant";
	return "tool";
}

function itemLabel(item: ConversationItemDTO): string {
	switch (item.item_kind) {
		case "tool_call":
			return "Tool call";
		case "tool_result":
			return "Tool result";
		case "result_handoff":
			return "Agent result";
		case "system":
			return "System";
		default:
			return displayStatusText(item.item_kind);
	}
}

export const ConversationItemRow = memo(ConversationItemRowView);
