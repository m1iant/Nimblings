import { isTerminalFlowRunStatus } from "../components/statusText";
import { ChevronLeft, ChevronRight, ExternalLink, Network } from "lucide-react";
import { useState } from "react";
import type { FlowRunPageDTO } from "../../server";
import { type ChartSegmentKind, type ChartSelection, type FlowRunChartModel, chartDuration, currentSegments } from "./flowRunChartModel";
import { ContinueFromAttempt, canContinueFromAttempt } from "./flowRunContinuation";
import { AttemptStrip } from "./flowRunLifecycle";
import { AttemptFailure, FlowRunAttemptConsole, flowRunAttemptTab, visitOutputTarget } from "./flowRunPresentation";
import { IdentityAvatar } from "../identityAvatar";
import type { WebTab } from "../navigation/tab";
import { NodeKindIcon } from "../graphs/nodeKindVisual";

const SYMBOL_KIND: Partial<Record<string, ChartSegmentKind>> = { running: "run", waiting: "wait", stopped: "stop", failed: "fail", done: "ok", ran: "ok" };

const KIND_STATE: Record<ChartSegmentKind, string> = {
	ok: "Succeeded",
	rej: "Rejected by Guard",
	fail: "Failed",
	wait: "Waiting for you",
	stop: "Stopped",
	run: "Running",
	pause: "Paused",
};

/**
 * The step selected in the timeline, in full: which visit and attempt it is, every lifecycle step with its time, why it failed or was
 * sent back, a Shell command's console, and what can be done with it: open its conversation or
 * operation, its output, show it in the Graph, or continue an ended Run from it.
 */
export function FlowRunStepDetail(props: {
	flow: FlowRunPageDTO;
	chart: FlowRunChartModel;
	selection?: ChartSelection;
	now: number;
	openTab: (tab: WebTab) => void;
	onSelect: (selection: ChartSelection | undefined) => void;
}) {
	const [continuing, setContinuing] = useState<string>();
	const { flow: flowRun, chart, selection } = props;
	const found = selection ? chart.rows.find(candidate => candidate.type === "node" && candidate.visitList.some(visit => visit.visit_id === selection.visitId)) : undefined;
	const row = found?.type === "node" ? found : undefined;
	// Normally the step is on the chart; a visit of a node the drawn Graph lacks is still found in the Run.
	const listed = selection ? flowRun.presentation?.visits.find(visit => visit.visit_id === selection.visitId) : undefined;
	const visitList = row?.visitList ?? (listed ? (flowRun.presentation?.visits ?? []).filter(visit => visit.graph_node_id === listed.graph_node_id) : []);
	if (!selection || !visitList.length) {
		return <section className="flow-step-detail empty" aria-label="Step details">
			<p className="muted">Select a step to see its details.</p>
		</section>;
	}
	const visitIndex = Math.max(0, visitList.findIndex(visit => visit.visit_id === selection.visitId));
	const visit = visitList[visitIndex]!;
	const attempt = visit.attempts.find(candidate => candidate.node_run_id === selection.nodeRunId) ?? visit.attempts.at(-1);
	const node = flowRun.graph.nodes.find(candidate => candidate.graph_node_id === visit.graph_node_id);
	const pieces = (row?.segments ?? []).filter(segment => segment.nodeRunId === attempt?.node_run_id && segment.visitId === visit.visit_id);
	const kind = pieces.at(-1)?.kind ?? (attempt ? SYMBOL_KIND[attempt.symbol] : undefined);
	const round = pieces[0]?.round;
	const attemptIndex = attempt ? visit.attempts.indexOf(attempt) : -1;
	const output = visitOutputTarget(flowRun, visit, attempt, node);
	const conversation = node && attempt ? flowRunAttemptTab(flowRun, node, attempt) : undefined;
	const canContinue = canContinueFromAttempt(flowRun) && visit.node_kind !== "StartNode" && Boolean(attempt?.node_run_id) && !visit.visit_id.startsWith("run:");
	const terminal = Boolean(flowRun.terminal_at) || isTerminalFlowRunStatus(flowRun.flow_status);
	const others = currentSegments(chart, props.now, terminal).filter(item => item.segment.nodeRunId !== attempt?.node_run_id);
	const goVisit = (index: number) => {
		const target = visitList[index];
		const last = target?.attempts.at(-1);
		if (target && last) props.onSelect({ visitId: target.visit_id, nodeRunId: last.node_run_id });
	};
	const showInGraph = () => props.openTab({
		id: `graph:${flowRun.graph_id}`, kind: "graph", title: flowRun.presentation?.graph_name ?? "Graph",
		graphId: flowRun.graph_id, graphMode: "run", graphVersionId: flowRun.graph_version_id,
		graphFlowRunId: flowRun.flow_run_id, graphFocus: { kind: "node", id: visit.graph_node_id },
	});
	const where = [
		visitList.length > 1 || visit.visit_no > 1 ? `Visit ${visit.visit_no}${visitList.length > 1 ? ` of ${visitList.length}` : ""}` : "",
		round ? `Round ${round}` : "",
		visit.attempts.length > 1 ? `Attempt ${attemptIndex + 1} of ${visit.attempts.length}` : "",
	].filter(Boolean).join(" · ");
	return (
		<section className="flow-step-detail" aria-label={`Step details: ${visit.label}`} aria-live="polite" data-visit-id={visit.visit_id} data-node-run-id={attempt?.node_run_id}>
			<header className="flow-step-head">
				<NodeKindIcon kind={visit.node_kind} tinted className="flow-step-icon" />
				{row?.teammateId ? <IdentityAvatar teammateId={row!.teammateId} className="flow-step-avatar" /> : null}
				<h4 className="flow-step-title">{visit.label}</h4>
				{visitList.length > 1 ? <span className="flow-step-nav">
					<button type="button" className="icon-button" aria-label="Previous visit of this node" disabled={visitIndex <= 0} onClick={() => goVisit(visitIndex - 1)}><ChevronLeft size={15} /></button>
					<button type="button" className="icon-button" aria-label="Next visit of this node" disabled={visitIndex >= visitList.length - 1} onClick={() => goVisit(visitIndex + 1)}><ChevronRight size={15} /></button>
				</span> : null}
				{where ? <span className="flow-step-where">{where}</span> : null}
				{kind ? <span className={`flow-step-state k-${kind}`}>{KIND_STATE[kind]}{pieces.length ? ` · ${chartDuration(pieces.reduce((sum, piece) => sum + piece.ms, 0))}${pieces.at(-1)!.end >= props.now - 1 && !terminal ? "+" : ""}` : ""}</span> : null}
			</header>
			{others.length ? <p className="flow-step-also">Also open:{" "}
				{others.map(item => <button key={item.segment.key} type="button" className="text-button" onClick={() => props.onSelect({ visitId: item.segment.visitId, nodeRunId: item.segment.nodeRunId })}>{item.row.node.label} · {KIND_STATE[item.segment.kind]}</button>)}
			</p> : null}
			<div className="flow-step-lifecycle">
				<AttemptStrip attempts={visit.attempts} startedAt={visit.started_at} runStartedAt={flowRun.started_at} now={props.now} />
			</div>
			{attempt?.paused_after ? <p className="flow-step-note">The FlowRun was paused after this step.</p> : null}
			{visit.needs_user_input ? <p className="flow-step-note warning">This step is waiting for you. Answer at the top of this page or in its conversation.</p> : null}
			{attempt?.status === "failed" && attempt.error ? <AttemptFailure error={attempt.error} label={`Attempt ${attemptIndex + 1} failed`} /> : null}
			{attempt?.shell_tool_invocation_id ? <FlowRunAttemptConsole sessionId={flowRun.session_id} toolInvocationId={attempt.shell_tool_invocation_id} running={attempt.symbol === "running"} /> : null}
			<div className="flow-step-actions">
				{conversation ? <button type="button" className="flow-step-btn primary" onClick={() => props.openTab(conversation)}>
					<ExternalLink size={14} /> {node?.node_kind === "AINode" ? (visit.attempts.length > 1 ? "Open this attempt's conversation" : "Open conversation") : "Open operation"}
				</button> : null}
				{output && output.tab.id !== conversation?.id ? <button type="button" className="flow-step-btn" aria-label={`Open ${visit.label} ${output.label.toLowerCase()}, attempt ${attempt?.attempt ?? attemptIndex + 1}`} onClick={() => props.openTab(output.tab)}>{output.label} <ChevronRight size={13} /></button> : null}
				<button type="button" className="flow-step-btn" onClick={showInGraph}><Network size={14} /> Show in Graph</button>
				{canContinue && attempt ? <button type="button" className="text-button flow-continue-button" aria-expanded={continuing === attempt.node_run_id}
					onClick={() => setContinuing(continuing === attempt.node_run_id ? undefined : attempt.node_run_id)}>Continue from here</button> : null}
			</div>
			{canContinue && attempt && continuing === attempt.node_run_id ? <ContinueFromAttempt flow={flowRun} nodeRunId={attempt.node_run_id} label={visit.label}
				attempt={attempt.attempt} openTab={props.openTab} onClose={() => setContinuing(undefined)} /> : null}
		</section>
	);
}
