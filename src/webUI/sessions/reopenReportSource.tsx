import { OperationDetailReadState, useOperationDetailRead } from "../operations/operationDetailRead";
import { qk } from "../data/queryKeys";
import { useReadQuery } from "../data/readQuery";
import type { ReopenItem } from "./reopenReport";

/** Reminder and notice identities are not substitutes for recorded invocation provenance. */
export function reopenReminderInvocationId(item: ReopenItem): string | undefined {
	return (item.kind === "due_reminder" || item.kind === "owed_notice") && item.object_ids.reminder_id
		? item.initiator.source_ref.tool_invocation_id ?? undefined : undefined;
}

type SourceProps = { sessionId: string; item: ReopenItem; compact?: boolean; labels?: ReadonlyMap<string, string>; noticeForCommandAbove?: boolean };
export function ReopenReportSource(props: SourceProps) {
	const { item } = props;
	if (props.noticeForCommandAbove) return <SourceLine compact={props.compact} title={sourcePreview(item)}>Notice for the command above</SourceLine>;
	if (item.object_ids.flow_run_id && (item.kind === "paused_flow" || item.kind === "interrupted_node" || item.kind === "handback_step"))
		return <FlowRunSource {...props} flowId={item.object_ids.flow_run_id} />;
	const invocationId = reopenReminderInvocationId(item);
	return invocationId && !props.compact ? <ReminderSource sessionId={props.sessionId} invocationId={invocationId} />
		: <SourceLine compact={props.compact} title={sourcePreview(item)}>{item.initiator.first_line || "No initiating text recorded."}{item.initiator.truncated ? "…" : ""}</SourceLine>;
}

function sourcePreview(item: ReopenItem): string {
	return `${item.initiator.first_line}${item.initiator.truncated ? "… (Recorded preview is shortened.)" : ""}`;
}
function SourceLine(props: { compact?: boolean; title?: string; children: React.ReactNode }) {
	return props.compact ? <small className="reopen-handback-source" title={props.title}>{props.children}</small>
		: <p className="reopen-report-intent">{props.children}</p>;
}

/** Existing Flow-page facts and cache: repeated report/preview items share one read per Flow. */
function FlowRunSource(props: SourceProps & { flowId: string }) {
	const query = useReadQuery(qk.flowRun(props.sessionId, props.flowId), ({ readClient }) => readClient.flowRun(props.sessionId, props.flowId));
	const flowRun = query.displayData?.status === "ok" ? query.displayData : undefined;
	const name = flowRun?.presentation?.graph_name ?? props.labels?.get(props.flowId);
	const visit = flowRun?.presentation?.visits.find(visit => visit.attempts.some(attempt => attempt.node_run_id === props.item.object_ids.node_run_id));
	const node = visit?.label ?? (props.item.object_ids.node_run_id ? props.labels?.get(props.item.object_ids.node_run_id) : undefined);
	const title = [name, flowRun?.presentation?.run_index ? `FlowRun ${flowRun.presentation.run_index}` : undefined, node].filter(Boolean).join(" · ")
		|| (props.item.kind === "interrupted_node" ? "Interrupted node" : "Paused FlowRun");
	return <SourceLine compact={props.compact} title={[title, sourcePreview(props.item)].filter(Boolean).join("\n")}>{title}</SourceLine>;
}

function ReminderSource({ sessionId, invocationId }: { sessionId: string; invocationId: string }) {
	const query = useOperationDetailRead(sessionId, invocationId);
	const view = query.displayData?.status === "ok" ? query.displayData.view : undefined;
	return <><OperationDetailReadState query={query} />{view?.kind === "tool" && view.tool_invocation_id === invocationId
		? <p className="reopen-report-intent"><code>{view.tool_id.replace(/^tool:/, "")}({view.input_value === undefined ? "Input not recorded" : JSON.stringify(view.input_value, null, 2)})</code>{view.input_value_omitted ? " — Input shortened in these details." : null}</p>
		: query.displayData?.status === "ok" ? <p className="reopen-report-intent">Original call text is unavailable in these details.</p> : null}</>;
}
