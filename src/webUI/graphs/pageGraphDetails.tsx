import { type WebTab } from "../navigation/tab";
import { openVariableTab } from "../navigation/openTab";
import { statusClass } from "../components/statusClass";
import { displayStatusText } from "../components/statusText";
import { ReadOnlyFallback } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { SourceCodeViewer } from "../components/sourceCodeViewer";
import { GraphInspector } from "./pageGraphInspector";
import { VariableValueView, VariableValueContent } from "../components/variableValueView";

type GraphVariablePanelProps = {
	sessionId: string;
	graphId: string;
	variableName: string;
	flowRunId?: string;
	graphPreviewId?: string;
	openTab: (tab: WebTab) => void;
};

export function GraphVariablePanel(props: GraphVariablePanelProps) {
	return props.graphPreviewId ? (
		<PreviewVariablePanel {...props} graphPreviewId={props.graphPreviewId} />
	) : (
		<ConfirmedVariablePanel {...props} />
	);
}

function PreviewVariablePanel(props: GraphVariablePanelProps & { graphPreviewId: string }) {
	const preview = useReadQuery(
		qk.graphPreview(props.sessionId, props.graphPreviewId),
		({ readClient }) => readClient.graphPreview(props.sessionId, props.graphPreviewId),
	);
	const data = preview.displayData;
	if (data?.status !== "ok" && data?.status !== "invalid") {
		return <ReadOnlyFallback query={preview} />;
	}
	const variable = data.graph_id === props.graphId
		? data.graph?.variables.find((item) => item.name === props.variableName)
		: undefined;
	if (!variable || !data.graph) {
		return <div className="empty-panel">This variable is not available in this Preview.</div>;
	}
	return (
		<div className="page-stack variable-detail-page" data-graph-preview-id={props.graphPreviewId}>
			<header className="page-header">
				<div>
					<h2>{variable.name}</h2>
					<p className="muted">{data.name} · Preview · V{data.revision_ordinal}</p>
				</div>
				<div className="variable-header-actions">
					<span className="state-chip">{variable.type}</span>
					<button type="button" className="text-button" onClick={() => props.openTab({
						id: `graph:${props.graphId}`, kind: "graph", title: data.name, graphId: props.graphId,
						graphMode: "version", graphPreviewId: props.graphPreviewId,
						graphFocus: { kind: "variable", id: variable.name },
					})}>View on Graph</button>
				</div>
			</header>
			<GraphInspector
				selection={{ kind: "variable", id: variable.name }}
				variable={variable}
				nodes={data.graph.nodes}
				edges={data.graph.edges}
				hideClose
				onClose={() => {}}
			/>
		</div>
	);
}

function ConfirmedVariablePanel(props: GraphVariablePanelProps) {
	const variable = useReadQuery(
		qk.graphVariable(
			props.sessionId,
			props.graphId,
			props.variableName,
			props.flowRunId,
		),
		({ readClient }) =>
			readClient.graphVariable(
				props.sessionId,
				props.graphId,
				props.variableName,
				props.flowRunId,
			),
	);
	const data = variable.displayData;
	if (data?.status !== "ok") return <ReadOnlyFallback query={variable} />;
	const projected = data.current_value;
	const current = projected?.graph_version_id === data.declaration.graph_version_id ? projected : undefined;
	const previousVersionValue = !props.flowRunId && projected && !current ? projected : undefined;
	return (
		<div className="page-stack variable-detail-page">
			<header className="page-header">
				<div>
					<h2>{data.variable_name}</h2>
					<p className="muted">{data.graph_name}</p>
				</div>
				<div className="variable-header-actions">
					<span className="state-chip neutral">{data.declaration.type}</span>
					<button type="button" className="text-button" onClick={() => props.openTab({
						id: `graph:${props.graphId}`, kind: "graph", title: data.graph_name, graphId: props.graphId,
						graphMode: props.flowRunId ? "run" : "version",
						graphVersionId: data.declaration.graph_version_id,
						graphFlowRunId: props.flowRunId,
						graphFocus: { kind: "variable", id: data.variable_name },
					})}>View on Graph</button>
				</div>
			</header>
			{data.declaration.description ? (
				<p>{data.declaration.description}</p>
			) : null}
			<section className="variable-value-section">
				<h3>Current value</h3>
				{current ? (
					<>
						<VariableValueView sessionId={props.sessionId} graphId={props.graphId} variableName={props.variableName} value={current} />
						<VariableRunContext sessionId={props.sessionId} flowRunId={current.flow_run_id} status={current.flow_status} openTab={props.openTab} />
					</>
				) : previousVersionValue ? (
					<div className="empty-panel">
						<p>The latest recorded value belongs to a previous Graph version.</p>
						<button type="button" className="text-button" onClick={() => props.openTab(openVariableTab({ graphId: props.graphId, variableName: props.variableName, flowRunId: previousVersionValue.flow_run_id }))}>Open that FlowRun’s value</button>
					</div>
				) : (
					<div className="empty-panel">
						No projected value is available for this Graph version or FlowRun.
					</div>
				)}
			</section>
			<details className="variable-provenance">
				<summary>Provenance</summary>
				<dl>
					<dt>Revision</dt><dd>V{data.declaration.revision_ordinal}</dd>
					{current ? <><dt>FlowRun ID</dt><dd>{current.flow_run_id}</dd></> : null}
					<dt>Initial value</dt><dd>{data.declaration.has_initial
						? <VariableValue kind={data.declaration.initial_value_kind} text={data.declaration.initial_value_preview?.text} truncated={data.declaration.initial_value_preview?.truncated} omittedChars={data.declaration.initial_value_preview?.omitted_chars} />
						: "No initial value"}</dd>
				</dl>
			</details>
		</div>
	);
}

function VariableRunContext(props: { sessionId: string; flowRunId: string; status: string; openTab: (tab: WebTab) => void }) {
	const flowRun = useReadQuery(qk.flowRun(props.sessionId, props.flowRunId), ({ readClient }) => readClient.flowRun(props.sessionId, props.flowRunId));
	const data = flowRun.displayData;
	const label = data?.status === "ok" && data.presentation ? `FlowRun ${data.presentation.run_index}` : "View FlowRun";
	return <div className="variable-run-context">
		<button type="button" className="text-button" onClick={() => props.openTab({ id: `flowrun:${props.flowRunId}`, kind: "flowrun", title: label, flowRunId: props.flowRunId })}>{label}</button>
		<span className={`state-chip ${statusClass(props.status)}`}>FlowRun {displayStatusText(props.status)}</span>
	</div>;
}

function VariableValue(props: {
	kind?: string;
	text?: string;
	truncated?: boolean;
	omittedChars?: number;
}) {
	return (
		<>
			<VariableValueContent text={props.text ?? `${props.kind ?? "value"} (preview unavailable)`} complete={!props.truncated} />
			{props.truncated ? (
				<p className="muted">
					Value preview truncated
					{props.omittedChars
						? `; ${props.omittedChars} characters omitted`
						: ""}
					.
				</p>
			) : null}
		</>
	);
}

export function TypeScriptSourcePanel(props: {
	sessionId: string;
	graphNodeId: string;
	graphPreviewId?: string;
	graphVersionId?: string;
}) {
	const coordinate = props.graphPreviewId
		? ({ kind: "graph_preview", graphPreviewId: props.graphPreviewId } as const)
		: ({
				kind: "graph_version",
				graphVersionId: props.graphVersionId ?? "",
			} as const);
	const coordinateId = props.graphPreviewId ?? props.graphVersionId ?? "";
	const source = useReadQuery(
		qk.typeScriptSource(
			props.sessionId,
			coordinate.kind,
			coordinateId,
			props.graphNodeId,
		),
		({ readClient }) =>
			readClient.typeScriptSource(
				props.sessionId,
				coordinate,
				props.graphNodeId,
			),
		{ enabled: Boolean(coordinateId) },
	);
	const data = source.displayData;
	if (data?.status !== "ok") return <ReadOnlyFallback query={source} />;
	return (
		<div className="page-stack typescript-source-page">
			<header className="page-header">
				<div>
					<div className="eyebrow">Immutable TypeScript source</div>
					<h2>{data.node_label}</h2>
				</div>
				<span className="state-chip">{data.line_count} lines</span>
			</header>
			<div className="source-facts">
				<span>Entrypoint: {data.entrypoint ?? "default"}</span>
				<span>Reads: {data.reads_variables.join(", ") || "none"}</span>
				<span>Writes: {data.writes_variables.join(", ") || "none"}</span>
			</div>
			<details className="source-provenance"><summary>Source provenance</summary>
				<dl className="graph-inspector-table"><div className="graph-inspector-row multiline"><dt>Source revision</dt><dd>{data.source_coordinate.kind === "graph_preview" ? `Preview ${data.source_coordinate.graph_preview_id}` : `Version ${data.source_coordinate.graph_version_id}`}</dd></div><div className="graph-inspector-row multiline"><dt>Graph node</dt><dd>{data.graph_node_id}</dd></div></dl>
			</details>
			<SourceCodeViewer
				code={data.source.text}
				language="typescript"
				formatKind="typescript-body"
				defaultView="formatted"
				sourceTruncated={data.source.truncated}
			/>
			{data.source.truncated ? (
				<p className="muted">
					Source preview truncated; {data.source.omitted_chars} characters
					omitted.
				</p>
			) : null}
		</div>
	);
}
