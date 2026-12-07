import type { AgentSpawnNoticeSourceDTO, ConversationItemDTO } from "../../server";
import { RelativeTime } from "../components/relativeTime";
import { type WebTab } from "../navigation/tab";
import { openOperationTab } from "../navigation/openTab";
import { displayStatusText } from "../components/statusText";
import { processName, processShortName } from "../operations/processPresentation";

type RuntimeNotice = Extract<NonNullable<ConversationItemDTO["runtime_notice"]>, { kind: "runtime_notice" }>;
type AgentNotice = Extract<NonNullable<ConversationItemDTO["runtime_notice"]>, { kind: "agent_spawn_result" }>;

/** Keep the delivered text verbatim, available in the transcript's native disclosure. */
export function ConversationNoticeDetails({ item }: { item: ConversationItemDTO }) {
 const body = item.body;
 return <details className="conversation-notice-details">
  <summary>Original notice</summary>
  {body.kind === "none" ? <p className="muted">No inline body.</p> : <>
   <pre>{body.kind === "text" ? body.text : body.preview}</pre>
   {body.truncated ? <p className="bounded-notice">{body.omitted_chars} additional characters omitted from this view.</p> : null}
  </>}
 </details>;
}

function agentNoticeTitle(notice: AgentSpawnNoticeSourceDTO): string {
	return `Background task ${displayStatusText(notice.child_status).toLowerCase()}${notice.task_text ? ` · ${processName(notice.task_text)}` : ""}`;
}

function commandNoticeTitle(command: RuntimeNotice["commands"][number]): string {
	const status = command.outcome === "success" ? "finished"
		: command.outcome === "cancelled" || command.outcome === "interrupted" ? "stopped"
		: command.outcome && command.outcome !== "unknown" ? "failed" : "ended";
	return `Background command ${status}${command.command ? ` · ${processShortName(command.command).name}` : ""}`;
}

/** The same source summary in the transcript and its queued input, using delivery facts rather than notice text. */
export function RuntimeNoticeSummary({ notice, includeSourceCount }: { notice: RuntimeNotice | AgentNotice; includeSourceCount?: boolean }) {
	const { commands, reminders: reminders, agents = [] } = notice.kind === "runtime_notice" ? notice : { commands: [], reminders: [], agents: [notice] };
	const count = commands.length + reminders.length + agents.length;
	const parts = [
		...(commands.length > 0 ? [commands.length === 1 ? "Shell command ended" : `${commands.length} Shell commands ended`] : []),
		...(reminders.length > 0 ? [reminders.length === 1 ? "Reminder" : `${reminders.length} reminders`] : []),
		...(agents.length > 0 ? [agents.length === 1 ? "Agent result" : `${agents.length} Agent results`] : []),
	];
	return <>{includeSourceCount ? `${count} ${count === 1 ? "source" : "sources"} · ` : null}{parts.join(" · ")}</>;
}

function agentNoticeTab(notice: AgentSpawnNoticeSourceDTO): WebTab {
	return openOperationTab(notice.agent_spawn_id, "Agent task");
}

/**
 * The result of an agent.spawn in background mode, handed back to this Conversation by the runtime (a system
 * Item in the spawning Turn, or the input of a Captain notice Turn). The structured outcome stays visible;
 * model-facing text stays in the collapsed original, with navigation to the exact task. It is never the user's message.
 */
export function ConversationAgentSpawnNoticeRow(props: {
	item: ConversationItemDTO;
	notice: Extract<NonNullable<ConversationItemDTO["runtime_notice"]>, { kind: "agent_spawn_result" }>;
	openTab?: (tab: WebTab) => void;
}) {
	const notice = props.notice;
	const tab = agentNoticeTab(notice);
	return (
		<article
			className="message-row conversation-turn tool conversation-agent-notice"
			data-item-id={props.item.item_id}
			data-runtime-notice="agent_spawn_result"
			data-agent-spawn-id={notice.agent_spawn_id}
		>
			<div className="message-bubble">
				<div className="conversation-notice-source">
					<div className="eyebrow">{agentNoticeTitle(notice)}</div>
					{props.openTab ? <button type="button" className="text-button" onClick={() => props.openTab?.(tab)}>Open detail</button> : null}
				</div>
				<ConversationNoticeDetails item={props.item} />
			</div>
		</article>
	);
}

/**
 * One runtime notice input for Captain or Teammate: ended background commands, due reminders and background Agent results.
 * Each source keeps its existing navigation; the shared Item draws once, with its original text in a native disclosure.
 */
export function ConversationRuntimeNoticeRow(props: {
	recipientLabel: string;
	item: ConversationItemDTO;
	notice: Extract<NonNullable<ConversationItemDTO["runtime_notice"]>, { kind: "runtime_notice" }>;
	openTab?: (tab: WebTab) => void;
}) {
	const { commands, reminders: reminders, agents = [] } = props.notice;
	return (
		<article
			className="message-row conversation-turn tool conversation-shell-exit-notice conversation-captain-runtime-notice"
			data-item-id={props.item.item_id}
			data-runtime-notice="runtime_notice"
			data-process-refs={commands.map((command) => command.process_ref).join(" ")}
			data-reminder-ids={reminders.map((reminder) => reminder.reminder_id).join(" ")}
		>
			<div className="message-bubble">
				<div className="conversation-notice-sources">
					{commands.map(command => <div key={command.notice_id} className="conversation-notice-source">
						<div className="eyebrow">{commandNoticeTitle(command)}</div>
						{props.openTab ? <button type="button" className="text-button" onClick={() => props.openTab?.(openOperationTab(command.launching_operation_id, "Shell command"))}>Open detail</button> : null}
					</div>)}
					{reminders.map(reminder => <div key={reminder.notice_id} className="conversation-notice-reminder-group" data-reminder-id={reminder.reminder_id}>
						<div className="eyebrow"><span aria-hidden="true">{"\u23F0"} </span>Reminder for {props.recipientLabel} · {processName(reminder.note)}</div>
						<div className="conversation-reminder-line">
							<span className="conversation-reminder-time muted">Due <RelativeTime value={reminder.due_at} title="Due" />{reminder.late ? ` (late${reminder.late_reason ? `: ${reminder.late_reason}` : ""})` : ""}</span>
						</div>
					</div>)}
					{reminders.length ? <ConversationNoticeDetails item={props.item} /> : null}

					{agents.map(agent => <div key={agent.agent_spawn_id} className="conversation-notice-source">
						<div className="eyebrow">{agentNoticeTitle(agent)}</div>
						{props.openTab ? <button type="button" className="text-button" aria-label={`Open detail for background Agent ${agent.agent_spawn_id}`} title={agent.agent_spawn_id} onClick={() => props.openTab?.(agentNoticeTab(agent))}>Open detail</button> : null}
					</div>)}
				</div>
				{!reminders.length ? <ConversationNoticeDetails item={props.item} /> : null}
			</div>
		</article>
	);
}
