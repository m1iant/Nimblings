import type { ReactNode } from "react";
import type { IntrospectionToolDetailView } from "../../server";
import type { JsonValue } from "../../core";
import { MessageContent } from "../components/messageMarkdown";
import { type WebTab } from "../navigation/tab";
import { openAgentExecutionTab, openOperationTab, tabFromRuntimeRef } from "../navigation/openTab";
import { formatDateTime } from "../components/timeFormat";
import { displayStatusText } from "../components/statusText";
import { SourceCodeViewer } from "../components/sourceCodeViewer";
import { sourceLanguageFromPath } from "../components/sourceLanguage";
import "./introspection-view.css";

type Row = Record<string, JsonValue>;
type IntrospectionResult = NonNullable<IntrospectionToolDetailView["result"]>;
type ColumnFormat = "plain" | "duration" | "time" | "status" | "operation-status" | "summary" | "result" | "value";
type Column = { label: string; keys: string[]; format: ColumnFormat };
const col = (label: string, format: ColumnFormat, ...keys: string[]): Column => ({ label, keys, format });
const node = col("Node", "plain", "node_name", "name", "label", "graph_node_id", "id");
const state = col(
	"Status", "operation-status",
	"status",
	"operation_status",
	"turn_status",
	"state",
	"outcome",
);
const time = col("Time", "time", "occurred_at", "created_at", "started_at");
const duration = col("Duration", "duration", "duration_ms", "elapsed_ms");
const resultColumn = col("Result", "result", "result_summary", "answer", "result", "summary", "preview");
const operationColumns = [
	time,
	col("Who", "plain", "executor", "role", "actor_kind", "actor_id"),
	col("Action", "plain", "name", "tool_name", "tool_id", "action", "operation_kind"),
	col("Target", "plain", "target", "target_path", "task"),
	state,
	duration,
	resultColumn,
];
const eventColumns = [
	time,
	col("Object", "plain", "name", "node_name", "subject_kind"),
	col("Change", "plain", "change", "description", "summary", "event_type"),
	col("Sequence", "plain", "event_seq"),
];

/** Each view owns its business columns. Payload keys never decide page layout. */
const columns: Record<string, Column[]> = {
	"graph.list": [
		col("Graph", "plain", "name", "title", "graph_id"),
		col("Version", "plain", "version", "revision_ordinal", "revision"),
		col("Definition", "plain", "status"),
		col("Nodes", "plain", "node_count"),
		col("Edges", "plain", "edge_count"),
	],
	"graph.nodes": [
		node,
		col("Type", "plain", "type", "node_type", "kind"),
		col("Description", "plain", "description"),
		col("Content", "plain", "content"),
		col("Guards", "plain", "guards"),
	],
	"graph.variables": [
		col("Variable", "plain", "name", "variable_name"),
		col("Type", "plain", "type", "value_type"),
		col("Description", "plain", "description"),
		col("Initial value", "plain", "initial_value", "initial"),
	],
	"flow.nodes": [
		node,
		col("Type", "plain", "node_type", "type", "node_kind"),
		col("Visit", "plain", "visit"),
		col("Attempt", "plain", "attempt"),
		state,
		duration,
		resultColumn,
	],
	"flow.results": [
		node,
		col("Attempt", "plain", "attempt"),
		col("Type", "plain", "value_type", "type"),
		col("Value", "value", "value", "result", "result_summary"),
	],
	"flow.guards": [
		node,
		col("Guard", "plain", "guard_kind", "direction", "phase"),
		col("Purpose", "plain", "purpose", "description"),
		col("Outcome", "plain", "outcome", "status", "passed"),
		col("Reason", "plain", "reason", "result"),
	],
	"flow.policies": [
		node,
		col("Action", "plain", "action", "tool_name", "tool_id", "capability"),
		col("Decision", "plain", "decision", "allowed", "outcome"),
		col("Reason", "plain", "reason", "reason_code"),
	],
	"flow.typescript": [
		node,
		col("Attempt", "plain", "attempt"),
		state,
		duration,
		resultColumn,
		col("Diagnostic", "plain", "diagnostics"),
	],
	"flow.variables": [
		col("Variable", "plain", "name", "variable_name"),
		col("Type", "plain", "type", "value_type"),
		col("Set", "plain", "is_set", "has_value"),
		col("Value", "value", "value", "current_value"),
		col("Source", "plain", "source"),
	],
	"flow.inputs": [
		node,
		col("Question", "plain", "question", "prompt"),
		state,
		col("Answer", "plain", "answer"),
	],
	"flow.outputs": [
		col("Output", "plain", "title", "name"),
		node,
		col("Attempt", "plain", "attempt"),
		col("Published", "time", "published_at", "created_at"),
		col("Value", "value", "value", "content", "preview"),
	],
	"flow.events": eventColumns,
	"query.conversations": [
		col("Conversation", "plain", "title", "name", "conversation_id"),
		col("Owner", "plain", "role", "owner_kind", "owner"),
		col("State", "plain", "lifecycle", "status"),
		col("Latest activity", "time", "latest_activity_at", "updated_at"),
		col("Summary", "summary", "summary", "latest_message"),
	],
	"query.turns": [
		col("Task", "plain", "task"),
		col("Who", "plain", "executor", "role"),
		col("Working state", "status", "work_status", "status"),
		time,
		duration,
		resultColumn,
	],
	"query.messages": [
		col("Role", "plain", "role", "item_kind", "kind"),
		time,
		col("Message", "plain", "text", "preview", "summary"),
		col("Attachments", "plain", "attachments"),
		col("Tool", "plain", "tool_name", "tool_id"),
	],
	"query.tools": [
		col("Tool", "plain", "tool_name", "name", "tool_id"),
		col("Target", "plain", "target", "target_path", "path", "command"),
		state,
		duration,
		resultColumn,
	],
	"query.models": [
		col("Model", "plain", "model", "model_id"),
		col("Who", "plain", "role", "requester", "actor_id"),
		col("Call", "plain", "call_ordinal", "ordinal"),
		state,
		duration,
		resultColumn,
		col("Tools", "plain", "tools"),
		col("Usage", "plain", "usage"),
	],
	"query.agents": [
		col("Agent", "plain", "name", "role", "actor_kind"),
		col("Teammate source", "plain", "teammate_name", "teammate_id"),
		col("Task", "plain", "task"),
		col("Working state", "status", "work_status"),
		col("Lifecycle", "plain", "lifecycle"),
		col("Parent", "plain"),
	],
	"query.spawns": [
		col("From", "plain", "parent_actor_id"),
		col("To", "plain", "child_actor_kind"),
		col("Task", "plain", "task", "spawn_instruction"),
		col("Delegated turn", "plain", "child_turn_status", "turn_status", "status"),
		resultColumn,
	],
	"query.operations": operationColumns,
	"query.events": eventColumns,
};

const summaryColumns = [
	col("Graph", "plain", "graph_name", "name", "title"),
	col("Version", "plain", "version", "revision_ordinal", "revision"),
	col("FlowRun", "plain", "run_number"),
	state,
	col("Nodes", "plain", "node_count"),
	col("Edges", "plain", "edge_count"),
	col("Variables", "plain", "variable_count"),
	col("Entry", "plain", "entry", "entry_nodes"),
	col("Output", "plain", "output_nodes"),
	col("Current node", "plain"),
	col("Failed node", "plain", "failed_node"),
	col("Waiting for", "plain", "waiting_for"),
	col("Failure", "plain", "reason"),
	time,
	duration,
];

export function IntrospectionResultView(props: {
	view: IntrospectionToolDetailView;
	openTab?: (tab: WebTab) => void;
}) {
	const result = props.view.result;
	if (!result) return null;
	const data = object(result.data);
	const output = object(result.output);
	const rawText = props.view.model_text;
	const sameText =
		typeof result.data === "string"
			? result.data
			: (directText(data) ?? directText(object(data.content)));
	return (
		<div
			className="introspection-view"
			data-introspection-domain={result.domain}
			data-introspection-view={result.view}
		>
			{props.view.validation ? (
				<p className="inline-operation-error" role="alert">
					{props.view.validation.message}
				</p>
			) : null}
			{Array.isArray(data.matches) ? (
				<GrepMatches data={data} />
			) : result.domain === "overview" ? (
				<OverviewBody data={data} result={result} openTab={props.openTab} />
			) : (
				<IntrospectionViewBody result={result} openTab={props.openTab} />
			)}
			{output.selection_complete === false ? (
				<p className="introspection-read-note" role="note">
					The tool returned part of the selected content within its output
					budget. The ranges above describe the saved return.
				</p>
			) : null}
			{result.model_projection ? (
				<p className="introspection-read-note">
					The model context used a reduced selection. This page shows the saved
					tool return.
				</p>
			) : null}
			{rawText !== undefined && rawText !== sameText ? (
				<details className="operation-input-disclosure introspection-model-text">
					<summary>Tool return text</summary>
					<p className="muted">Saved text returned by this tool.</p>
					<pre className="introspection-text">{rawText === "" ? '""' : rawText}</pre>
				</details>
			) : null}
			<details className="operation-input-disclosure introspection-query-source">
				<summary>Query source</summary>
				<dl className="introspection-facts">
					<div>
						<dt>View</dt>
						<dd>
							{result.domain} / {result.view}
						</dd>
					</div>
					<div>
						<dt>Snapshot event</dt>
						<dd>{result.snapshot_event_seq}</dd>
					</div>
					{props.view.reason ? (
						<div>
							<dt>Reason</dt>
							<dd>{props.view.reason}</dd>
						</div>
					) : null}
				</dl>
			</details>
		</div>
	);
}

function IntrospectionViewBody(props: {
	result: IntrospectionResult;
	openTab?: (tab: WebTab) => void;
}) {
	const { result, openTab } = props;
	const data = object(result.data);
	if (typeof result.data !== "object" || result.data === null)
		return <FieldValue value={result.data} />;
	if (typeof data.available === "boolean")
		return <FieldContent value={result.data} />;
	if (result.domain === "graph" && result.view === "structure")
		return (
			<>
				<FieldList row={data} fields={summaryColumns.slice(0, 3)} />
				<RowTable
					title="Nodes"
					value={data.nodes}
					columns={columns["graph.nodes"] ?? []}
					result={result}
					openTab={openTab}
				/>
				<RowTable
					title="Edges"
					value={data.edges}
					columns={[
						col("From", "plain", "from_label", "from"),
						col("To", "plain", "to_label", "to"),
						col("Type", "plain", "kind"),
						col("Condition", "plain", "condition", "data"),
					]}
					result={result}
				/>
			</>
		);
	if (result.domain === "graph" && result.view === "program")
		return (
			<>
				<FieldList row={data} fields={summaryColumns} />
				<FieldContent
					value={data.program}
					label="Graph definition"
					language="json"
				/>
			</>
		);
	if (result.view === "summary")
		return (
			<>
				<FieldList row={data} fields={summaryColumns} />
				<RowContentFields row={data} result={result} />
				{data.failed_nodes ? (
					<RowTable
						title="Failed nodes"
						value={data.failed_nodes}
						columns={[
							node,
							col("Attempt", "plain", "attempt"),
							state,
							col("Cause", "plain", "error", "reason"),
						]}
						result={result}
						openTab={openTab}
					/>
				) : null}
				{data.current_nodes ? (
					<RowTable
						title="Current nodes"
						value={data.current_nodes}
						columns={[node, state, col("Waiting for", "plain", "waiting_for")]}
						result={result}
						openTab={openTab}
					/>
				) : null}
				{data.outputs ? (
					<RowTable
						title="Outputs"
						value={data.outputs}
						columns={columns["flow.outputs"] ?? []}
						result={result}
						openTab={openTab}
					/>
				) : null}
				<OpenRowButton row={data} result={result} openTab={openTab} />
			</>
		);
	if (result.domain === "query" && result.view === "context")
		return (
			<>
				<h3>Historical request context</h3>
				<FieldList
					row={object(data.model_call)}
					fields={columns["query.models"] ?? []}
				/>
				<FieldList
					row={object(data.request_boundary)}
					fields={[col("Recorded boundary", "plain", "kind"), col("Event", "plain", "event_seq")]}
				/>
				{object(data.configuration).historical_configuration_available ===
				false ? (
					<p className="introspection-read-note">
						{text(object(data.configuration).note) ??
							"Historical configuration was not saved."}
					</p>
				) : (
					<FieldContent value={data.configuration} label="Configuration" />
				)}
				<RowContentFields row={data} result={result} />
			</>
		);
	const rowColumns = columns[`${result.domain}.${result.view}`] ?? [];
	const selected =
		data.items ??
		(result.domain === "graph" && result.view === "nodes"
			? data.nodes
			: undefined);
	if (selected !== undefined)
		return (
			<>
				<FieldList row={data} fields={summaryColumns.slice(0, 3)} />
				<RowTable
					title={viewTitle(result.view)}
					value={
						Array.isArray(selected) ? { ...data, items: selected } : selected
					}
					columns={rowColumns}
					result={result}
					openTab={openTab}
				/>
			</>
		);
	const exact = object(data.operation ?? data);
	return (
		<>
			<FieldList row={exact} fields={rowColumns} />
			<RowContentFields row={exact} result={result} />
			<OpenRowButton row={exact} result={result} openTab={openTab} />
		</>
	);
}

function OverviewBody(props: {
	data: Row;
	result: IntrospectionResult;
	openTab?: (tab: WebTab) => void;
}) {
	const { data, result, openTab } = props;
	const workspace = object(data.workspace),
		session = object(data.session),
		self = object(data.self),
		activity = object(data.activity);
	return (
		<>
			{data.workspace !== undefined ? (
				<section>
					<h3>Workspace</h3>
					<FieldList
						row={workspace}
						fields={[
							col("Project", "plain", "name"),
							col("Root directory", "plain", "project_root"),
							...(workspace.default_cwd !== workspace.project_root
								? [col("Working directory", "plain", "default_cwd")]
								: []),
						]}
					/>
				</section>
			) : null}
			{data.session !== undefined ? (
				<section>
					<h3>Session</h3>
					<FieldList
						row={session}
						fields={[
							col("Title", "plain", "title", "name"),
							col("Graphs", "plain", "graph_count"),
							col("Captain", "status", "captain_status"),
							col("Active flow", "plain"),
						]}
					/>
					<FieldList
						row={object(session.root)}
						fields={[col("Captain", "status", "work_status"), ...(self.task === object(session.root).task ? [] : [col("Task", "plain", "task")])]}
					/>
					{Array.isArray(session.active_flows) ? (
						<p className="muted">
							{session.active_flows.length} active flow
							{session.active_flows.length === 1 ? "" : "s"}
						</p>
					) : null}
				</section>
			) : null}
			{data.self !== undefined ? (
				<section>
					<h3>Current role</h3>
					<FieldList
						row={self}
						fields={[
							col("Role", "plain", "role", "actor_kind", "surface"),
							col("Teammate source", "plain", "teammate_name", "teammate_ref", "teammate_id"),
							col("Task", "plain", "task"),
							col("Graph", "plain", "graph_name"),
							col("Node", "plain", "node_name", "graph_node_id"),
						]}
					/>
				</section>
			) : null}
			{data.activity !== undefined ? (
				<section className="introspection-overview-activity">
					<h3>Activity</h3>
					{(Array.isArray(object(activity.active_flows ?? activity.flow_runs).items) && (object(activity.active_flows ?? activity.flow_runs).items as JsonValue[]).length === 0) ? null : <RowTable
						title="Active flows"
						value={activity.active_flows ?? activity.flow_runs}
						columns={[
							col("Graph", "plain", "graph_name", "name"),
							state,
							col("Waiting for", "plain", "waiting_for"),
							col("Current node", "plain"),
						]}
						result={result}
						openTab={openTab}
					/>}
					<RowTable
						title="Recent operations"
						value={activity.operations}
						columns={operationColumns.filter((column) => column !== resultColumn)}
						result={result}
						openTab={openTab}
					/>
				</section>
			) : null}
		</>
	);
}

function RowTable(props: {
	title: string;
	value: JsonValue | undefined;
	columns: Column[];
	result: IntrospectionResult;
	openTab?: (tab: WebTab) => void;
}) {
	const envelope = object(props.value);
	const rows = Array.isArray(props.value)
		? props.value
		: Array.isArray(envelope.items)
			? envelope.items
			: [];
	const openTab = props.openTab && rows.some(row => introspectionRowTab(object(row), props.result)) ? props.openTab : undefined;
	const visibleColumns = props.columns.filter((column) =>
		rows.some((row) => columnValue(object(row), column) !== undefined),
	);
	return (
		<section className="introspection-collection">
			<h3>
				{props.title} <span className="muted">{rows.length}</span>
			</h3>
			{rows.length === 0 ? (
				<p className="muted">
					{envelope.scan_complete === false
						? "No matching items in the scanned portion."
						: "No items in this selection."}
				</p>
			) : (
				<div className="introspection-table-scroll">
					<table className="introspection-table">
						<thead>
							<tr>
								{visibleColumns.map((column) => (
									<th key={column.label} scope="col">
										{column.label}
									</th>
								))}
								{openTab ? (
									<th scope="col">
										<span className="visually-hidden">Open</span>
									</th>
								) : null}
							</tr>
						</thead>
						<tbody>
							{rows.map((value, index) => {
								const row = object(value);
								return (
									<IntrospectionTableRow
										key={rowKey(row, index)}
										row={row}
										columns={visibleColumns}
										result={props.result}
										openTab={openTab}
									/>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
			{envelope.complete === false || envelope.selection_complete === false ? (
				<p className="introspection-read-note">
					More items exist outside this saved selection.
				</p>
			) : null}
			{typeof envelope.guidance === "string" ? (
				<p className="muted">{envelope.guidance}</p>
			) : null}
		</section>
	);
}

function fullWidthBody(value: JsonValue | undefined): boolean {
	const content = object(value);
	return content.available === true && (Array.isArray(content.lines) ||
		content.value !== null && typeof content.value === "object" ||
		typeof content.value === "string" && (content.value.length > 180 || content.value.includes("\n")));
}

function IntrospectionTableRow(props: {
	row: Row;
	columns: Column[];
	result: IntrospectionResult;
	openTab?: (tab: WebTab) => void;
}) {
	const bodies = (props.result.domain === "overview" ? [] : bodyEntries(props.row)).filter(
		([field, value]) =>
			// Directory errors belong in the Result summary. Explicit field reads
			// still render the complete typed body, including errors in a selection.
			(field !== "error" || props.row.field === "error" || Object.hasOwn(object(props.row.fields), "error")) &&
			(!props.columns.some((column) => pick(props.row, column.keys) === value) || fullWidthBody(value)),
	);
	const hasBodies = bodies.length > 0;
	return (
		<>
			<tr data-testid="introspection-item">
				{props.columns.map((column) => (
					<td key={column.label}>
						{fullWidthBody(pick(props.row, column.keys)) && bodies.some(([, value]) => value === pick(props.row, column.keys)) ? <span className="muted">Content below</span> : props.result.view === "outputs" && column.format === "value" ? (
							<details className="introspection-output-content" open>
								<summary>Output content</summary>
								<TableCell value={pick(props.row, column.keys)} />
							</details>
						) : (
							<TableCell value={columnValue(props.row, column)} column={column} />
						)}
					</td>
				))}
				{props.openTab ? (
					<td>
						<OpenRowButton
							row={props.row}
							result={props.result}
							openTab={props.openTab}
						/>
					</td>
				) : null}
			</tr>
			{hasBodies ? (
				<tr>
					<td
						colSpan={Math.max(
							1,
							props.columns.length + (props.openTab ? 1 : 0),
						)}
					>
						<RowContentFields
							row={props.row}
							result={props.result}
							entries={bodies}
						/>
					</td>
				</tr>
			) : null}
		</>
	);
}

function FieldList(props: { row: Row; fields: Column[] }) {
	const fields = props.fields.flatMap((field) => {
		const value = columnValue(props.row, field);
		return value === undefined ? [] : [{ label: field.label, value }];
	});
	return fields.length ? (
		<dl className="introspection-facts">
			{fields.map(({ label, value }) => (
				<div key={label}>
					<dt>{label}</dt>
					<dd>
						<TableCell value={value} column={props.fields.find((field) => field.label === label)} />
					</dd>
				</div>
			))}
		</dl>
	) : null;
}

function columnValue(row: Row, column: Column): JsonValue | undefined {
	if (column.format === "operation-status" && row.operation_status === "finished" && typeof row.outcome === "string") return row.outcome;
	const value = pick(row,column.keys);
	if (value !== undefined || column.format !== "result") return value;
	const error = object(row.error);
	if (error.available === false) return undefined;
	const body = error.available === true ? error.value : row.error;
	return typeof body === "string" ? body : text(object(body).message) ?? text(object(body).reason) ?? text(object(body).code);
}

function TableCell(props: { value: JsonValue | undefined; column?: Column }) {
	const value = props.value;
	if (value === undefined) return <span className="muted">—</span>;
	if (typeof value === "number" && props.column?.format === "duration")
		return <span>{value < 1000 ? `${value}ms` : `${(value / 1000).toFixed(value < 10000 ? 1 : 0)}s`}</span>;
	if (typeof value === "string" && props.column?.format === "time")
		return <time dateTime={value} title={value}>{formatDateTime(value)}</time>;
	if (typeof value === "string" && ["operation-status", "status"].includes(props.column?.format ?? ""))
		return <span>{displayStatusText(value)}</span>;
	if (["summary", "result"].includes(props.column?.format ?? "") && value !== null && typeof value === "object" && !Array.isArray(value)) {
		const summary = Object.hasOwn(value, "value") ? value.value : value.summary ?? value.preview ?? value.reason;
		if (summary !== undefined) return <TableCell value={typeof summary === "string" ? summary.replace(/\s+/g, " ") : summary} />;
	}
	if (value === null || typeof value !== "object")
		return (
			<span className="introspection-cell-value">
				{value === "" ? '""' : String(value)}
			</span>
		);
	if (Array.isArray(value)) {
		const labels = value.map(item => item !== null && typeof item === "object" ? object(item).name ?? object(item).label ?? object(item).mime : item);
		return labels.every(item => item === null || ["string", "number", "boolean"].includes(typeof item))
			? <span>{labels.map(String).join(", ") || "[]"}</span>
			: <FieldValue value={value} />;
	}
	if (Object.hasOwn(value, "available")) return <FieldContent value={value} />;
	if (Object.hasOwn(value, "value")) return <FieldValue value={value.value} />;
	if (Object.hasOwn(value, "preview"))
		return (
			<span className="introspection-cell-value">
				{String(value.preview ?? "").replace(/\s+/g, " ")}
				{value.complete === false ? "…" : ""}
			</span>
		);
	if (typeof value.type === "string" && typeof value.chars === "number")
		return (
			<span>
				{value.type} · {value.chars} characters
			</span>
		);
	if (typeof value.view === "string" || Array.isArray(value.sections))
		return (
			<span>
				{[
					value.view,
					value.field,
					Array.isArray(value.sections) ? value.sections.join(", ") : undefined,
				]
					.filter(Boolean)
					.join(" · ")}
			</span>
		);
	if (typeof value.kind === "string" || typeof value.actor_kind === "string")
		return (
			<span>
				{String(value.name ?? value.role ?? value.actor_kind ?? value.kind)}
			</span>
		);
	if (
		value.prompt !== undefined ||
		value.code !== undefined ||
		value.config !== undefined
	)
		return (
			<span>
				{["prompt", "code", "config"]
					.flatMap((field) => {
						if (value[field] === undefined) return [];
						const count = object(value[field]);
						const size = typeof count.chars === "number"
							? `${count.chars} characters`
							: `${count.bytes ?? 0} bytes`;
						return [`${label(field)}: ${size}`];
					})
					.join(" · ")}
			</span>
		);
	if (value.node !== undefined || value.graph_node_id !== undefined)
		return (
			<span>
				{String(value.label ?? value.node ?? value.graph_node_id)}
			</span>
		);
	if (typeof value.input === "boolean" || typeof value.output === "boolean")
		return (
			<span>
				{[value.input ? "In" : "", value.output ? "Out" : ""]
					.filter(Boolean)
					.join(" / ") || "Not configured"}
			</span>
		);
	// A business value may be structured, but never recursively turn it into cards.
	return <FieldValue value={value} />;
}

const contentKeys = [
	"content",
	"program",
	"definition",
	"input",
	"result",
	"diagnostics",
	"code",
	"command",
	"stdout",
	"stderr",
	"question",
	"answer",
	"value",
	"initial_value",
	"detail",
	"error",
];
function bodyEntries(row: Row): [string, JsonValue][] {
	const fields = object(row.fields);
	const entries: [string, JsonValue][] = Object.entries(fields);
	for (const key of contentKeys) {
		const value = row[key];
		if (
			value !== undefined &&
			typeof value === "object" &&
			value !== null &&
			Object.hasOwn(value, "available")
		)
			entries.push([
				key === "content" && typeof row.field === "string" ? row.field : key,
				value,
			]);
	}
	return entries;
}

function RowContentFields(props: {
	row: Row;
	result: IntrospectionResult;
	entries?: [string, JsonValue][];
}) {
	return (
		<div className="introspection-bodies">
			{(props.entries ?? bodyEntries(props.row)).map(([field, value]) => (
				<RowField
					key={field}
					field={field}
					value={value}
					row={props.row}
					result={props.result}
				/>
			))}
			{Array.isArray(props.row.supported_fields) ? (
				<p className="muted">
					Available fields: {props.row.supported_fields.join(", ")}
				</p>
			) : null}
			{typeof props.row.guidance === "string" ? (
				<p className="muted">{props.row.guidance}</p>
			) : null}
		</div>
	);
}

function RowField(props: {
	field: string;
	value: JsonValue;
	row: Row;
	result: IntrospectionResult;
}) {
	const content = object(props.value);
	if (
		props.result.domain === "graph" &&
		props.field === "guards" &&
		content.available === true &&
		content.value &&
		typeof content.value === "object"
	) {
		const guards = object(content.value);
		return (
			<section className="introspection-content">
				<h4>Guards</h4>
				{["input", "output"].map((direction) => (
					<div key={direction}>
						<h4>{direction === "input" ? "In Guard" : "Out Guard"}</h4>
						{guards[direction] === null ? (
							<p className="muted">Not configured</p>
						) : (
							<FieldValue value={guards[direction]} />
						)}
					</div>
				))}
			</section>
		);
	}
	return (
		<FieldContent
			label={label(props.field)}
			value={props.value}
			language={contentLanguage(
				props.field,
				props.row,
				props.value,
				props.result,
			)}
		/>
	);
}

function contentLanguage(
	field: string,
	row: Row,
	value: JsonValue,
	result: IntrospectionResult,
): string | undefined {
	const content = object(value);
	if (typeof content.language === "string") return content.language;
	if (field === "command") return "shellscript";
	if (field === "code")
		return result.view === "typescript" ||
			String(row.type ?? row.node_type)
				.toLowerCase()
				.includes("typescript")
			? "typescript"
			: String(row.type ?? row.node_type)
						.toLowerCase()
						.includes("shell")
				? "shellscript"
				: "text";
	if (field === "content" && typeof (row.path ?? row.target) === "string")
		return sourceLanguageFromPath(String(row.path ?? row.target));
	if (content.format === "markdown") return "markdown";
	return undefined;
}

function FieldContent(props: {
	value: JsonValue | undefined;
	label?: string;
	language?: string;
	incomplete?: boolean;
}) {
	const row = object(props.value);
	const incomplete = props.incomplete || row.complete === false || row.selection_complete === false;
	let body: ReactNode;
	if (props.value === undefined) return null;
	if (row.available === false)
		body = (
			<>
				<p className="introspection-read-note">
					{text(row.reason) ?? "This field is unavailable."}
				</p>
				{Array.isArray(row.supported_fields) ? (
					<p className="muted">
						Available fields: {row.supported_fields.join(", ")}
					</p>
				) : null}
				{row.saved_preview !== undefined ? (
					<FieldContent
						value={row.saved_preview}
						label="Saved partial content"
						language={props.language}
						incomplete
					/>
				) : null}
			</>
		);
	else if (Array.isArray(row.lines))
		body = <LineContent lines={row.lines} language={props.language} />;
	else if (Object.hasOwn(row, "value"))
		body = <FieldValue value={row.value} language={props.language} incomplete={incomplete} />;
	else if (typeof row.text === "string")
		body = <FieldValue value={row.text} language={props.language} incomplete={incomplete} />;
	else if (Object.hasOwn(row, "structure"))
		body = <FieldValue value={row.structure} language="json" incomplete={incomplete} />;
	else if (row.available === true)
		body = (
			<>
				{row.preview !== undefined ? (
					<FieldValue value={row.preview} language={props.language} incomplete={incomplete} />
				) : (
					<p className="muted">
						{typeof row.type === "string" ? `${row.type} · ` : ""}
						{typeof row.chars === "number"
							? `${row.chars} characters`
							: "Content summary"}
					</p>
				)}
				{row.complete === false ? (
					<p className="introspection-read-note">
						Saved summary; the full value was not selected.
					</p>
				) : null}
			</>
		);
	else body = <FieldValue value={props.value} language={props.language} incomplete={incomplete} />;
	return (
		<section className="introspection-content">
			{props.label ? <h4>{props.label}</h4> : null}
			{body}
			<RangeNote row={row} />
		</section>
	);
}

function FieldValue(props: { value: JsonValue | undefined; language?: string; incomplete?: boolean }) {
	if (props.value === undefined) return null;
	if (props.value !== null && typeof props.value === "object")
		return (
			<SourceCodeViewer
				code={JSON.stringify(props.value, null, 2)}
				language="json"
				jsonIncomplete={props.incomplete}
			/>
		);
	const value = props.value === "" ? '""' : String(props.value);
	if (props.language === "markdown") return <MessageContent text={value} />;
	if (props.language && props.language !== "text")
		return <SourceCodeViewer code={value} language={props.language} jsonIncomplete={props.incomplete} />;
	return <pre className="introspection-text">{value}</pre>;
}

function LineContent(props: { lines: JsonValue[]; language?: string }) {
	const lines = props.lines.map(object);
	const contiguous = lines.every(
		(line, index) =>
			index === 0 || Number(line.line) === Number(lines[index - 1]?.line) + 1,
	);
	if (contiguous && props.language && props.language !== "text")
		return (
			<SourceCodeViewer
				code={lines.map((line) => String(line.text ?? "")).join("\n")}
				language={props.language}
				startLine={Number(lines[0]?.line ?? 1)}
				jsonIncomplete
			/>
		);
	return (
		<div className="introspection-lines">
			{lines.map((line) => (
				<div
					key={`${line.line}:${line.start_char}`}
					className={line.matched === true ? "introspection-match" : undefined}
				>
					<span className="introspection-line-number">
						{String(line.line ?? "")}
					</span>
					<pre>{String(line.text ?? "")}</pre>
				</div>
			))}
		</div>
	);
}

function RangeNote(props: { row: Row }) {
	const { row } = props;
	const lines = Array.isArray(row.lines) ? row.lines.map(object) : [];
	let range: string | undefined;
	if (lines.some(line=>line.partial === true))
		range = `Teammates ${lines[0]?.start_char}–${lines.at(-1)?.end_char} · Lines ${lines[0]?.line}–${lines.at(-1)?.line}`;
	else if (lines.length)
		range = `Lines ${lines[0]?.line}–${lines.at(-1)?.line}${typeof row.total_lines === "number" ? ` of ${row.total_lines}` : ""}`;
	else if (
		typeof row.start_char === "number" &&
		typeof row.end_char === "number"
	)
		range = `Teammates ${row.start_char}–${row.end_char}${typeof row.total_chars === "number" ? ` of ${row.total_chars}` : ""}`;
	return range || row.selection_complete === false ? (
		<p className="introspection-read-note">
			{range}
			{range ? " · " : ""}
			{row.selection_complete === false
				? "Part of the requested selection was returned"
				: "Requested selection complete"}
		</p>
	) : null;
}

function GrepMatches(props: { data: Row }) {
	const matches = Array.isArray(props.data.matches)
		? props.data.matches.map(object)
		: [];
	const matchingLines = matches.reduce(
		(count, match) =>
			count +
			(Array.isArray(match.lines)
				? match.lines.filter((line) => object(line).matched === true).length
				: 0),
		0,
	);
	return (
		<section>
			<h3>
				Matching lines <span className="muted">{matchingLines}</span>
			</h3>
			{matches.length ? (
				matches.map((match, index) => (
					<section className="introspection-match-group" key={rowKey(match, index)}>
						<h4>
							{String(
								match.name ??
									match.path ??
									match.object_id ??
									"Selected content",
							)}
							{match.field ? ` · ${label(String(match.field))}` : ""}
						</h4>
						{Array.isArray(match.lines) ? (
							<LineContent lines={match.lines} />
						) : (
							<FieldContent value={match.content ?? match.value} />
						)}
						{Array.isArray(match.lines) && match.lines.some(line=>object(line).partial === true)
							? <RangeNote row={match} /> : null}
					</section>
				))
			) : (
				<p className="muted">
					{typeof props.data.matched_lines === "number" && props.data.matched_lines > 0
						? "Matching content was found but omitted from this return."
						: props.data.scan_complete === false
						? "No matches in the scanned portion."
						: "No matches in the selected content."}
				</p>
			)}
			{props.data.scan_complete === false ? (
				<p className="introspection-read-note">
					The selected scope was only partially scanned.
				</p>
			) : null}
			{props.data.selection_complete === false ? (
				<p className="introspection-read-note">
					Some matching content was omitted from this return.
				</p>
			) : null}
		</section>
	);
}

/** Navigation only uses explicit normalized coordinates on the selected row. */
export function introspectionRowTab(
	row: Row,
	result: IntrospectionResult,
): WebTab | undefined {
	const title = String(
		row.name ??
			row.title ??
			row.node_name ??
			row.tool_name ??
			row.task ??
			viewTitle(result.view),
	);
	const artifact = object(row.artifact);
	if (
		result.domain === "query" &&
		result.view === "tools" &&
		typeof artifact.artifact_id === "string"
	)
		return tabFromRuntimeRef(
			{
				kind: "artifact",
				artifact_id: artifact.artifact_id,
				snapshot_event_seq: result.snapshot_event_seq,
			},
			{ title: text(artifact.name) ?? text(artifact.mime) ?? "Artifact" },
		);
	if (typeof row.operation_id === "string" && !(result.domain === "query" && ["conversations", "agents", "spawns", "turns", "messages"].includes(result.view)))
		return openOperationTab(
			row.operation_id,
			title,
			result.snapshot_event_seq,
		);
	if (
		result.domain === "query" &&
		result.view === "tools" &&
		typeof row.tool_invocation_id === "string"
	)
		return openOperationTab(
			row.tool_invocation_id,
			title,
			result.snapshot_event_seq,
		);
	if (
		result.domain === "query" &&
		result.view === "models" &&
		typeof row.model_call_id === "string"
	)
		return openOperationTab(
			row.model_call_id,
			title,
			result.snapshot_event_seq,
		);
	if (result.domain === "flow" && typeof row.conversation_id === "string")
		return flowRunRowTab(row, result, title, row.conversation_id);
	if (result.domain === "query" && ["messages", "conversations", "agents", "spawns", "turns"].includes(result.view))
		return queryRowTab(row, result, title);
	// Summary rows in every domain share Overview's FlowRun priority over Graph provenance.
	if (typeof row.flow_run_id === "string" && (result.view === "summary" || result.domain === "overview"))
		return overviewRowTab(row.flow_run_id, title);
	if (result.domain === "graph") return graphRowTab(row, result, title);
	return undefined;
}

function flowRunRowTab(row: Row, result: IntrospectionResult, title: string, conversationId: string): WebTab | undefined {
	const base = object(result.data);
	if (
		typeof base.graph_id === "string" &&
		typeof base.flow_run_id === "string" &&
		typeof row.graph_node_id === "string" &&
		typeof row.node_run_id === "string"
	)
		return {
			id: `ai-node:${base.flow_run_id}:${row.node_run_id}`,
			kind: "ai-node", title,
			graphId: base.graph_id, graphVersionId: text(base.graph_version_id),
			graphNodeId: row.graph_node_id, flowRunId: base.flow_run_id, nodeRunId: row.node_run_id,
		};
	if (typeof row.turn_id === "string")
		return openAgentExecutionTab({
			conversationId: conversationId,
			turnId: row.turn_id,
			title,
		});
	return tabFromRuntimeRef(
		{ kind: "conversation", conversation_id: conversationId },
		{ title },
	);
}

function queryRowTab(row: Row, result: IntrospectionResult, title: string): WebTab | undefined {
	if (result.view === "messages") {
		if (typeof row.tool_invocation_id === "string") return openOperationTab(row.tool_invocation_id, title, result.snapshot_event_seq);
		// /messages is an accepted-command detail route, not a general transcript
		// item reader. Assistant and tool items belong to their Conversation/Turn.
		if (typeof row.conversation_id === "string") return typeof row.turn_id === "string"
			? openAgentExecutionTab({ conversationId: row.conversation_id, turnId: row.turn_id, title })
			: tabFromRuntimeRef({ kind: "conversation", conversation_id: row.conversation_id }, { title });
		return undefined;
	}
	if (
		["conversations", "agents", "spawns", "turns"].includes(result.view)
	) {
		const conversationId = text(
			row.child_conversation_id ??
				row.conversation_id ??
				row.primary_conversation_id,
		);
		if (
			conversationId &&
			typeof (row.child_turn_id ?? row.turn_id) === "string"
		)
			return openAgentExecutionTab({
				conversationId,
				turnId: String(row.child_turn_id ?? row.turn_id),
				title,
			});
		if (conversationId)
			return tabFromRuntimeRef(
				{ kind: "conversation", conversation_id: conversationId },
				{ title },
			);
	}
	return undefined;
}

function overviewRowTab(flowRunId: string, title: string): WebTab | undefined {
	return tabFromRuntimeRef({ kind: "flow_run", flow_run_id: flowRunId }, { title });
}

function graphRowTab(row: Row, result: IntrospectionResult, title: string): WebTab | undefined {
	const graphId = text(row.graph_id ?? object(result.data).graph_id);
	if (!graphId) return undefined;
	const versionId = text(
		row.graph_version_id ?? object(result.data).graph_version_id,
	);
	const previewId = text(
		row.graph_preview_id ?? object(result.data).graph_preview_id,
	);
	const tab = versionId
		? tabFromRuntimeRef(
				{
					kind: "graph_version",
					graph_id: graphId,
					graph_version_id: versionId,
				},
				{ title },
			)
		: previewId
			? tabFromRuntimeRef(
					{
						kind: "graph_preview",
						graph_id: graphId,
						graph_preview_id: previewId,
					},
					{ title },
				)
			: tabFromRuntimeRef({ kind: "graph", graph_id: graphId }, { title });
	if (
		tab &&
		["nodes", "structure"].includes(result.view) &&
		typeof (row.graph_node_id ?? row.id) === "string"
	)
		tab.graphFocus = {
			kind: "node",
			id: String(row.graph_node_id ?? row.id),
		};
	return tab;
}


function OpenRowButton(props: {
	row: Row;
	result: IntrospectionResult;
	openTab?: (tab: WebTab) => void;
}) {
	const tab = props.openTab
		? introspectionRowTab(props.row, props.result)
		: undefined;
	return tab ? (
		<button
			className="introspection-open"
			type="button"
			onClick={() => props.openTab?.(tab)}
			aria-label={`Open ${tab.title}`}
		>
			Open
		</button>
	) : null;
}

function directText(row: Row): string | undefined {
	if (row.available === true)
		return typeof row.value === "string"
			? row.value
			: typeof row.text === "string"
				? row.text
				: undefined;
	return undefined;
}
function pick(row: Row, keys: string[]): JsonValue | undefined {
	// Graph endpoint names and pin coordinates describe the same table cell.
	// A filtered structure can retain an endpoint label without listing its node.
	for (const endpoint of ["from", "to"]) {
		if (
			keys.includes(endpoint) &&
			keys.includes(`${endpoint}_label`) &&
			row[`${endpoint}_label`] !== undefined
		) {
			const value = row[endpoint];
			if (value !== null && typeof value === "object" && !Array.isArray(value))
				return { ...value, label: row[`${endpoint}_label`] as JsonValue };
		}
	}
	for (const key of keys) if (row[key] !== undefined) return row[key];
	return undefined;
}
function object(value: unknown): Row {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Row)
		: {};
}
function text(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}
function label(value: string) {
	const display = displayStatusText(value);
	return display.charAt(0).toUpperCase() + display.slice(1);
}
function viewTitle(view: string) {
	return view === "typescript" ? "TypeScript executions" : label(view);
}
function rowKey(row: Row, ordinal: number) {
	return `${row.operation_id ?? row.item_id ?? row.node_run_id ?? row.graph_id ?? row.id ?? row.object_id ?? "row"}:${ordinal}`;
}
