import type {
	CommandDetailDTO,
	CommandDetailReadDTO,
	MessageDetailDTO,
	MessageDetailReadDTO,
} from "../../server";
import { MessageContent } from "../components/messageMarkdown";
import { InterruptCleanupControl } from "../sessions/interruptCleanupControl";
import { OrderedInputContent } from "./input/orderedInputContent";
import { steerStatusText } from "./conversationSteerPanel";
import { statusClass } from "../components/statusClass";
import { formatDateTime } from "../components/timeFormat";
import { Detail } from "../components/detailItem";
import { ReadOnlyFallback, ReadState } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";

export function AcceptedMessagePanel(props: {
	sessionId: string;
	messageId: string;
	snapshotEventSeq?: number;
}) {
	const message = useReadQuery(
		qk.message(props.sessionId, props.messageId, props.snapshotEventSeq),
		({ signal, readClient }) =>
			readClient.message(props.sessionId, props.messageId, {
				signal,
				snapshotEventSeq: props.snapshotEventSeq,
			}),
		{ retry: false },
	);
	const data = message.displayData;
	if (data?.status === "not_found") {
		return <MissingDetail noun="Message" />;
	}
	if (data?.status === "stored_fact_error") {
		return <StoredFactFailure noun="Message" message={data.error.message} />;
	}
	if (data?.status === "invalid_request") {
		return <InvalidDetail noun="Message" message={data.error.message} />;
	}
	if (data?.status !== "ok") return <ReadOnlyFallback query={message} />;
	return (
		<>
			<ReadState query={message} label="Message" />
			<AcceptedMessageDetail data={data} />
		</>
	);
}

export function CommandDetailPanel(props: {
	sessionId: string;
	commandId: string;
	snapshotEventSeq?: number;
}) {
	const command = useReadQuery(
		qk.command(props.sessionId, props.commandId, props.snapshotEventSeq),
		({ signal, readClient }) =>
			readClient.command(props.sessionId, props.commandId, {
				signal,
				snapshotEventSeq: props.snapshotEventSeq,
			}),
		{ retry: false },
	);
	const data = command.displayData;
	if (data?.status === "not_found") {
		return <MissingDetail noun="Command" />;
	}
	if (data?.status === "stored_fact_error") {
		return <StoredFactFailure noun="Command" message={data.error.message} />;
	}
	if (data?.status === "invalid_request") {
		return <InvalidDetail noun="Command" message={data.error.message} />;
	}
	if (data?.status !== "ok") return <ReadOnlyFallback query={command} />;
	return (
		<>
			<ReadState query={command} label="Command" />
			<CommandDetail data={data} />
		</>
	);
}

export function AcceptedMessageDetail(props: { data: MessageDetailDTO }) {
	const data = props.data;
	return (
		<div className="page-stack accepted-message-detail-page">
			<header className="page-header">
				<div>
					<div className="eyebrow">
						Accepted message{data.view_boundary.kind === "current_latest" ? "" : " · Saved view"}
					</div>
					<h2>Message</h2>
					<p className="summary-text">
						Accepted user input in normalized Conversation history.
					</p>
				</div>
				<StatusChip status={data.command.command_status} />
			</header>
			<section aria-label="Message body">
				<h3>Content</h3>
				<MessageBody itemId={data.item_id} body={data.body} />
			</section>
			{data.artifacts.length > 0 ? (
				<section aria-label="Message attachments">
					<h3>Attachments</h3>
					<ul>
						{data.artifacts.map((artifact, index) => (
							<li key={`${artifact.ordinal}:${artifact.artifact_id}`}>
								Attachment {index + 1} · {artifact.role}
							</li>
						))}
					</ul>
					{data.artifacts_truncated ? (
						<p className="bounded-notice">Additional attachments omitted.</p>
					) : null}
				</section>
			) : null}
			<section aria-label="Accepted command">
				<h3>Command</h3>
				<CommandSummary data={data.command} />
			</section>
			<section aria-label="Application state">
				<h3>Application</h3>
				{data.turn ? (
					<p>Turn {data.turn.turn_ordinal} · {data.turn.status}</p>
				) : (
					<p className="muted">
						No application Turn is visible at this boundary.
					</p>
				)}
			</section>
			<p className="muted">Received <time dateTime={data.created_at}>{formatDateTime(data.created_at)}</time></p>
		</div>
	);
}

export function CommandDetail(props: { data: CommandDetailDTO }) {
	const data = props.data;
	return (
		<div className="page-stack command-detail-page">
			<header className="page-header">
				<div>
					<div className="eyebrow">
						Command{data.view_boundary.kind === "current_latest" ? "" : " · Saved view"}
					</div>
					<h2>{commandTypeLabel(data.command_type)}</h2>
					<p className="summary-text">Normalized admitted command.</p>
				</div>
				<StatusChip status={data.command_status} />
			</header>
			<p className="muted">
				Created <time dateTime={data.created_at}>{formatDateTime(data.created_at)}</time>
				{data.terminal_at ? <> · Ended <time dateTime={data.terminal_at}>{formatDateTime(data.terminal_at)}</time></> : null}
			</p>
			<CommandSummary data={data} statusInHeader />
			{data.interrupt ? (
				<InterruptCleanupControl
					sessionId={data.session_id}
					interrupt={data.interrupt}
					readOnly={data.view_boundary.kind !== "current_latest"}
				/>
			) : null}
		</div>
	);
}

function MessageBody(props: { itemId:string; body: MessageDetailDTO["body"] }) {
	const body = props.body;
	if (body.kind === "none") {
		return <p className="muted">Attachment-only message; no text body.</p>;
	}
	return (
		<>
			{body.kind === "text" ? (
				body.parts ? (
					<OrderedInputContent itemId={props.itemId} parts={body.parts} />
				) : (
					<MessageContent text={body.text} />
				)
			) : (
				<MessageContent text={body.preview} />
			)}
			{body.truncated ? (
				<p className="bounded-notice">
					Content truncated to {body.max_chars} of {body.source_chars}{" "}
					teammates.
				</p>
			) : null}
		</>
	);
}

function CommandSummary(props: {
	data: Omit<CommandDetailDTO, "status" | "kind" | "session_id">;
	/** The Command page already shows the status in its header. */
	statusInHeader?: boolean;
}) {
	const data = props.data;
	return (
		<>
			{data.steer ? <p role="status">{steerStatusText(data.steer)}</p> : null}

			<div className="detail-grid compact">
				<Detail label="Type" value={commandTypeLabel(data.command_type)} />
				{props.statusInHeader ? null : <Detail label="Status" value={data.command_status} />}
				<Detail label="Queue position" value={data.queue.position} />
				<Detail label="Target" value={targetSummary(data.target)} />
				<Detail label="Effect" value={effectSummary(data.effect)} />
				<Detail label="Failure code" value={data.failure_code} />
			</div>
		</>
	);
}

function StatusChip(props: { status: string }) {
	return (
		<span className={`state-chip ${statusClass(props.status)}`}>
			{props.status}
		</span>
	);
}

function MissingDetail(props: { noun: "Message" | "Command" }) {
	return (
		<div className="page-stack">
			<div className="empty-panel">{props.noun} not found.</div>
		</div>
	);
}

function StoredFactFailure(props: {
	noun: "Message" | "Command";
	message: string;
}) {
	return (
		<div className="page-stack">
			<div className="read-state" role="alert">
				{props.noun} detail unavailable.
			</div>
			<div className="empty-panel">{props.message}</div>
		</div>
	);
}

function InvalidDetail(props: {
	noun: "Message" | "Command";
	message: string;
}) {
	return (
		<div className="page-stack">
			<div className="read-state" role="alert">
				Invalid {props.noun.toLowerCase()} target.
			</div>
			<div className="empty-panel">{props.message}</div>
		</div>
	);
}

function commandTypeLabel(commandType: string): string {
	return commandType
		.replaceAll(".", " ")
		.replaceAll("_", " ")
		.replace(/\b\w/g, (teammate) => teammate.toUpperCase());
}

function targetSummary(target: CommandDetailDTO["target"]): string {
	if (target.kind === "turn_interrupt")
		return target.turn_id ? "Interrupt the running turn" : "Interrupt the conversation";
	if (target.kind === "queue_management") return "Conversation queue";
	if (target.kind === "session") return "Session";
	if (target.kind === "conversation_send") return "Message to a conversation";
	if (target.kind === "graph") return "Graph";
	if (target.kind === "input_request") return "Answer to a question";
	if (target.kind === "turn_steer") return "Current task guidance";
	if (target.kind === "turn") return "Conversation turn";
	return "FlowRun";
}

function effectSummary(effect: CommandDetailDTO["effect"]): string | undefined {
	if (!effect) return undefined;
	if (effect.kind === "turn") return "Started a turn";
	if (effect.kind === "flow_run") return "Started a run";
	if (effect.kind === "node_run") return "Continued a node";
	return "No durable effect";
}
