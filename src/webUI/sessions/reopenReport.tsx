import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, FileText } from "lucide-react";
import type { ElementTreeNodeDTO, SessionReopenReportsDTO } from "../../server";
import { ReadState } from "../data/pageReadState";
import { qk } from "../data/queryKeys";
import { useReadQuery } from "../data/readQuery";
import { formatDateTime } from "../components/timeFormat";
import { ReopenReportSendToCaptain } from "./restartReportAttachment";
import { ReopenReportActions } from "./reopenReportActions";
import { ReopenReportSource } from "./reopenReportSource";
import { ReopenHandBackControls } from "./reopenHandbackControls";
import { type HandBackAction } from "./reopenHandback";
import type { WebTab } from "../navigation/tab";
import "./reopen-report.css";

export type ReopenReport = SessionReopenReportsDTO["reports"][number];
export type ReopenSection = ReopenReport["sections"][number];
export type ReopenItem = ReopenSection["items"][number];
export const reopenReportTab: WebTab = { id: "reopen-report", kind: "reopen-report", title: "Reopen report" };

export function openReopenItemCount(reports: readonly ReopenReport[]): number {
	return reports.reduce((count, report) => count + report.sections.reduce((n, section) => n + section.items.filter(item => item.current.state === "open").length, 0), 0);
}

export function useReopenReports(sessionId: string) {
	return useReadQuery(qk.reopenReports(sessionId), ({ readClient }) => readClient.reopenReports(sessionId));
}

export function ReopenReportEntryView(props: { reports: readonly ReopenReport[]; onOpen: () => void; compact?: boolean }) {
	const count = openReopenItemCount(props.reports);
	if (!props.reports.length) return null;
	if (props.compact) return <button type="button" className="text-button reopen-report-compact" onClick={props.onOpen}>{count > 0 ? `${count} report ${count === 1 ? "item" : "items"} · Open report` : "Reopen reports"}</button>;
	return count > 0 ? <div className="reopen-report-entry" role="status">
		<FileText size={16} aria-hidden="true" />
		<button type="button" className="text-button" onClick={props.onOpen}>Nimblings reopened with {count} unfinished {count === 1 ? "item" : "items"} — Open report</button>
	</div> : <button type="button" className="text-button reopen-report-link" onClick={props.onOpen}><FileText size={14} /> Reopen reports</button>;
}

export function ReopenReportEntry(props: { sessionId: string; onOpen: () => void }) {
	const query = useReopenReports(props.sessionId);
	return <><ReadState query={query} label="reopen report" />{query.displayData?.status === "ok" ? <ReopenReportEntryView reports={query.displayData.reports} onOpen={props.onOpen} /> : null}</>;
}

/** Compact entry for the shared attention area; placement belongs to the Session shell. */
export function ReopenReportCompactEntry(props: { sessionId: string; onOpen: () => void }) {
 const query = useReopenReports(props.sessionId);
 return <><ReadState query={query} label="reopen report" />{query.displayData?.status === "ok" ? <ReopenReportEntryView compact reports={query.displayData.reports} onOpen={props.onOpen} /> : null}</>;
}

export function ReopenReportPanel(props: { sessionId: string; openTab: (tab: WebTab) => void }) {
	// A Session change resets its current command results and any open confirmation.
	return <SessionReopenReportPanel key={props.sessionId} {...props} />;
}

function SessionReopenReportPanel(props: { sessionId: string; openTab: (tab: WebTab) => void }) {
	const query = useReopenReports(props.sessionId);
	const [actions, setActions] = useState<HandBackAction[]>([]);
	const data = query.displayData;
	const tree = useReadQuery(qk.tree(props.sessionId), ({ readClient }) => readClient.elementTree(props.sessionId));
	const labels = new Map<string, string>();
	const visit = (nodes: ElementTreeNodeDTO[]) => { for (const node of nodes) {
		if (node.target_ref.kind === "actor") labels.set(node.target_ref.actor_id, node.label);
		if (node.target_ref.kind === "graph") labels.set(node.target_ref.graph_id, node.label);
		if (node.room) labels.set(node.room.node_run_id, node.room.node_label);
		if (node.target_ref.kind === "flow_run") {
			const graph = node.related_refs?.find(ref => ref.kind === "graph");
			const name = graph?.kind === "graph" ? labels.get(graph.graph_id) : undefined;
			if (name) labels.set(node.target_ref.flow_run_id, name);
		}
		if (node.target_ref.kind === "teammate") labels.set(node.target_ref.teammate_id, node.label);
		if (node.target_ref.kind === "conversation") labels.set(node.target_ref.conversation_id, node.label);
		for (const ref of node.related_refs ?? []) if (ref.kind === "conversation") labels.set(ref.conversation_id, node.label);
		if (node.children) visit(node.children);
	} };
	if (tree.displayData?.status === "ok") visit(tree.displayData.nodes);
	return <div className="reopen-report-page"><ReadState query={query} label="reopen report" />{data?.status === "ok" ? <ReopenReportDocument reports={data.reports} labels={labels}
		headerActions={<><ReopenReportSendToCaptain sessionId={props.sessionId} reports={data.reports} openTab={props.openTab} disabled={Boolean(query.error || query.readUnavailable || query.isFetching)} /><ReopenHandBackControls key={props.sessionId} sessionId={props.sessionId} labels={labels} itemLabels={kindLabels} actions={actions} onActions={setActions} disabled={Boolean(query.error || query.readUnavailable || query.isFetching)} /></>}
		renderActions={(item, section) => <ReopenReportActions sessionId={props.sessionId} item={item} section={section} openTab={props.openTab} disabled={Boolean(query.error || query.readUnavailable || query.isFetching)} />}
		renderSource={item => <ReopenReportSource sessionId={props.sessionId} item={item} labels={labels} />}
	/> : null}</div>;
}

const kindLabels: Record<ReopenItem["kind"], string> = {
	interrupted_turn: "Interrupted reply", interrupted_node: "Interrupted node", paused_flow: "Paused FlowRun",
	held_queue: "Queue on hold", unknown_operation: "Command outcome at reopening", interrupted_background_turn: "Interrupted background reply",
	owed_notice: "Undelivered notice", due_reminder: "Reminder fired", kill_step: "Unfinished Kill step", pending_questionnaire: "Questionnaire awaiting an answer",
	handback_step: "Unfinished hand-back step",
};
const statusLabels: Record<string, string> = {
	interrupted: "Interrupted", paused: "Paused", held: "On hold", fired: "Fired", process_outcome_unknown: "The command's outcome is unknown",
	detached_untracked: "The external call is no longer tracked", unknown_after_restart: "The outcome is unknown after reopening",
	resume_pending: "Waiting for Resume or Abandon", attempt_interrupted: "The node attempt was interrupted", flow_paused: "The FlowRun is paused",
	queue_held: "The queue is on hold", untracked_external_outcome_unknown: "External outcome unknown; no tracked process to confirm",
	notice_owed: "The notice is waiting for delivery", delivery_exhausted: "Delivered three times without being read; no more deliveries",
	questionnaire_pending: "Waiting for an answer in the conversation", kill_process_unconfirmed: "Waiting for confirmation that the command has ended",
	kill_retry_available: "Kill cleanup can be retried", node_attempt_linked: "A new node attempt was linked", flow_terminal: "The FlowRun ended",
	"flow.continue": "Continued the FlowRun", "queue.release": "Released the queue", "turn.retry_interrupted": "Resumed the interrupted reply",
	"turn.abandon_interrupted": "Abandoned the interrupted reply", "shell_process.confirm_ended": "Confirmed the command has ended",
	counting_delivery: "The notice reached a model request", "input.answer": "Answered the questionnaire", "input_request.cancelled": "The questionnaire ended without an answer",
	kill_step_resolved: "The Kill step finished",
};
function words(value: string): string { return statusLabels[value] ?? value.replaceAll("_", " "); }
const boundaryLabels = { model: "Waiting for the model", shell: "Running a command", between: "Between steps", spawn: "Waiting for a child agent", graph: "Waiting for a FlowRun" };
const unknownReasons: Record<string, string> = {
	host_lost_process: "The previous host lost track of the process.", host_lost_untracked_call: "The previous host lost track of the external call.",
	child_effects_unobserved_after_restart: "The child agent's external effects were not observed after reopening.",
};
function sectionName(section: ReopenSection, labels?: ReadonlyMap<string, string>): string {
	const label = labels?.get(section.conversation_id) ?? (section.actor.teammate_id ? labels?.get(section.actor.teammate_id) : undefined);
	if (label) return label;
	return section.actor.actor_kind === "captain" ? "Captain" : section.actor.actor_kind === "teammate" ? "Teammate conversation" : section.actor.actor_kind === "nimbling" ? "Nimbling conversation" : "Agent conversation";
}
function initiatorName(item: ReopenItem, section: ReopenSection, labels?: ReadonlyMap<string, string>): string {
	if (!item.initiator.actor_id) return "Not recorded";
	if (item.initiator.actor_id === "actor_captain") return "Captain";
	return labels?.get(item.initiator.actor_id) ?? (item.initiator.actor_id === section.actor.actor_id ? sectionName(section, labels) : "Recorded actor (name unavailable)");
}

export function ReopenReportDocument(props: { reports: readonly ReopenReport[]; labels?: ReadonlyMap<string, string>; headerActions?: ReactNode; renderActions?: (item: ReopenItem, section: ReopenSection) => ReactNode; renderSource?: (item: ReopenItem) => ReactNode }) {
	const count = openReopenItemCount(props.reports);
	return <article className="reopen-report-document">
		<header className="reopen-report-heading"><h1>Reopen report</h1>
  <p className="reopen-report-total">{count === 0 ? "No actions required in this report." : count === 1 ? "1 report item needs your action." : `${count} report items need your action.`}</p>
  {count > 0 ? <p className="muted">Opening or copying this report does not rerun anything.</p> : null}
  {props.headerActions ? <div className="reopen-report-header-actions">{props.headerActions}<p className="muted reopen-report-action-hint">Hand everything back starts the work now. Send to Captain… lets Captain decide.</p></div> : null}</header>
		{props.reports.length === 0 ? <p>No unfinished items were recorded when Nimblings reopened.</p> : props.reports.map(report => <section className="reopen-report-epoch" key={report.report_id} data-report-id={report.report_id}>
			<header className="reopen-report-epoch-heading"><div><h2>Reopened <time dateTime={report.reopened_at}>{formatDateTime(report.reopened_at)}</time></h2>
			<p>{report.exit_kind === "closed" ? "Previous host closed normally." : "Previous host was lost."} {props.reports.length > 1 ? `${openReopenItemCount([report])} unfinished ${openReopenItemCount([report]) === 1 ? "item" : "items"} now.` : null}</p>
			{Math.abs(Date.parse(report.generated_at) - Date.parse(report.reopened_at)) > 60_000 ? <p className="muted">Report generated <time dateTime={report.generated_at}>{formatDateTime(report.generated_at)}</time></p> : null}</div><ReportCopyButton report={report} /></header>
			{report.sections.map(section => {
				const plain = section.items.filter(item => section.actor.actor_kind !== "captain" || !item.object_ids.flow_run_id);
				const flowRuns = section.actor.actor_kind === "captain" ? [...new Set(section.items.flatMap(item => item.object_ids.flow_run_id ? [item.object_ids.flow_run_id] : []))] : [];
				const row = (item: ReopenItem) => <ReportItem key={`${item.kind}:${item.object_id}`} item={item} section={section} labels={props.labels} inFlow={section.actor.actor_kind === "captain" && Boolean(item.object_ids.flow_run_id)} actions={props.renderActions?.(item, section)} source={props.renderSource?.(item)} />;
				return <section className="reopen-report-conversation" key={section.conversation_id} data-conversation-id={section.conversation_id}>
					<h3>{sectionName(section, props.labels)}</h3><details className="reopen-report-reference"><summary>Conversation reference</summary><code>{section.conversation_id}</code></details>
					{plain.map(row)}{flowRuns.map(flowRun => <section className="reopen-report-flow" key={flowRun}><h4>FlowRun</h4><details className="reopen-report-reference"><summary>FlowRun reference</summary><code>{flowRun}</code></details>{section.items.filter(item => item.object_ids.flow_run_id === flowRun).map(row)}</section>)}
				</section>;
			})}
		</section>)}
	</article>;
}

function ReportItem(props: { item: ReopenItem; section: ReopenSection; labels?: ReadonlyMap<string, string>; inFlow?: boolean; actions?: ReactNode; source?: ReactNode; }) {
	const { item } = props;
	const handled = item.current.resolved_by;
	const handedBack = handled?.handed_back;
 // The page route stores exactly these two owner fields; restart.resolve adds kind and tool provenance.
 const pageHandBack = handedBack && Object.keys(handedBack.requested_by).length === 2 && typeof handedBack.requested_by.actor_id === "string" && typeof handedBack.requested_by.conversation_id === "string";
 const captainHandBack = handedBack?.requested_by.kind === "captain" && typeof handedBack.requested_by.tool_invocation_id === "string";
 const left = item.resolutions?.filter(resolution => resolution.action === "leave" && resolution.outcome.status === "left").at(-1);
 const leftName = left?.actor_id === "actor_captain" ? "Captain" : left ? props.labels?.get(left.actor_id) ?? "Teammate" : undefined;
	const Heading = props.inFlow ? "h5" : "h4";
	const startedBy = item.initiator.actor_id ? initiatorName(item, props.section, props.labels) : undefined;
	const handledActor = handled?.actor ? ({ user: "User", host: "Host", captain: "Captain", actor_captain: "Captain" }[handled.actor] ?? props.labels?.get(handled.actor) ?? "Recorded actor (name unavailable)") : undefined;
	const Frame = item.current.state === "resolved" ? "details" : "div";
	return <Frame className="reopen-report-item" data-kind={item.kind} data-object-id={item.object_id} data-state={item.current.state} data-handed-back={handedBack?.at ? "true" : undefined}>
		{item.current.state === "resolved" ? <summary>{kindLabels[item.kind]} · Resolved{handled?.action ? <> · {words(handled.action)}{handled.at ? <> · <time dateTime={handled.at}>{formatDateTime(handled.at)}</time></> : null}</> : null}</summary> : null}
  <div className="reopen-report-item-body"><Heading>{kindLabels[item.kind]} <span className={`state-chip ${item.current.state === "open" ? "warning" : "neutral"}`}>{item.current.state === "open" ? "Waiting for you" : item.current.state === "resolved" ? "Resolved" : "For information"}</span></Heading>
		{handedBack?.at ? <p className="reopen-report-handedback">Handed back{captainHandBack ? " by Captain" : pageHandBack ? " by you" : ""} at <time dateTime={handedBack?.at}>{formatDateTime(handedBack?.at)}</time></p> : null}
		{left ? <p className="reopen-report-left">Left for you by {leftName}: {left.note}</p> : null}
		{props.source ?? <p className="reopen-report-intent">{item.initiator.first_line || "No initiating text recorded."}{item.initiator.truncated ? "…" : ""}</p>}
		<dl>{startedBy ? <><dt>Started by</dt><dd>{startedBy}</dd></> : null}<dt>At generation</dt><dd>{words(item.at_generation.runtime_fact)}.{item.boundary_kind ? ` Boundary: ${boundaryLabels[item.boundary_kind]}.` : null}
		{item.kind === "interrupted_node" ? " Continuing retries this interrupted node. Actions it already took may have taken effect." : null}</dd>
		{item.at_generation.external_outcome !== "not_applicable" ? <><dt>{item.kind === "unknown_operation" ? "External outcome at reopening" : "External outcome"}</dt><dd>{item.at_generation.external_outcome === "unknown" ? <>Unknown. {item.at_generation.unknown_reason ? unknownReasons[item.at_generation.unknown_reason] ?? words(item.at_generation.unknown_reason) : "No external outcome was confirmed."}</> : item.at_generation.external_outcome === "confirmed" ? "Confirmed in the recorded facts." : null}</dd></> : null}
		{item.at_generation.due_at ? <><dt>Reminder timing</dt><dd>Due {formatDateTime(item.at_generation.due_at)}; fired {formatDateTime(item.at_generation.fired_at)}.</dd></> : null}
			<dt>Now</dt><dd>{item.kind === "unknown_operation" && item.current.code === "process_outcome_unknown" ? "No end confirmation recorded" : words(item.current.code)}.</dd>
		{item.kind === "unknown_operation" ? <><dt>Meaning</dt><dd>Information only; no confirmation required. At reopening, the outcome was unknown; check effects before rerunning.</dd></> : null}
		{item.kind === "interrupted_background_turn" ? <><dt>Meaning</dt><dd>Interrupted by host restart; not rerun.</dd></> : null}
		{item.current.state === "resolved" && (handledActor || handled?.action || handled?.at) ? <><dt>Handled by</dt><dd>{[handledActor, handled?.action ? words(handled.action) : undefined].filter(Boolean).join(" · ")}{handled?.at ? <>{handledActor || handled?.action ? " · " : ""}<time dateTime={handled.at}>{formatDateTime(handled.at)}</time></> : null}</dd></> : null}</dl><details className="reopen-report-reference"><summary>Item reference</summary><code>{item.object_id}</code>{item.object_ids.flow_run_id && item.initiator.first_line ? <p>Recorded source: {item.initiator.first_line}{item.initiator.truncated ? "… (Recorded preview is shortened.)" : ""}</p> : null}{item.initiator.actor_id ? <p>Initiator: <code>{item.initiator.actor_id}</code></p> : null}{handled?.actor ? <p>Handled by: <code>{handled.actor}</code></p> : null}</details></div>
		{props.actions ? <div className="reopen-report-item-actions">{props.actions}</div> : null}
	</Frame>;
}

function ReportCopyButton({ report }: { report: ReopenReport }) {
 const [feedback, setFeedback] = useState("");
 const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
 useEffect(() => () => clearTimeout(timer.current), []);
 return <div className="reopen-report-copy"><button type="button" className="text-button" onClick={async () => {
  clearTimeout(timer.current);
  try {
   await navigator.clipboard.writeText(report.copy_text); setFeedback("Copied");
   timer.current = setTimeout(() => setFeedback(""), 2_000);
  } catch { setFeedback("Could not copy. Try again."); }
 }}><Copy size={14} aria-hidden="true" /> {feedback === "Copied" ? "Copied" : "Copy as text"}</button>
 <span role="status" className={feedback === "Copied" ? "sr-only" : undefined}>{feedback}</span></div>;
}
