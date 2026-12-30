import { FileChangeOperationDetails, FileChangeDropdown } from "./fileChangeOperationContent";
import { DropdownOmissionNote, FailureLimitNote, dropdownDetail } from "./operationDetailParts";
import { DetailSection } from "./operationDetailParts";
import { DetailLimitNote } from "./operationDetailParts";
// biome-ignore-all lint/suspicious/noArrayIndexKey: parsed diff rows are immutable and may contain duplicate content.

import { Plug } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { parseMcpToolId } from "./operationLabels";
import type {
	IntrospectionToolDetailView,
	OperationDetailDTO,
	OperationDetailView,
	OperationDTO,
} from "../../server";
import type { JsonValue } from "../../core";
import {
	normalizedToolError,
	normalizedToolErrorOmission,
	takeGenericToolDropdown,
	teammateAvatarCatalogText,
	omitRepeatedErrorText,
	readableToolResult,
	notebookWebFetchPage,
	primaryToolResultValue,
	toolResultExcerptNotice,
	type WebFetchPage,
	sameVisibleText,
	toolInvocationJsonSummaryText,
	toolResultText,
} from "./genericToolPresentation";
import { readClient } from "../data/readClient";
import { displayRunStatus } from "../../core";
import type { ShellConsoleText } from "./useShellConsoleOutput";
import { MessageContent } from "../components/messageMarkdown";
import type { WebTab } from "../navigation/tab";
import { AgentPromptDetails, agentPromptForView } from "./agentToolPresentation";
import { readableToolFieldValue, readableToolText, readableToolValue } from "../components/readableToolValue";
import {
	searchDropdownFields,
	takeTypeScriptDropdown,
} from "./operationDropdownFacts";
import { displayStatusText } from "../components/statusText";
import { Detail } from "../components/detailItem";
import { displayOperationSummary } from "./operationLabels";
import {
	ImageDetail,
	ImageDropdown,
	McpImagePreviews,
} from "./pageOperationImage";
import { SearchResultList } from "../components/searchResultList";
import { type ThemeName, useTheme } from "../components/theme";
import "./theme-notebook-details.css";
import {
	ShellDetail,
	ShellDropdown,
	shellOperationSummary,
} from "./shellOperationDetailContent";
import { IntrospectionRecord } from "./introspectionRecord";
import { IntrospectionResultView } from "./introspectionView";
import { SourceCodeViewer } from "../components/sourceCodeViewer";
import { JsonTreeView } from "../components/jsonTreeView";
import { sourceLanguageFromPath } from "../components/sourceLanguage";
import {
	consumeToolDropdownValue,
	ToolDropdownBudget,
} from "./toolDropdownBudget";

export function OperationDetailBody(props: OperationDetailBodyProps) {
	const view = props.data.view;
	return operationDetailFor(view.kind, view, props);
}

/** "L1-185 of 506 lines" for a ranged read, "L1-506" when the whole file came back; nothing without range facts. */
export function fileReadRangeText(view: { range?: { start_line?: number; line_count?: number }; line_count?: number; truncated?: boolean }): string | undefined {
	const start = view.range?.start_line;
	const count = view.range?.line_count;
	if (start === undefined || count === undefined) return view.line_count !== undefined ? `${view.line_count} lines` : undefined;
	const span = count > 0 ? `L${start}-${start + count - 1}` : `L${start}`;
	return view.line_count !== undefined && (view.truncated || start > 1 || count < view.line_count) ? `${span} of ${view.line_count} lines` : span;
}

/**
 * "start_line 1 · max_lines 185 · max_bytes 20000"; a limit the call left out shows the
 * Tool default it ran under, marked "(default)". Nothing when no arguments were recorded.
 */
export function fileReadRequestText(view: { request?: { start_line?: number; max_lines?: number; max_bytes?: number; start_byte?: number; defaults_applied?: readonly string[] } }): string | undefined {
	const request = view.request;
	if (!request) return undefined;
	const defaults = new Set(request.defaults_applied ?? []);
	const parts = (["start_line", "max_lines", "max_bytes", "start_byte"] as const).filter((key) => request[key] !== undefined)
		.map((key) => `${key} ${request[key]}${defaults.has(key) ? " (default)" : ""}`);
	return parts.length ? parts.join(" · ") : undefined;
}

/** "bytes 0-19209 of 25478" when the result carried byte coordinates. */
export function fileReadBytesText(view: { range?: { start_byte?: number; end_byte?: number }; size_bytes?: number }): string | undefined {
	const { start_byte: start, end_byte: end } = view.range ?? {};
	if (start === undefined || end === undefined) return view.size_bytes !== undefined ? `${view.size_bytes} bytes` : undefined;
	return view.size_bytes !== undefined ? `bytes ${start}-${end} of ${view.size_bytes}` : `bytes ${start}-${end}`;
}

function FileReadDropdown(props: {
	data: OperationDetailDTO;
	view: Extract<OperationDetailView, { kind: "file_read" }>;
}) {
	const [expanded, setExpanded] = useState(false);
	const { view, data } = props;
	const budget = new ToolDropdownBudget();
	const error = budget.takeText(view.error?.message, { record: true });
	const preview = budget.takeText(view.preview, { record: true });
	budget.addPersistedOmission({ characters: view.error?.message_omitted_chars });
	// A ranged read is complete in itself; only a cut stored preview needs the full-read entry.
	const canExpand = preview.truncated || view.preview_omitted;
	const path = view.target_path?.relative_path ?? view.target_path?.display_name;
	const rangeLabel = fileReadRangeText(view);
	return <div className="inline-operation-body">
		{error.text ? <p className="inline-operation-error">{error.text}</p> : null}
		{rangeLabel ? <div className="muted file-read-range" data-file-read-range={rangeLabel}>{rangeLabel}</div> : null}
		{expanded ? <VerifiedFileReadDetails sessionId={data.session_id} operationId={data.operation.operation_id} view={view} />
			: preview.text ? <SourceCodeViewer code={preview.text} language={sourceLanguageFromPath(path)} startLine={view.range?.start_line} jsonIncomplete={canExpand || view.truncated} /> : null}
		{canExpand ? <button type="button" className="file-read-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
			{expanded ? "Collapse read" : "Show full read…"}
		</button> : null}
		{!expanded ? <DropdownOmissionNote omission={budget.omission()} toolTruncated={view.preview_omitted} /> : null}
	</div>;
}

function FileReadDetails(props: { data: OperationDetailDTO }) {
	const view = props.data.view;
	if (view.kind !== "file_read") return null;
	return <VerifiedFileReadDetails
		key={`${props.data.operation.operation_id}:${view.sha256 ?? ""}`}
		sessionId={props.data.session_id}
		operationId={props.data.operation.operation_id}
		view={view}
	/>;
}

function VerifiedFileReadDetails(props: {
	sessionId: string;
	operationId: string;
	view: Extract<OperationDetailView, { kind: "file_read" }>;
}) {
	const { view } = props;
	// The stored preview is exactly what the model saw. Only when the detail copy was cut
	// is the same byte range re-read from the current file (verified by hash).
	const needFull = Boolean(view.preview_omitted);
	const [full, setFull] = useState<{ status: "loading" | "unchanged" | "changed" | "unavailable" | "error"; text: string; reason?: string }>(
		{ status: needFull ? "loading" : "unchanged", text: needFull ? "" : (view.preview ?? "") },
	);
	useEffect(() => {
		if (!needFull) return;
		let cancelled = false;
		void (async () => {
			let offset = 0;
			let text = "";
			try {
				while (!cancelled) {
					const result = await readClient.currentFileRead(props.sessionId, props.operationId, offset);
					if (cancelled) return;
					if (result.status !== "ok" || result.view.kind !== "file_read" || !result.view.current_file) throw new Error("The full file could not be read.");
					const page = result.view.current_file;
					if (page.status !== "unchanged") { setFull({ status: page.status, text: "", reason: page.reason }); return; }
					text += page.text ?? "";
					setFull({ status: page.next_offset === undefined ? "unchanged" : "loading", text });
					if (page.next_offset === undefined) return;
					if (page.next_offset <= offset) throw new Error("The file read did not advance.");
					offset = page.next_offset;
				}
			} catch (error) {
				if (!cancelled) setFull({ status: "error", text: "", reason: error instanceof Error ? error.message : "The full file could not be read." });
			}
		})();
		return () => { cancelled = true; };
	}, [needFull, props.sessionId, props.operationId]);
	const path = view.target_path?.relative_path ?? view.target_path?.display_name;
	const text = full.text || view.preview || "";
	const rangeLabel = fileReadRangeText(view), bytesLabel = fileReadBytesText(view), requestLabel = fileReadRequestText(view);
	return <div className="file-read-detail-body">
		{path || rangeLabel ? <div className="muted file-read-path" data-file-read-range={rangeLabel}>{[path, rangeLabel, bytesLabel].filter(Boolean).join(" · ")}</div> : null}
		{requestLabel ? <div className="muted file-read-request">Requested: {requestLabel}</div> : null}
		{text ? <SourceCodeViewer code={text} language={sourceLanguageFromPath(path)} startLine={view.range?.start_line} jsonIncomplete={view.truncated || (needFull && full.status !== "unchanged")} /> : <p className="muted">No readable file content.</p>}
		{needFull && full.status === "loading" ? <p className="muted" role="status">Loading the recorded range from the current file…</p> : null}
		{needFull && ["changed", "unavailable", "error"].includes(full.status) ? <p className="muted" role="note">
			{full.reason} The text above is the recorded partial read.
			{view.preview_omitted ? view.preview_omitted_chars ? ` ${view.preview_omitted_chars} characters were omitted from the stored preview.` : " Additional content was omitted from the stored preview." : null}
		</p> : null}
		{view.error?.message ? <p className="inline-operation-error">{view.error.message}</p> : null}
	</div>;
}

function InputRequestDetail(props: {
	view: Extract<OperationDetailView, { kind: "input" }>;
}) {
	const view = props.view;
	if (view.request_state === "not_created") {
		return <div className="operation-detail-sections" data-testid="input-request-detail">
			<p className="muted">The question has not been asked yet.</p>
			<div className="detail-grid compact"><Detail label="Status" value={displayStatusText(view.status)} /></div>
		</div>;
	}
	return (
		<div className="operation-detail-sections" data-testid="input-request-detail">
			<DetailSection title="Question">
				<MessageContent text={view.question} />
				{view.question_omitted ? (
					<DetailLimitNote
						label="Question bounded"
						characters={view.question_omitted_chars}
					/>
				) : null}
				<div className="detail-grid compact">
					<Detail label="Answer label" value={view.answer_label} />
				</div>
			</DetailSection>
			<DetailSection title="Answer">
				{view.answer_present && view.answer_value !== undefined ? (
					<StructuredValue value={view.answer_value} />
				) : (
					<p className="muted">
						{view.status === "pending"
							? "Waiting for an answer."
							: view.status === "cancelled"
								? "This input request was cancelled."
								: "The answer is outside this Event boundary."}
					</p>
				)}
				{view.answer_value_omitted ? (
					<DetailLimitNote
						label="Answer bounded"
						characters={view.answer_value_omitted_chars}
						records={view.answer_value_omitted_records}
					/>
				) : null}
			</DetailSection>
		</div>
	);
}

function SearchDetail(props: {
	view: Extract<OperationDetailView, { kind: "search" }>;
}) {
	const view = props.view;
	const cwd = view.cwd_summary?.relative_path ?? view.cwd_summary?.display_name;
	const mode =
		view.search_kind === "grep"
			? view.regex
				? "regular expression"
				: "literal text"
			: "glob pattern";
	const resultNoun =
		view.search_kind === "glob"
			? view.match_count === 1
				? "path"
				: "paths"
			: view.match_count === 1
				? "match"
				: "matches";
	const resultLabel =
		view.match_count === undefined
			? undefined
			: `${view.match_count} ${resultNoun}${view.file_count === undefined ? "" : ` in ${view.file_count} file${view.file_count === 1 ? "" : "s"}`}`;
	return (
		<div className="operation-detail-sections">
			<DetailSection title="Input">
				<p className="search-query-summary">
					<code>{view.query ?? view.pattern ?? "Search"}</code> · {mode}
				</p>
				{cwd ||
				view.include_patterns?.length ||
				view.exclude_patterns?.length ||
				view.case_sensitive !== undefined ||
				view.ignore_mode ? (
					<details className="search-scope-details">
						<summary>Search scope</summary>
						<div className="detail-grid compact">
							<Detail label="Working directory" value={cwd} />
							<Detail
								label="Include"
								value={view.include_patterns?.join(", ")}
							/>
							<Detail
								label="Exclude"
								value={view.exclude_patterns?.join(", ")}
							/>
							<Detail
								label="Case"
								value={
									view.case_sensitive === undefined
										? undefined
										: view.case_sensitive
											? "Sensitive"
											: "Insensitive"
								}
							/>
							<Detail label="Ignore mode" value={view.ignore_mode} />
						</div>
					</details>
				) : null}
			</DetailSection>
			<DetailSection title="Result">
				{resultLabel ? (
					<p className="operation-record-count">{resultLabel}</p>
				) : null}
				{view.records?.length || view.truncated || view.records_truncated ? (
					<SearchResultList records={view.records ?? []} theme="classic" />
				) : (
					<p className="muted">
						{view.empty_result ? "Empty · No matches."
							: view.error?.message
							? "No result records were returned."
							: "No matches returned."}
					</p>
				)}
			</DetailSection>
			{view.error?.message || view.truncated || view.records_truncated ? (
				<DetailSection
					title="Diagnostics"
					tone={view.error?.message ? "danger" : undefined}
				>
					{view.error?.message ? <p>{view.error.message}</p> : null}
					<FailureLimitNote error={view.error} />
					{view.truncated ? (
						<p>The tool returned a bounded subset of the available results.</p>
					) : null}
					{view.records_truncated ? (
						<p>
							Detailed result list bounded
							{view.records_omitted
								? ` · ${view.records_omitted} records omitted`
								: ""}
							{view.detail_omitted_chars
								? ` · ${view.detail_omitted_chars} characters omitted`
								: ""}
							.
						</p>
					) : null}
				</DetailSection>
			) : null}
		</div>
	);
}

function TypeScriptDetail(props: {
	view: Extract<OperationDetailView, { kind: "typescript" }>;
}) {
	const view = props.view;
	return (
		<div className="operation-detail-sections">

			<DetailSection title="Result">
				<div className="detail-grid compact">
					<Detail label="Values written" value={view.result?.write_count} />
				</div>
				{view.result_value !== undefined ? (
					<StructuredValue value={view.result_value} />
				) : null}
				{view.result_value_omitted ? (
					<DetailLimitNote
						label="Structured result bounded"
						characters={view.result_value_omitted_chars}
						records={view.result_value_omitted_records}
					/>
				) : null}
			</DetailSection>
			{view.diagnostics ? (
				<DetailSection
					title="Diagnostics"
					tone={
						view.diagnostics.severity_counts.error > 0 ? "danger" : undefined
					}
				>
					<p>
						{view.diagnostics.count} diagnostics · Codes:{" "}
						{view.diagnostics.codes.join(", ") || "none"}
					</p>
					{view.diagnostics_value !== undefined ? (
						<StructuredValue value={view.diagnostics_value} />
					) : null}
					{view.diagnostics_value_omitted ? (
						<DetailLimitNote
							label="Diagnostic body bounded"
							characters={view.diagnostics_value_omitted_chars}
							records={view.diagnostics_value_omitted_records}
						/>
					) : null}
				</DetailSection>
			) : null}
			<details className="operation-input-disclosure"><summary>Execution input and source</summary>
				<p>
					<strong>Execution input</strong>
				</p>
				<StructuredValue value={view.input_value} />
				{view.input_value_omitted ? (
					<DetailLimitNote
						label="Execution input bounded"
						characters={view.input_value_omitted_chars}
						records={view.input_value_omitted_records}
					/>
				) : null}
				{view.source_preview ? (
					<SourceCodeViewer
						code={view.source_preview}
						language="typescript"
						formatKind="typescript-body"
						defaultView="formatted"
						sourceTruncated={view.source_truncated}
					/>
				) : null}
				{view.source_truncated ? (
					<p className="muted">Source preview truncated by detail policy.</p>
				) : null}
				<div className="detail-grid compact">
					<Detail label="Entrypoint" value={view.entrypoint} />
					<Detail label="Reads" value={view.reads_variables?.join(", ")} />
					<Detail label="Writes" value={view.writes_variables?.join(", ")} />
				</div>
			</details>
		</div>
	);
}

function IntrospectionDetail(props: {
	view: IntrospectionToolDetailView;
	openTab?: (tab: WebTab) => void;
}) {
	const view = props.view;
	if (view.result) return <IntrospectionResultView view={view} openTab={props.openTab} />;
	const records = view.records ?? [];
	const hasRecords = records.length > 0;
	const resultSummaryDuplicatesVisibleContent = Boolean(
		view.result_summary &&
			(sameVisibleText(view.result_summary, view.materialization_error) ||
				sameVisibleText(view.result_summary, view.validation?.message) ||
				records.some((record) =>
					jsonContainsVisibleText(record.value, view.result_summary as string),
				)),
	);
	const showSummaryAlongsideRecords = Boolean(
		hasRecords &&
			view.result_summary_omitted &&
			view.result_summary &&
			!resultSummaryDuplicatesVisibleContent,
	);
	return (
		<div className="operation-detail-sections introspection-operation-detail">
			{view.validation ? (
				<>
					<p className="inline-operation-error" role="alert">
						{view.validation.code ? `${view.validation.code}: ` : ""}
						{view.validation.message}
						{view.validation.path ? ` (${view.validation.path})` : ""}
					</p>
					{view.validation.message_omitted ? (
						<DetailLimitNote
							label="Validation message bounded"
							characters={view.validation.message_omitted_chars}
						/>
					) : null}
				</>
			) : null}
			<DetailSection title="Result">
				<p className="operation-record-count">
					{view.dataset_label} · {view.scope_label} · {records.length} detailed record
					{records.length === 1 ? "" : "s"}
				</p>
				{hasRecords ? (
					<ol className="introspection-result-list">
						{records.map((record) => (
							<li data-testid="introspection-record" key={record.ordinal}>
								<IntrospectionRecord value={record.value} />
							</li>
						))}
					</ol>
				) : (
					<p className="muted">
						{view.result_summary ?? "Detailed records are unavailable."}
					</p>
				)}
				{showSummaryAlongsideRecords ? (
					<p className="muted">
						<strong>Summary:</strong> {view.result_summary}
					</p>
				) : null}
				{view.result_summary_omitted ? (
					<DetailLimitNote
						label="Result summary bounded"
						characters={view.result_summary_omitted_chars}
					/>
				) : null}
			</DetailSection>
			{view.result_truncated ||
			view.evidence_truncated ||
			view.evidence_omitted ||
			view.materialization_error ? (
				<DetailSection
					title="Diagnostics"
					tone={view.materialization_error ? "danger" : undefined}
				>
					{view.materialization_error ? (
						<p className="inline-operation-error" role="alert">
							{view.materialization_error}
						</p>
					) : null}
					{view.materialization_error_omitted ? (
						<DetailLimitNote
							label="Materialization diagnostic bounded"
							characters={view.materialization_error_omitted_chars}
						/>
					) : null}
					{view.result_truncated ? (
						<p>
							{view.continuation_available
								? "More candidates remain; continue the query with its continuation cursor."
								: "The query result was limited before this detail was opened."}
						</p>
					) : null}
					{view.evidence_truncated && !view.evidence_omitted ? (
						<p>
							The inline preview was truncated; every materialized record is
							shown above.
						</p>
					) : null}
					{view.evidence_omitted ? (
						<DetailLimitNote
							label="Detailed records bounded"
							characters={view.evidence_omitted_chars}
							records={view.evidence_omitted_records}
						/>
					) : null}
				</DetailSection>
			) : null}
			<details className="operation-input-disclosure">
				<summary>Query details</summary>
				<div className="detail-grid compact">
					<Detail label="Data set" value={view.dataset_label} />
					<Detail label="Scope" value={view.scope_label} />
					<Detail label="Limit" value={view.limit} />
					<Detail label="Content" value={view.include_content} />
					{view.filters?.map((filter) => (
						<Detail
							key={filter.field}
							label={displayIntrospectionFilterLabel(filter.field)}
							value={String(filter.value)}
						/>
					))}
				</div>
				{view.reason ? (
					<p className="muted">
						<strong>Why:</strong> {view.reason}
					</p>
				) : null}
				{view.reason_omitted ? (
					<DetailLimitNote
						label="Reason bounded"
						characters={view.reason_omitted_chars}
					/>
				) : null}
			</details>
		</div>
	);
}

function StructuredValue(props: { value: JsonValue }) {
	if (props.value === null)
		return <span className="structured-scalar">null</span>;
	if (typeof props.value !== "object")
		return <span className="structured-scalar">{String(props.value)}</span>;
	if (Array.isArray(props.value)) {
		return (
			<ol className="structured-list">
				{props.value.map((value, index) => (
					<li key={index}>
						<StructuredValue value={value} />
					</li>
				))}
			</ol>
		);
	}
	return (
		<dl className="structured-record">
			{Object.entries(props.value).map(([key, value]) => (
				<div key={key}>
					<dt>{displayStatusText(key)}</dt>
					<dd>
						<StructuredValue value={readableToolFieldValue(key, value)} />
					</dd>
				</div>
			))}
		</dl>
	);
}

function CompactJsonResult(props: { value: JsonValue; incomplete?: boolean }) {
	if (props.incomplete) return <StructuredValue value={props.value} />;
	return props.value !== null && typeof props.value === "object"
		? <JsonTreeView value={props.value} label="Tool JSON result" />
		: <span className="structured-scalar">{String(props.value)}</span>;
}

function graphListResultRecords(
	toolId: string,
	value: JsonValue | undefined,
): JsonValue[] | undefined {
	if (toolId !== "tool:graph.list" || !isJsonRecord(value)) return undefined;
	return Array.isArray(value.graph_summaries)
		? value.graph_summaries
		: undefined;
}

function FlatJsonResultList(props: {
	records: readonly JsonValue[];
	testId: string;
}) {
	return (
		<ol className="introspection-result-list tool-result-list">
			{props.records.map((record, index) => (
				<li data-testid={props.testId} key={index}>
					<p className="structured-scalar">{readableToolValue(record)}</p>
				</li>
			))}
		</ol>
	);
}

function jsonContainsVisibleText(
	value: JsonValue | undefined,
	text: string,
): boolean {
	if (typeof value === "string") return sameVisibleText(value, text);
	if (value === undefined || value === null || typeof value !== "object")
		return false;
	return Array.isArray(value)
		? value.some((item) => jsonContainsVisibleText(item, text))
		: Object.values(value).some((item) => jsonContainsVisibleText(item, text));
}

function isJsonRecord(
	value: JsonValue | undefined,
): value is Record<string, JsonValue> {
	return (
		value !== undefined &&
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value)
	);
}

function WebFetchPageHeader(props: { page: WebFetchPage }) {
	const { title, source, href } = props.page;
	return (
		<div className="web-fetch-page" data-testid="web-fetch-page">
			{title ? <p className="web-fetch-title">{title}</p> : null}
			{href ? (
				<a
					className="web-fetch-source"
					href={href}
					rel="noreferrer noopener"
					target="_blank"
				>
					{source}
				</a>
			) : (
				<code className="web-fetch-source">{source}</code>
			)}
		</div>
	);
}

function GenericToolDetail(props: {
	view: Extract<OperationDetailView, { kind: "tool" }>;
}) {
	const view = props.view;
	const catalogText = teammateAvatarCatalogText(view);
	if (catalogText) return <p>{catalogText}</p>;
	if (view.tool_id === "tool:agent.spawn") return <AgentPromptDetails prompt={agentPromptForView(view)} />;
	const error = normalizedToolError(view);
	if (view.image)
		return (
			<>
				<ImageDetail image={view.image} error={error} />
				<FailureLimitNote
					error={{
						message_omitted: normalizedToolErrorOmission(view) !== undefined,
						message_omitted_chars: normalizedToolErrorOmission(view),
					}}
				/>
			</>
		);
	const result = readableToolResult(view, error);
	const excerptNotice = toolResultExcerptNotice(view);
	const selectedResultIsSummary =
		!sameVisibleText(result, view.ui_text) &&
		sameVisibleText(result, view.result_summary);
	const additionalResultSummary =
		view.result_summary_omitted &&
		view.result_summary &&
		!sameVisibleText(view.result_summary, result) &&
		!sameVisibleText(view.result_summary, error)
			? view.result_summary
			: undefined;
	const primaryValue = primaryToolResultValue(view);
	const structuredValue =
		primaryValue === undefined
			? undefined
			: omitRepeatedErrorText(primaryValue, error);
	const detailValue =
		view.detail_value === undefined
			? undefined
			: omitRepeatedErrorText(view.detail_value, error);
	const graphListRecords = graphListResultRecords(
		view.tool_id,
		structuredValue,
	);
	const parsedMcp = parseMcpToolId(view.tool_id);
	const mcpServer = view.mcp?.server_id ?? parsedMcp?.server;
	const mcpTool = view.mcp?.tool_name ?? parsedMcp?.tool;
	return (
		<div className={view.skill ? "tool-detail-stack skill-detail" : "operation-detail-sections"}>
			{mcpServer || mcpTool ? (
				<div className="mcp-identity-strip">
					<span className="mcp-identity-badge"><Plug size={12} aria-hidden="true" /> MCP</span>
					{mcpServer ? <span className="mcp-identity-field">Server <code>{mcpServer}</code></span> : null}
					{mcpTool ? <span className="mcp-identity-field">Tool <code>{mcpTool}</code></span> : null}
				</div>
			) : null}
			{error ? (
				<DetailSection title="Diagnostics" tone="danger" flat={Boolean(view.skill)}>
					<p className="structured-scalar">{error}</p>
					<FailureLimitNote
						error={{
							message_omitted: normalizedToolErrorOmission(view) !== undefined,
							message_omitted_chars: normalizedToolErrorOmission(view),
						}}
					/>
				</DetailSection>
			) : null}

			<DetailSection title={view.skill ? undefined : "Result"} flat={Boolean(view.skill)}>
				{result && (view.skill?.skill_action === "load" || view.skill?.mime === "text/markdown") ? (
					<MessageContent text={toolResultText(view, result) ?? result} />
				) : result ? (
					<p className="structured-scalar">
						{selectedResultIsSummary ? <strong>Summary: </strong> : null}
						{toolResultText(view, result)}
					</p>
				) : !error && structuredValue === undefined ? (
					<p className="muted">No readable result.</p>
				) : null}
				{excerptNotice ? <p className="muted" role="note">{excerptNotice}</p> : null}
				<McpImagePreviews images={view.mcp?.images} toolName={view.mcp?.tool_name} />
				{view.ui_text_omitted ? (
					<DetailLimitNote
						label="UI text bounded"
						characters={view.ui_text_omitted_chars}
					/>
				) : null}
				{additionalResultSummary ? (
					<p className="structured-scalar">
						<strong>Summary: </strong>
						{readableToolText(additionalResultSummary, view.result_summary_format)}
					</p>
				) : null}
				{view.result_summary_omitted ? (
					<DetailLimitNote
						label="Result summary bounded"
						characters={view.result_summary_omitted_chars}
					/>
				) : null}

				{graphListRecords ? (
					<FlatJsonResultList
						records={graphListRecords}
						testId="graph-list-record"
					/>
				) : structuredValue !== undefined && !view.skill ? (
					<CompactJsonResult value={structuredValue} incomplete={view.structured_value_omitted} />
				) : null}
				{view.structured_value_omitted ? (
					<DetailLimitNote
						label="Structured result bounded"
						characters={view.structured_value_omitted_chars}
						records={view.structured_value_omitted_records}
					/>
				) : null}
				{detailValue !== undefined ? (
					<details className="technical-metadata">
						<summary>Additional result detail</summary>
						<StructuredValue value={detailValue} />
					</details>
				) : null}
				{view.detail_value_omitted ? (
					<DetailLimitNote
						label="Additional result detail bounded"
						characters={view.detail_value_omitted_chars}
						records={view.detail_value_omitted_records}
					/>
				) : null}
			</DetailSection>

			<section className="tool-detail-section">
				<h3 className="tool-detail-caption">Input</h3>
					{view.input_value !== undefined ? (
						<StructuredValue value={view.input_value} />
					) : (
						<div className="detail-grid compact">
							<Detail
								label="Input"
								value={toolInvocationJsonSummaryText(view.input)}
							/>
							{view.skill ? (
								<Detail label="Skill" value={view.skill.skill_name} />
							) : null}
							{view.mcp ? (
								<Detail label="Server" value={view.mcp.server_id} />
							) : null}
						</div>
					)}
					{view.input_value_omitted ? (
						<DetailLimitNote
							label="Input body bounded"
							characters={view.input_value_omitted_chars}
							records={view.input_value_omitted_records}
						/>
					) : null}
					{view.skill?.skill_name_omitted ? (
						<DetailLimitNote
							label="Skill name bounded"
							characters={view.skill.skill_name_omitted_chars}
						/>
					) : null}
			</section>
			{view.skill || view.mcp || view.structured || primaryValue !== view.structured_value ? (
				<details className="technical-metadata">
					<summary>Result metadata</summary>
						{primaryValue !== view.structured_value && view.structured_value !== undefined ? <StructuredValue value={omitRepeatedErrorText(view.structured_value, error) ?? null} /> : null}
						<div className="detail-grid compact">
							{graphListRecords ? null : (
								<Detail
									label="Result data"
									value={toolInvocationJsonSummaryText(view.structured)}
								/>
							)}
							{view.skill ? (
								<Detail label="MIME" value={view.skill.mime} />
							) : null}
							{view.mcp ? (
								<Detail label="MCP tool" value={view.mcp.tool_name} />
							) : null}
						</div>
				</details>
			) : null}
		</div>
	);
}

export function runtimeCallResultClass(status: string): string {
	const normalized = status.toLowerCase();
	if (
		normalized === "success" ||
		normalized === "succeeded" ||
		normalized === "completed" ||
		normalized === "finished"
	) {
		return "ok";
	}
	if (
		normalized === "failure" ||
		normalized === "failed" ||
		normalized === "error"
	) {
		return "fail";
	}
	// Running is green, like every other running mark; a call not yet started stays yellow.
	if (normalized === "started" || displayRunStatus(normalized) === "running") return "run";
	if (normalized === "pending") return "warn";
	return "neutral";
}

export function inlineOperationSummary(
	operation: OperationDTO,
	view?: OperationDetailView,
): string {
	return view ? operationSummaryFor(view.kind, view, operation) : displayOperationSummary(operation);
}

function introspectionResultText(
	view: IntrospectionToolDetailView,
	resultSummary?: string,
): string | undefined {
	if (view.result_count === undefined) return resultSummary;
	const count = `${view.result_count} result${view.result_count === 1 ? "" : "s"}`;
	if (view.continuation_available) return `${count} (continuation available)`;
	return view.result_truncated ? `${count} (truncated)` : count;
}

export function InlineOperationDetails(props: InlineOperationDetailsProps) {
	const activeTheme = useTheme().theme;
	const theme = props.theme ?? activeTheme;
	const view = props.data.view;
	const budget = new ToolDropdownBudget();
	return operationDropdownFor(view.kind, view, props, budget, theme);
}

function IntrospectionDropdown(props: {
	openTab?: (tab: WebTab) => void;
	budget: ToolDropdownBudget;
	view: IntrospectionToolDetailView;
	resultSummary?: string;
}) {
	if (props.view.result) return <IntrospectionResultView view={props.view} openTab={props.openTab} />;
	const facts = [
		dropdownDetail(props.budget, "Data set", props.view.dataset_label),
		dropdownDetail(props.budget, "Scope", props.view.scope_label),
		dropdownDetail(
			props.budget,
			"Result",
			introspectionResultText(props.view, props.resultSummary),
		),
		dropdownDetail(props.budget, "Limit", props.view.limit),
		dropdownDetail(
			props.budget,
			"Content",
			props.view.include_content
				? displayStatusText(props.view.include_content)
				: undefined,
		),
		...(props.view.filters ?? []).map((filter) =>
			dropdownDetail(
				props.budget,
				displayIntrospectionFilterLabel(filter.field),
				String(filter.value),
			),
		),
	].filter(Boolean);
	const recordPreviews = (props.view.records ?? []).flatMap((record) => {
		const preview = consumeToolDropdownValue(props.budget, record.value);
		return preview.text
			? [{ ordinal: record.ordinal, text: preview.text }]
			: [];
	});
	const validationText = props.view.validation
		? `${props.view.validation.code ? `${props.view.validation.code}: ` : ""}${props.view.validation.message}${props.view.validation.path ? ` (${props.view.validation.path})` : ""}`
		: props.view.materialization_error;
	props.budget.addPersistedOmission({
		characters:
			props.view.validation?.message_omitted_chars ??
			props.view.materialization_error_omitted_chars,
	});
	const validation = props.budget.takeText(validationText, { record: true });
	const reason = props.budget.takeText(
		props.view.reason ? `Why: ${props.view.reason}` : undefined,
		{ record: true },
	);
	return (
		<div className="inline-operation-body">
			{facts.length ? <div className="detail-grid compact">{facts}</div> : null}
			{recordPreviews.length ? (
				<ol className="inline-result-list">
					{recordPreviews.map((record) => (
						<li key={record.ordinal}>
							<code>{record.text}</code>
						</li>
					))}
				</ol>
			) : null}
			{validation.text ? (
				<p className="inline-operation-error" role="alert">
					{validation.text}
				</p>
			) : null}
			{reason.text ? <p className="muted">{reason.text}</p> : null}
			<DropdownOmissionNote
				omission={props.budget.omission()}
				toolTruncated={
					props.view.result_truncated ||
					props.view.reason_omitted ||
					props.view.validation?.message_omitted ||
					props.view.result_summary_omitted ||
					props.view.materialization_error_omitted ||
					props.view.evidence_truncated ||
					props.view.evidence_omitted
				}
			/>
		</div>
	);
}

function displayIntrospectionFilterLabel(field: string): string {
	const label = displayStatusText(field).replace(/ (id|seq)$/, "");
	return label.charAt(0).toUpperCase() + label.slice(1);
}

type OperationViewKind = OperationDetailView["kind"];
type OperationViewFor<K extends OperationViewKind> = Extract<OperationDetailView, { kind: K }>;
type OperationDetailBodyProps = {
	data: OperationDetailDTO;
	shellConsole?: ShellConsoleText;
	openTab?: (tab: WebTab) => void;
};
type InlineOperationDetailsProps = {
	data: OperationDetailDTO;
	shellConsole?: ShellConsoleText;
	suppressImagePreview?: boolean;
	openTab?: (tab: WebTab) => void;
	/** Overrides the browser theme; used where no browser theme exists. */
	theme?: ThemeName;
};
type OperationViewDefinition<K extends OperationViewKind> = {
	detail: (view: OperationViewFor<K>, props: OperationDetailBodyProps) => ReactNode;
	dropdown: (view: OperationViewFor<K>, props: InlineOperationDetailsProps, budget: ToolDropdownBudget, theme: ThemeName) => ReactNode;
	summary: (view: OperationViewFor<K>, operation: OperationDTO) => string;
};

// Each surface owns its tool-subtype priority; the shared key only selects view.kind.
const OPERATION_VIEWS: { [K in OperationViewKind]: OperationViewDefinition<K> } = {
	file_change: {
		detail: (view) => {
			return <FileChangeOperationDetails view={view} />;
		},
		dropdown: (view, ignoredProps, budget) => {
			return <FileChangeDropdown budget={budget} view={view} />;
		},
		summary: (view, operation) => {
			return view.created
				? "Created file"
				: view.replacements !== undefined
					? `${view.replacements} replacements`
					: view.bytes_written !== undefined
						? `${view.bytes_written} bytes written`
						: displayOperationSummary(operation);
		},
	},
	shell: {
		detail: (view, props) => {
			return (
				<ShellDetail
					view={view}
					console={props.shellConsole}
					showTerminal={!view.process}
				/>
			);
		},
		dropdown: (view, props) => {
			return (
				<ShellDropdown
					data={props.data}
					view={view}
					console={props.shellConsole}
				/>
			);
		},
		summary: (view, operation) => {
			return shellOperationSummary(operation, view) ?? displayOperationSummary(operation);
		},
	},
	file_read: {
		detail: (ignoredView, props) => {
			return <FileReadDetails data={props.data} />;
		},
		dropdown: (view, props) => {
			return <FileReadDropdown data={props.data} view={view} />;
		},
		summary: (view, operation) => {
			return fileReadRangeText(view) ?? displayOperationSummary(operation);
		},
	},
	search: {
		detail: (view) => {
			return <SearchDetail view={view} />;
		},
		dropdown: (view, ignoredProps, budget, theme) => {
			budget.addPersistedOmission({
				characters: view.error?.message_omitted_chars,
			});
			const error = budget.takeText(view.error?.message, { record: true });
			// Matching rows are the useful preview. Scope metadata stays in Detailed;
			// consuming the shared record budget here could hide every actual match.
			const facts = (view.records?.length ? [] : searchDropdownFields(view))
				.map((fact) => dropdownDetail(budget, fact.label, fact.value))
				.filter(Boolean);
			const hasResultState = Boolean(
				view.records?.length || view.truncated || view.records_truncated,
			);
			return (
				<div className="inline-operation-body">
					{error.text ? (
						<p className="inline-operation-error">{error.text}</p>
					) : null}
					{facts.length ? (
						<div className="detail-grid compact">{facts}</div>
					) : null}
					{hasResultState || budget.omission() ? (
						<SearchResultList
							budget={budget}
							records={view.records ?? []}
							theme={theme}
							toolTruncated={view.truncated || view.records_truncated}
						/>
					) : !view.error?.message ? (
						<p className="muted">No matches returned.</p>
					) : null}
				</div>
			);
		},
		summary: (view, operation) => {
			return view.match_count !== undefined
				? `${view.match_count} matches`
				: displayOperationSummary(operation);
		},
	},
	agent: {
		detail: (view) => {
			return (
				<AgentPromptDetails prompt={agentPromptForView(view)} />
			);
		},
		dropdown: (view) => {
			return <AgentPromptDetails prompt={agentPromptForView(view)} compact />;
		},
		summary: (view, operation) => {
			return view.result_summary ?? displayOperationSummary(operation);
		},
	},
	typescript: {
		detail: (view) => {
			return <TypeScriptDetail view={view} />;
		},
		dropdown: (view, ignoredProps, budget) => {
			const { inputValue, source, diagnosticCodes, resultValue, diagnosticsValue, facts: selectedFacts } = takeTypeScriptDropdown(budget, view);
			const facts = selectedFacts.map((fact) => <Detail key={fact.label} {...fact} />);
			return (
				<div className="inline-operation-body">
					{diagnosticCodes.text ? (
						<p className="muted">{diagnosticCodes.text}</p>
					) : null}
					{resultValue.text ? (
						<pre className="output-preview">{resultValue.text}</pre>
					) : null}
					{diagnosticsValue.text ? (
						<pre className="output-preview">{diagnosticsValue.text}</pre>
					) : null}
					{inputValue.text ? (
						<details className="inline-structured-preview">
							<summary>Execution input</summary>
							<pre className="output-preview">{inputValue.text}</pre>
						</details>
					) : null}
					{source.text ? (
						<details className="inline-structured-preview"><summary>Source</summary><SourceCodeViewer code={source.text} language="typescript" /></details>
					) : null}
					{facts.length ? (
						<div className="detail-grid compact">{facts}</div>
					) : null}

					<DropdownOmissionNote
						omission={budget.omission()}
						toolTruncated={
							view.source_truncated ||
							view.input_value_omitted ||
							view.result_value_omitted ||
							view.diagnostics_value_omitted
						}
					/>
				</div>
			);
		},
		summary: operationSummaryFallback,
	},
	input: {
		detail: (view) => {
			return <InputRequestDetail view={view} />;
		},
		dropdown: (view, ignoredProps, budget) => {
			if (view.request_state === "not_created") {
				return <div className="inline-operation-body" data-testid="input-request-detail">
					<p className="muted">The question has not been asked yet.</p>
					<div className="detail-grid compact">{dropdownDetail(budget, "Status", displayStatusText(view.status))}</div>
				</div>;
			}
			const question = budget.takeText(view.question, { record: true });
			const answer = consumeToolDropdownValue(budget, view.answer_value);
			budget.addPersistedOmission({
				characters:
					(view.question_omitted_chars ?? 0) +
					(view.answer_value_omitted_chars ?? 0),
				records: view.answer_value_omitted_records,
			});
			return (
				<div className="inline-operation-body" data-testid="input-request-detail">
					{question.text ? <p>{question.text}</p> : null}
					<div className="detail-grid compact">
						{dropdownDetail(budget, "Status", displayStatusText(view.status))}
					</div>
					{answer.text ? <pre className="output-preview">{answer.text}</pre> : null}
					<DropdownOmissionNote
						omission={budget.omission()}
						toolTruncated={
							view.question_omitted || view.answer_value_omitted
						}
					/>
				</div>
			);
		},
		summary: (view) => {
			if (view.request_state === "not_created") return "The question has not been asked yet.";
			return view.status === "pending"
				? "Waiting for input"
				: view.status === "answered"
					? "Input answered"
					: "Input cancelled";
		},
	},
	tool: {
		detail: (view, props) => {
			if (view.tool_id === "tool:graph.create") {
				return <div className="operation-detail-sections" data-testid="graph-create-detail">
					<DetailSection title="Graph JSON">
						{view.graph_create_input !== undefined
							? <SourceCodeViewer code={JSON.stringify(view.graph_create_input, null, 2)} language="json" />
							: <p className="muted">Submitted Graph input is unavailable.</p>}
					</DetailSection>
					{view.error?.message ? <DetailSection title="Diagnostics" tone="danger">
						<p>{view.error.message}</p><FailureLimitNote error={view.error} />
					</DetailSection> : null}
				</div>;
			}
			if (view.introspection)
				return <IntrospectionDetail view={view.introspection} openTab={props.openTab} />;

			return <GenericToolDetail view={view} />;
		},
		dropdown: (view, props, budget, theme) => {
			const catalogText = teammateAvatarCatalogText(view);
			if (catalogText) return <div className="inline-operation-body"><p>{catalogText}</p></div>;
			if (view.image) {
				const error = normalizedToolError(view);
				budget.addPersistedOmission({
					characters: normalizedToolErrorOmission(view),
				});
				return (
					<div className="inline-operation-body">
						<ImageDropdown image={view.image} error={error} showPreview={!props.suppressImagePreview} />
						<DropdownOmissionNote omission={budget.omission()} />
					</div>
				);
			}

			if (view.tool_id === "tool:agent.spawn") return <AgentPromptDetails prompt={agentPromptForView(view)} compact />;
			if (view.introspection)
				return (
					<IntrospectionDropdown
						budget={budget}
						openTab={props.openTab}
						view={view.introspection}
						resultSummary={view.result_summary}
					/>
				);
			const excerptNotice = toolResultExcerptNotice(view);
			const {
				error,
				visibleError,
				visibleSummary,
				rendererFacts: selectedRendererFacts,
				inputPreview,
				structuredPreview,
				detailPreview,
			} = takeGenericToolDropdown(view, budget);
			const rendererFacts = selectedRendererFacts.map((fact) => <Detail key={fact.label} {...fact} />);
			// Notebook only re-lays out the same budgeted summary; Classic keeps it as text.
			const fetchPage =
				theme === "notebook"
					? notebookWebFetchPage(view, visibleSummary, error)
					: undefined;
			return (
				<div className="inline-operation-body">
					{fetchPage ? (
						<WebFetchPageHeader page={fetchPage} />
					) : visibleSummary.text && (view.skill?.skill_action === "load" || view.skill?.mime === "text/markdown") ? (
						<MessageContent text={visibleSummary.text} />
					) : visibleSummary.text ? (
						<p className="structured-scalar">{visibleSummary.text}</p>
					) : !error && !structuredPreview.text ? (
						<p className="muted">No readable result summary.</p>
					) : null}
					{props.suppressImagePreview ? null : <McpImagePreviews images={view.mcp?.images} toolName={view.mcp?.tool_name} />}
					{rendererFacts.length ? (
						<div className="detail-grid compact">{rendererFacts}</div>
					) : null}
					{inputPreview.text ? (
						<details className="inline-structured-preview">
							<summary>Input preview</summary>
							<pre className="output-preview">{inputPreview.text}</pre>
						</details>
					) : null}
					{structuredPreview.text ? (
						<div className="inline-structured-preview">
							<pre
								className={
									fetchPage
										? "output-preview web-fetch-excerpt"
										: "output-preview"
								}
							>
								{structuredPreview.text}
							</pre>
						</div>
					) : null}
					{detailPreview.text ? (
						<details className="inline-structured-preview">
							<summary>Additional result preview</summary>
							<pre className="output-preview">{detailPreview.text}</pre>
						</details>
					) : null}
					{visibleError.text ? (
						<p className="inline-operation-error" role="alert">
							{visibleError.text}
						</p>
					) : null}
					{excerptNotice ? <p className="muted" role="note">{excerptNotice}</p> : null}
					<DropdownOmissionNote
						omission={budget.omission()}
						toolTruncated={
							view.ui_text_omitted ||
							view.result_summary_omitted ||
							view.input_value_omitted ||
							view.structured_value_omitted ||
							view.detail_value_omitted
						}
					/>
				</div>
			);
		},
		summary: (view, operation) => {
			const catalogText = teammateAvatarCatalogText(view);
			if (catalogText) return catalogText;
			if (view.introspection)
				return (
					introspectionResultText(view.introspection, view.result_summary) ??
					displayOperationSummary(operation)
				);

			const error = normalizedToolError(view);
			return (
				toolResultText(view, readableToolResult(view, error)) ??
				(error ? "Tool failed" : displayOperationSummary(operation))
			);
		},
	},
	model_debug: {
		detail: operationDetailFallback,
		dropdown: operationDropdownFallback,
		summary: operationSummaryFallback,
	},
	generic: {
		detail: operationDetailFallback,
		dropdown: operationDropdownFallback,
		summary: operationSummaryFallback,
	},
};

// Keep the mapped kind/view correlation through dispatch, without casting the DTO union.
function operationDetailFor<K extends OperationViewKind>(kind: K, view: OperationViewFor<K>, props: OperationDetailBodyProps): ReactNode {
	const renderer = OPERATION_VIEWS[kind]?.detail ?? operationDetailFallback;
	return renderer(view, props);
}
function operationDropdownFor<K extends OperationViewKind>(kind: K, view: OperationViewFor<K>, props: InlineOperationDetailsProps, budget: ToolDropdownBudget, theme: ThemeName): ReactNode {
	const renderer = OPERATION_VIEWS[kind]?.dropdown ?? operationDropdownFallback;
	return renderer(view, props, budget, theme);
}
function operationSummaryFor<K extends OperationViewKind>(kind: K, view: OperationViewFor<K>, operation: OperationDTO): string {
	const renderer = OPERATION_VIEWS[kind]?.summary ?? operationSummaryFallback;
	return renderer(view, operation);
}
function operationDetailFallback(ignoredView: OperationDetailView, props: OperationDetailBodyProps) {
	return (
		<DetailSection title="Result">
			<p>
				{props.data.summary || displayOperationSummary(props.data.operation)}
			</p>
		</DetailSection>
	);
}
function operationDropdownFallback(ignoredView: OperationDetailView, props: InlineOperationDetailsProps, budget: ToolDropdownBudget) {
	const fallback = budget.takeText(
		props.data.summary || displayOperationSummary(props.data.operation),
		{ record: true },
	);
	return (
		<div className="inline-operation-body">
			{fallback.text ? <p>{fallback.text}</p> : null}
			<DropdownOmissionNote omission={budget.omission()} />
		</div>
	);
}
function operationSummaryFallback(ignoredView: OperationDetailView, operation: OperationDTO): string {
	return displayOperationSummary(operation);
}
