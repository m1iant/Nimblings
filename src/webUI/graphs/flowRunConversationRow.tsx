import { useFlowRunToolPresentation } from "./flowRunToolPresentation";
import { flowRunInputAsAnswerRequest, InputRequestAnswerForm } from "../flowRuns/flowRunInput";
import { useContext } from "react";
import type { FlowRunAttentionEventDTO } from "../../server";
import { showNodeInGraphTab } from "./blockedAINodes";
import { MoveToBackgroundButton } from "../operations/moveToBackgroundButton";
import { useTheme } from "../components/theme";
import { formatNotebookDuration, notebookToolLabel } from "../operations/notebookToolLabel";
import { NotebookFamilyTarget } from "../operations/notebookToolTarget";
import { type WebTab } from "../navigation/tab";
import { openOperationTab } from "../navigation/openTab";
import { formatDuration } from "../components/timeFormat";
import { displayStatusText } from "../components/statusText";
import { runtimeCallResultClass } from "../operations/operationDetailContent";
import { type ConversationToolInvocationRow } from "../conversations/pageConversationTranscript";
import { conversationToolDetailValue } from "../conversations/conversationToolRowData";
import { PageListedQuestionsContext } from "../conversations/conversationPageListedQuestionsContext";


export function FlowRunConversationRow(props: Parameters<typeof ConversationToolInvocationRow>[0]) {
	const tool = props.sourceItem.tool ?? props.resultItem?.tool;
	const result = props.resultItem?.tool?.graph_run ?? (props.resultItem ? conversationToolDetailValue(props.resultItem) : undefined);
	const presentation = useFlowRunToolPresentation(props.sessionId, result ?? props.operation?.graph_run);
	const pageListed = useContext(PageListedQuestionsContext);
	const notebook = useTheme().theme === "notebook";
	const inlineInputs = presentation?.pendingInputs.filter((input) => !pageListed.has(input.input_request_id)) ?? [];
	if (!tool) return null;
	const operationStatus = props.resultItem?.tool?.outcome ?? tool.outcome ?? props.operation?.outcome ?? props.operation?.operation_status ?? tool.operation_status;
	// Older hosts have no command-to-Flow projection until the tool returns.
	// An outstanding blocking call proves only that it is awaiting a result.
	const status = presentation?.status ?? (["running", "starting"].includes(operationStatus) ? "awaiting result" : operationStatus);
	const title = presentation?.graphName ?? props.operation?.compact_target;
	const failure = !presentation?.flowRunId && ["failure", "failed", "crashed"].includes(status)
		? props.operation?.summary ?? presentation?.summary ?? "FlowRun request failed." : undefined;
	const resultClass = ["paused", "pausing", "waiting_input", "interrupted"].includes(status)
		? "warn" : runtimeCallResultClass(status);
	const duration = props.operation ? (notebook ? formatNotebookDuration : formatDuration)(props.operation.started_at, props.operation.terminal_at) : undefined;
	const flowRun = props.resultItem?.tool?.graph_run;
	const attention = flowRun?.attention ?? [];
	const kind = "FlowRun";
	const label = notebookToolLabel(tool.tool_id, kind);
	return <article className="tool-row transcript-tool-row" data-tool-invocation-id={tool.tool_invocation_id} data-tool-outcome={status}
>
		<div className="tool-line transcript-tool-line">
			<span className="tool-toggle" aria-hidden="true" />
			<span className="tool-kind">{notebook ? label.family : kind}</span>
			{notebook
				// A finished run's result names no Graph; the run's own Operation does.
				? <span className="tool-main"><NotebookFamilyTarget label={label} toolId={tool.tool_id} name={title ?? props.operation?.graph_run?.graph_name} revision={props.operation?.graph_run?.graph_revision} />{failure ? <span className="tool-secondary">{failure}</span> : null}</span>
				: <span className="tool-main"><span className="tool-primary">{title ?? failure}</span></span>}
			<span className={`tool-result ${resultClass}`}>{displayStatusText(status)}</span>
			{props.openTab && presentation?.flowRunId ? <button type="button" className="text-button tool-open-detail" onClick={() => props.openTab?.({
				id: `flow:${presentation.flowRunId}`, kind: "flowrun", title: title ?? "FlowRun", flowRunId: presentation.flowRunId,
			})}>Open FlowRun</button> : props.openTab && failure ? <button type="button" className="text-button tool-open-detail"
				onClick={() => props.openTab?.(openOperationTab(tool.tool_invocation_id, "FlowRun"))}>Open detail</button> : null}
			{duration ? <span className="tool-duration">{presentation?.admissionOnly ? "Submission: " : ""}{duration}</span> : null}
		</div>
		<MoveToBackgroundButton sessionId={props.sessionId} operationId={tool.tool_invocation_id} background={tool.background} />
		{attention.length && flowRun?.flow_run_id ? <FlowAttentionEventList
			events={attention} flowRunId={flowRun.flow_run_id} graphId={flowRun.graph_id}
			graphVersionId={flowRun.graph_version_id} openTab={props.openTab} /> : null}
		{inlineInputs.length ? <div className="graph-run-inline-inputs">
			{inlineInputs.map((input) => <InputRequestAnswerForm
				key={input.input_request_id}
				sessionId={props.sessionId}
				input={flowRunInputAsAnswerRequest(input)}
				openTab={props.openTab}
				presentation="graph-run"
			/>)}
		</div> : null}
	</article>;
}


/**
 * Transcript rows render again only when their own item, Turn or operation
 * changed: a live refresh of one Turn leaves the rest of a long history alone.
 */
const FLOW_ATTENTION_KIND_LABEL: Record<FlowRunAttentionEventDTO["kind"], string> = {
	node_failed: "Node failed",
	user_question: "Asks the user",
};

/**
 * Events of a Flow listed with the end of a graph.run: what happened, on which node, with that node on the canvas.
 */
function FlowAttentionEventList(props: {
	events: readonly FlowRunAttentionEventDTO[];
	flowRunId: string;
	graphId: string;
	graphVersionId?: string;
	openTab?: (tab: WebTab) => void;
}) {
	return (
		<ul className="flow-attention-events" aria-label="Events Captain was told about">
			{props.events.map((event) => (
				<li key={event.event_seq} className="flow-attention-event" data-attention-kind={event.kind} data-node-run-id={event.node_run_id}>
					<span className="state-chip">{FLOW_ATTENTION_KIND_LABEL[event.kind]}{event.question_style === "questionnaire" ? " · questionnaire" : ""}</span>
					{" "}
					{props.openTab && props.graphVersionId ? (
						<button type="button" className="text-button" onClick={() => props.openTab?.(showNodeInGraphTab({
							graph_id: props.graphId, graph_version_id: props.graphVersionId as string,
							flow_run_id: props.flowRunId, graph_node_id: event.graph_node_id,
						}))}>{event.node_label}</button>
					) : <strong>{event.node_label}</strong>}
					<p className="flow-attention-detail">{event.detail}</p>
				</li>
			))}
		</ul>
	);
}
