import { SessionBackgroundContext } from "../sessions/sessionBackgroundContext";
import { AgentOperationDetail } from "./agentOperationDetail";
import { isActiveOperationStatus } from "./operationStatus";
import { ArrowLeft } from "lucide-react";
import { useContext, useEffect, useRef, type ReactNode } from "react";
import { OperationDetailReadState, useOperationDetailRead } from "./operationDetailRead";
import { useFlowRunToolPresentation } from "../graphs/flowRunToolPresentation";
import { type JsonValue, readableValueMarker, stringifiedJsonValue } from "../../core";
import type {
	OperationDetailDTO,
	OperationDetailReadDTO,
	OperationLaunchedByDTO,
	OperationParameterDTO,
} from "../../server";
import { agentToolCompactPresentation } from "./agentToolPresentation";
import { type WebTab } from "../navigation/tab";
import { openAgentExecutionTab, openTeammateConversationTab, tabFromRuntimeRef } from "../navigation/openTab";
import { statusClass } from "../components/statusClass";
import { OperationDetailBody } from "./operationDetailContent";
import { formatDuration, formatLocalTime } from "../components/timeFormat";
import { displayOperationTitle } from "./operationLabels";
import { JsonTreeView } from "../components/jsonTreeView";
import { ValueMarker } from "../components/readableValueView";
import { useShellConsoleOutput } from "./useShellConsoleOutput";
import { useTickingNow } from "../components/useNow";
import "./tool-detail-layout.css";
import { useShellBackgroundControls } from "./shellBackgroundControls";

export function OperationPanel(props: {
	sessionId: string;
	operationId: string;
	snapshotEventSeq?: number;
	returnTab?: WebTab;
	openTab?: (tab: WebTab) => void;
}) {
	const operation = useOperationDetailRead(props.sessionId, props.operationId, props.snapshotEventSeq);
	const data = operation.displayData;
	const background = useContext(SessionBackgroundContext);
	const selectedDetail = useRef<string | undefined>(undefined);
	useEffect(() => {
		const identity = `${props.sessionId}:${props.operationId}:${props.snapshotEventSeq ?? "latest"}`;
		if (selectedDetail.current === identity || data?.status !== "ok" || props.snapshotEventSeq !== undefined) return;
		selectedDetail.current = identity;
		const kind = data.view.kind === "shell" && data.view.process ? "shell" : data.view.kind === "agent" && (data.view.mode === "background" || data.view.background) ? "spawn" : undefined;
		if (kind) background?.selectAsyncWork?.({kind, operationId:props.operationId}, {reveal:false, fromDetail:true});
	}, [data, props.sessionId, props.operationId, props.snapshotEventSeq, background?.selectAsyncWork]);
	const flowRun = useFlowRunToolPresentation(props.sessionId,
		data?.status === "ok" && data.view.kind === "tool" && data.view.tool_id === "tool:graph.run" ? data.view.structured_value ?? data.operation.graph_run : undefined,
		props.snapshotEventSeq === undefined);
	const shellConsole = useShellConsoleOutput(
		props.sessionId,
		props.operationId,
		data?.status === "ok" && props.snapshotEventSeq !== undefined ? { ...data, view_boundary: {kind:"event_snapshot",event_seq:props.snapshotEventSeq} } : data,
	);
	const shellBackground = useShellBackgroundControls({sessionId:props.sessionId,operationId:props.operationId,
		process:data?.status === "ok" && data.view.kind === "shell" ? data.view.process : undefined,live:props.snapshotEventSeq === undefined,
		launchedBy:data?.status === "ok" ? data.launched_by : undefined});
	const running = data?.status === "ok" && isActiveOperationStatus(data.operation.operation_status);
	const now = useTickingNow(1000, (running || Boolean(shellBackground?.running)) && props.snapshotEventSeq === undefined);
	if (data?.status === "not_found") {
		return (
			<div className="page-stack">
				<div className="empty-panel">Operation not found.</div>
			</div>
		);
	}
	if (data?.status === "stored_fact_error") {
		return (
			<div className="page-stack">
				<div className="read-state" role="alert">
					Operation detail unavailable.
				</div>
				<div className="empty-panel">{data.error.message}</div>
			</div>
		);
	}
	if (data?.status === "invalid_request") {
		return (
			<div className="page-stack">
				<div className="read-state" role="alert">
					Invalid operation target.
				</div>
				<div className="empty-panel">{data.error.message}</div>
			</div>
		);
	}
	if (data?.status !== "ok") return <div className="page-stack"><OperationDetailReadState query={operation} /></div>;
	const view = data.view;
	const isAgent =
		view.kind === "agent" ||
		(view.kind === "tool" && view.tool_id === "tool:agent.spawn");
	const agent = isAgent
		? agentToolCompactPresentation({
				view,
				operation: data.operation,
				status: data.operation.outcome ?? data.operation.operation_status,
			})
		: undefined;
	const badge =
		flowRun?.status ?? ((view.kind === "search" || view.kind === "shell") && view.empty_result ? "Empty" : undefined) ?? agent?.status ?? data.operation.outcome ?? data.operation.operation_status;
	const started = data.operation.started_at;
	const agentStillWorking = isAgent && !running && ["queued", "running", "waiting_input", "waiting_agent", "waiting_tool", "paused", "pausing"].includes(
		(view.kind === "agent" ? view.background?.state ?? view.child_turn_status : undefined) ?? agent?.status ?? "",
	);
	const callDuration = formatDuration(started, data.operation.terminal_at);
	const agentDuration = view.kind === "agent" ? formatDuration(view.background?.started_at ?? view.child_started_at, view.background?.ended_at ?? view.child_terminal_at) : undefined;
	// While it runs, the line below says how long; the header shows the duration once it ends.
	const duration = shellBackground
		? (!shellBackground.process.runtime || ["exited","stopped"].includes(shellBackground.process.runtime.state) ? formatDuration(shellBackground.process.started_at, shellBackground.process.terminal_at) : undefined)
		: running && started && props.snapshotEventSeq === undefined ? undefined
		: agentStillWorking ? callDuration : agentDuration || agent?.duration || callDuration;
	const body = <OperationDetailBody data={data} shellConsole={shellConsole} openTab={props.openTab} />;
	const showBackground = Boolean(shellBackground || view.kind === "agent" && (view.background || view.mode === "background"));
	const parameters = showBackground ? data.parameters?.filter(parameter => parameter.name !== "mode" || parameter.value !== "background") : data.parameters;
	const renderHeader = (controls?: ReactNode) => (
		<header className="page-header operation-detail-header">
				<div className="operation-detail-heading">
					{props.returnTab && props.openTab ? <button type="button" className="text-button" aria-label={`Back to ${props.returnTab.title}`} title={`Back to ${props.returnTab.title}`} onClick={() => { if (props.returnTab) props.openTab?.(props.returnTab); }}><ArrowLeft size={16} /></button> : null}
					<h2>{agent?.title ?? displayOperationTitle(data.operation, data.title)}</h2>
					{showBackground ? <span className="state-chip">Background</span> : null}
					{props.snapshotEventSeq !== undefined ? <span className="muted">Saved view</span> : null}
				</div>
				<div className="operation-detail-head-meta">
					{controls ?? shellBackground?.controls ?? <span className={`state-chip ${statusClass(badge)}`}>{badge}</span>}
					{duration ? <span className="tool-duration">{agentStillWorking ? "call " : flowRun?.admissionOnly ? "Submission: " : ""}{duration}</span> : null}
				</div>
		</header>
	);
	const beforeBody = <>
			<OperationExecutionLine
				data={data}
				now={now}
				live={props.snapshotEventSeq === undefined}
				agentStillWorking={agentStillWorking}
				omitLauncher={view.kind === "agent" && props.snapshotEventSeq === undefined && view.spawn_state === "created" && Boolean(view.child_conversation_id && view.child_turn_id)}
				taskNote={taskLifecycleNote(data, flowRun)}
				openTab={props.openTab}
			/>
			{shellBackground?.notices}
			{flowRun?.summary ? <p className="summary-text">{flowRun.summary}</p> : null}
			<OperationDetailReadState query={operation} />
	</>;
	return (
		<div
			className={`page-stack operation-detail-page${shellBackground ? " async-shell-detail" : ""}`}
			data-process-state={shellBackground?.process.runtime?.state}
			data-detail-reachable-from="flowrun-or-conversation"
			data-raw-payloads-in-flowrun="false"
		>
			{view.kind === "agent" ? <AgentOperationDetail sessionId={props.sessionId} view={view} live={props.snapshotEventSeq === undefined} openTab={props.openTab} renderHeader={renderHeader} beforeBody={beforeBody}>{body}</AgentOperationDetail> : <>{renderHeader()}{beforeBody}{body}</>}
			{parameters?.length ? <OperationParameters sessionId={props.sessionId} parameters={parameters} openTab={props.openTab} /> : null}
		</div>
	);
}

/**
 * When it started and ended and who launched it, in one line under the title.
 * A running Operation shows how long it has been running instead of an end;
 * the last update time is never shown as an end.
 */
function OperationExecutionLine(props: {
	data: OperationDetailDTO;
	now: number;
	live: boolean;
	agentStillWorking: boolean;
	omitLauncher?: boolean;
	taskNote?: string;
	openTab?: (tab: WebTab) => void;
}) {
	const { operation, launched_by: launchedBy } = props.data;
	const process = props.data.view.kind === "shell" ? props.data.view.process : undefined;
	const runtime = process?.runtime;
	const running = process ? ["starting","running","stopping"].includes(runtime?.state ?? "") : isActiveOperationStatus(operation.operation_status);
	const started = process ? process.started_at : operation.started_at;
	const terminalAt = process ? (!runtime || ["exited","stopped"].includes(runtime.state) ? process.terminal_at : undefined) : !props.agentStillWorking && props.data.view.kind === "agent"
		? props.data.view.background?.ended_at ?? props.data.view.child_terminal_at ?? operation.terminal_at
		: operation.terminal_at;
	const parts: Array<{ key: string; node: ReactNode }> = [];
	if (started) parts.push({ key: "started", node: <>Started <time dateTime={started}>{formatLocalTime(started)}</time></> });
	if (running && started && props.live) {
		parts.push({ key: "running", node: <>Running for {formatDuration(started, new Date(props.now).toISOString())}</> });
	} else if (terminalAt) {
		parts.push({ key: "ended", node: props.agentStillWorking
			? <>Call returned <time dateTime={terminalAt}>{formatLocalTime(terminalAt)}</time> · agent still working</>
			: <>Ended <time dateTime={terminalAt}>{formatLocalTime(terminalAt)}</time></> });
	}
	if (process) {
		const exit = process.terminal?.kind === "exit" ? process.terminal.exit_code : undefined;
		const signal = process.terminal?.kind === "signal" ? process.terminal.signal : undefined;
		if (exit !== undefined && !(runtime?.state === "exited" || runtime?.end_reason === "exited")) parts.push({key:"exit",node:<>Exit code {exit}</>});
		if (signal && !(runtime?.state === "exited" || runtime?.end_reason === "exited")) parts.push({key:"signal",node:<>Signal {signal}</>});
		if (process.cwd_summary) parts.push({key:"cwd",node:<>In {[undefined,"","."].includes(process.cwd_summary.relative_path) ? process.cwd_summary.display_name && process.cwd_summary.display_name !== "." ? process.cwd_summary.display_name : "the workspace" : process.cwd_summary.relative_path}</>});
	}
	if (!process && props.taskNote) parts.push({ key: "task", node: props.taskNote });
	if (launchedBy && !props.omitLauncher) {
		const tab = launchedByTab(props.data.session_id, launchedBy);
		parts.push({
			key: "launched",
			node: <>Launched by {tab && props.openTab
				? <button type="button" className="text-button operation-launcher-link" onClick={() => props.openTab?.(tab)}>{launchedBy.label}</button>
				: <span>{launchedBy.label}</span>}</>,
		});
	}
	if (parts.length === 0) return null;
	return (
		<p className="muted operation-execution-line" data-testid={process ? "process-facts" : "operation-execution-line"}>
			{parts.map((part, index) => (
				<span key={part.key}>{index > 0 ? " · " : ""}{part.node}</span>
			))}
		</p>
	);
}

/** Tool call arguments the body above does not show; nothing renders when there are none. */
export function OperationParameters(props: { sessionId: string; parameters: OperationParameterDTO[]; openTab?: (tab: WebTab) => void }) {
	return (
		<section className="tool-detail-section operation-parameters" aria-label="Parameters">
			<h3 className="tool-detail-caption">Parameters</h3>
			<dl className="operation-parameter-list">
				{props.parameters.map((parameter) => (
					<div key={parameter.name} className="operation-parameter">
						<dt>{parameter.name}</dt>
						<dd>
							<ParameterValue parameter={parameter} sessionId={props.sessionId} openTab={props.openTab} />
							{parameter.omitted ? <span className="muted"> (shortened)</span> : null}
						</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

/**
 * One argument in the shared value style: an empty string and null as their
 * markers (so neither reads as the text "null" or "(empty)"), a string that
 * holds JSON and any object or array as a JSON tree, other values as written.
 */
function ParameterValue(props: { parameter: OperationParameterDTO; sessionId: string; openTab?: (tab: WebTab) => void }) {
	const { value, link } = props.parameter;
	const tab = link ? launchedByTab(props.sessionId, { label: String(value), target: link }) : undefined;
	if (tab && props.openTab && typeof value === "string") {
		return <button type="button" className="text-button operation-launcher-link" onClick={() => props.openTab?.(tab)}>{value}</button>;
	}
	const marker = readableValueMarker(value);
	if (marker) return <ValueMarker marker={marker} />;
	if ((value !== null && typeof value === "object") || (typeof value === "string" && stringifiedJsonValue(value) !== undefined)) {
		return <JsonTreeView value={value as JsonValue} label={props.parameter.name} />;
	}
	return <span className={`operation-parameter-text ${typeof value}`}>{String(value)}</span>;
}

/**
 * A call that starts background work returns before that work ends: a background
 * process, a spawned Agent, a FlowRun. Say so, so a finished call is not read
 * as finished work.
 */
function taskLifecycleNote(
	data: OperationDetailDTO,
	flowRun: { status: string; admissionOnly?: boolean } | undefined,
): string | undefined {
	if (isActiveOperationStatus(data.operation.operation_status)) return undefined;
	if (flowRun && ["queued", "running", "pausing", "paused", "waiting_input", "waiting_agent", "waiting_tool", "started", "submitted"].includes(flowRun.status)) {
		return "Call returned, run in progress";
	}
	return undefined;
}

function launchedByTab(sessionId: string, launchedBy: OperationLaunchedByDTO): WebTab | undefined {
	const target = launchedBy.target;
	switch (target.kind) {
		case "captain":
			return { id: "captain", kind: "captain", title: "Captain", pinned: true };
		case "teammate":
			return openTeammateConversationTab(target.teammate_id, target.name);
		case "agent":
			return openAgentExecutionTab({
				conversationId: target.conversation_id,
				turnId: target.turn_id,
				title: target.title,
				...(target.nimbling ? { nimblingConversationId: target.conversation_id } : {}),
				parentConversationId: target.parent_conversation_id,
				parentTurnId: target.parent_turn_id,
			});
		case "flow_run": {
			const tab = tabFromRuntimeRef({ kind: "flow_run", session_id: sessionId, flow_run_id: target.flow_run_id });
			return tab ? { ...tab, ...(target.node_run_id ? { nodeRunId: target.node_run_id } : {}) } : undefined;
		}
	}
}
