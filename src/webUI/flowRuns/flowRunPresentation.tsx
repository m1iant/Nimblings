import { readQueryFn } from "../data/readQueryAttempt";
import { RelativeTime } from "../components/relativeTime";
import { ConsoleOutput } from "../operations/consoleOutput";
import { type ShellConsoleText, useShellConsoleTextByOperation } from "../operations/useShellConsoleOutput";
import { type JsonValue } from "../../core";
import { JsonValueView } from "../components/jsonTreeView";
import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
	type FlowRunPageDTO,
	type FlowRunSummaryDTO,
	type FlowRunInputPresentationDTO,
	type FlowRunNodeAttemptDTO,
	type FlowRunNodeVisitDTO,
	type FlowRunOutputPresentationDTO,
	type NodeFailureDTO,
} from "../../server";
import { type GraphVisualNodeDTO } from "../../graphCanvas";
import { InputRequestAnswerForm, flowRunInputAsAnswerRequest } from "./flowRunInput";
import { BlockedAINodeList } from "../graphs/blockedAINodes";
import { MessageContent } from "../components/messageMarkdown";
import { type WebTab } from "../navigation/tab";
import { openFlowRunOutputTab, openOperationTab, openVariableTab } from "../navigation/openTab";
import { displayStatusText, isTerminalFlowRunStatus } from "../components/statusText";
import { FlowRunRestartButton } from "./pageFlowRun";
import { GeneratedImagePreview } from "../operations/pageOperationImage";
import { jsonDocumentValue, SourceCodeViewer } from "../components/sourceCodeViewer";
import { VariableValueView } from "../components/variableValueView";
import { readContentText } from "../data/readClient";
import { exhaustedNoticeText } from "../sessions/sessionStopView";
import { Detail } from "../components/detailItem";
import { ShellCommandCode } from "../operations/shellCommandCode";

/** Old prose-redacted JSON can contain a bare [redacted] token. Keep it redacted. */
export function parseJsonWithBareRedactions(text: string): { value: unknown; normalizedRedaction?: true } | undefined {
	try { return { value: JSON.parse(text) }; } catch { /* Try only the known display placeholder. */ }
	let quoted = false;
	let escaped = false;
	let normalized = "";
	let changed = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (!quoted && text.startsWith("[redacted]", i)) {
			normalized += '"[redacted]"';
			i += "[redacted]".length - 1;
			changed = true;
			continue;
		}
		normalized += char;
		if (quoted && escaped) escaped = false;
		else if (quoted && char === "\\") escaped = true;
		else if (char === '"') quoted = !quoted;
	}
	if (!changed) return undefined;
	try { return { value: JSON.parse(normalized), normalizedRedaction: true }; } catch { return undefined; }
}


type ShellOutputRecord = Record<string, unknown> & {
	command_display: string; cwd: string | null; exit_code: number | null; duration_ms: number;
	stdout_preview: string; stderr_preview: string;
};

function shellRecord(value: unknown): value is ShellOutputRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return typeof record.command_display === "string" && (record.cwd === null || typeof record.cwd === "string") &&
		(record.exit_code === null || typeof record.exit_code === "number") && typeof record.duration_ms === "number" &&
		typeof record.stdout_preview === "string" && typeof record.stderr_preview === "string";
}

/** The existing content route separates readable text from data with a final JSON fence. */
export function splitFlowRunOutput(text: string, nodeKind?: string): { text: string; execution?: ShellOutputRecord; data?: unknown } {
	const start = text.lastIndexOf("\n\n```json\n");
	if (start < 0) return { text };
	const match = /^\n\n```json\n([\s\S]*)\n```\s*$/.exec(text.slice(start));
	if (!match) return { text };
	let data: unknown;
	try { data = JSON.parse(match[1]); } catch { return { text }; }
	// A business object with similar keys is still business data in an AINode.
	if ((nodeKind === "ShellNode" || nodeKind === "ToolNode") && shellRecord(data))
		return { text: text.slice(0, start), execution: data };
	return { text: text.slice(0, start), data };
}

/** Per-stream captures can retain more than the combined model-facing text.
 * Show those captures once; keep any unaccounted-for readable text reachable.
 * Coverage is deliberately conservative: uncertain interleaving keeps its source. */
export function shellOutputStreams(text: string, record: ShellOutputRecord) {
	const streams = [record.stdout_preview, record.stderr_preview].filter(stream => stream.length > 0);
	const combined = text.trimEnd();
	let covered = combined === streams.join("").trimEnd() || combined === streams.join("\n").trimEnd();
	// The combined model buffer has a smaller budget than an individual stream.
	// Only a complete single capture can prove that its exact head/tail and omitted
	// byte count cover the shortened model text. Repeated lines are not a proof.
	if (!covered && streams.length === 1 && !record.stdout_truncated && !record.stderr_truncated) {
		const match = /^([\s\S]*)\n\.\.\.\[truncated (\d+) byte\(s\)\]\.\.\.\n([\s\S]*)$/.exec(combined);
		const whole = streams[0].trimEnd();
		const bytes = (value: string) => new TextEncoder().encode(value).length;
		covered = Boolean(match && whole.startsWith(match[1]) && whole.endsWith(match[3]) && bytes(whole) === bytes(match[1]) + Number(match[2]) + bytes(match[3]));
	}
	return { stdout: record.stdout_preview, stderr: record.stderr_preview, additional: covered ? undefined : text };
}

export function FlowRunExecutionDetails({ record }: { record: ShellOutputRecord }) {
	const known = new Set(["command_display", "cwd", "exit_code", "duration_ms", "mode", "shell", "signal", "stdout_preview", "stderr_preview", "stdout_bytes", "stderr_bytes", "stdout_truncated", "stderr_truncated", "timed_out"]);
	const extra = Object.fromEntries(Object.entries(record).filter(([key]) => !known.has(key)));
	return <details className="flow-execution-details">
		<summary>Execution details</summary>
		<ShellCommandCode command={record.command_display} />
		<div className="detail-grid compact">
			<Detail label="Working directory" value={record.cwd ?? "Not specified"} />
			<Detail label="Exit" value={record.exit_code ?? "Not recorded"} />
			<Detail label="Duration" value={`${record.duration_ms} ms`} />
			{record.timed_out === true ? <Detail label="Timeout" value="Timed out" /> : null}
			{["mode", "shell", "signal"].map(key => record[key] !== null && record[key] !== undefined ? <Detail key={key} label={key} value={String(record[key])} /> : null)}
			{["stdout", "stderr"].map(stream => typeof record[`${stream}_bytes`] === "number" ? <Detail key={stream} label={`${stream} size`} value={`${record[`${stream}_bytes`]} bytes`} /> : null)}
		</div>
		{Object.keys(extra).length ? <SourceCodeViewer code={JSON.stringify(extra, null, 2)} language="json" /> : null}
	</details>;
}


type FlowRunCardFacts = Pick<FlowRunSummaryDTO,
	"session_id" | "flow_run_id" | "graph_id" | "graph_version_id" | "latest_error" | "recovery" | "actions" | "captain_notice_delivery_exhausted"> & {
	presentation?: FlowRunSummaryDTO["presentation"] & { visits?: NonNullable<FlowRunPageDTO["presentation"]>["visits"] };
};

/** True when any attempt still accrues time, so a page needs a ticking clock. */
export function flowRunHasLiveAttempt(flowRun: FlowRunPageDTO): boolean {
	if (isTerminalFlowRunStatus(flowRun.flow_status)) return false;
	return (flowRun.presentation?.visits ?? []).some((visit) =>
		visit.attempts.some(
			(attempt) =>
				attempt.duration_ms === undefined &&
				(attempt.symbol === "running" || attempt.symbol === "waiting"),
		),
	);
}

export function flowRunHeading(flowRun: { presentation?: Pick<NonNullable<FlowRunPageDTO["presentation"]>, "graph_name" | "run_index"> }): string {
	return flowRun.presentation
		? `${flowRun.presentation.graph_name} · FlowRun ${flowRun.presentation.run_index}`
		: "FlowRun";
}

export function flowRunStateLabel(
	flowRun: Pick<FlowRunPageDTO, "flow_status" | "control_state" | "presentation">,
): string {
	const status = flowRun.control_state ?? flowRun.flow_status;
	if (status !== "succeeded") return displayStatusText(status);
	// With several EndNodes the one reached names how the run ended.
	const end = flowRun.presentation?.reached_end;
	return end?.of_several ? `Ended: ${end.label}` : "Execution completed";
}

/**
 * `pending`: only open questions with their answer form (top of the page and
 * Captain card). `history`: every answered or cancelled question inside one
 * collapsed `<details>`. `latest`: the single most recent answered or
 * cancelled question, for the Captain card.
 */
type FlowRunQuestionsMode = "pending" | "history" | "latest";

export function FlowRunQuestions(props: {
	flow: FlowRunCardFacts;
	openTab: (tab: WebTab) => void;
	mode?: FlowRunQuestionsMode;
}) {
	const mode = props.mode ?? "pending";
	const all = props.flow.presentation?.input_requests ?? [];
	const inputs =
		mode === "pending"
			? all.filter((input) => input.status === "pending")
			: mode === "latest"
				? all.filter((input) => input.status !== "pending").slice(-1)
				: all.filter((input) => input.status !== "pending");
	if (inputs.length === 0) return null;
	const cards = inputs.map((input) => (
		<FlowRunQuestionCard
			key={input.input_request_id}
			flow={props.flow}
			input={input}
			openTab={props.openTab}
		/>
	));
	if (mode === "history")
		return (
			<details
				className="flow-answered-history"
				aria-label="Answered questions"
			>
				<summary>Answered questions ({inputs.length})</summary>
				<section className="flow-questions">{cards}</section>
			</details>
		);
	return (
		<section className="flow-questions" aria-label="Questions and answers">
			{cards}
		</section>
	);
}

function FlowRunQuestionCard(props: {
	flow: FlowRunCardFacts;
	input: FlowRunInputPresentationDTO;
	openTab: (tab: WebTab) => void;
}) {
	const { input } = props;
	return (
		<section className={`flow-question ${input.status}`}>
			{input.status === "pending" ? (
				<InputRequestAnswerForm
					sessionId={props.flow.session_id}
					input={flowRunInputAsAnswerRequest(input)}
					openTab={props.openTab}
					presentation="conversation"
				/>
			) : (
				<>
					<div className="eyebrow">
						{input.status === "answered" ? "Answered" : "Question cancelled"}
						{input.answered_at ? (
							<>
								{" · "}
								<RelativeTime value={input.answered_at} />
							</>
						) : null}
					</div>
					<MessageContent text={input.question} />
					{input.status === "answered" ? (
						<div className="flow-answer">
							<MessageContent
								text={input.answer_preview?.text ?? "Answer recorded."}
							/>
							{input.answer_preview?.truncated ? (
								<>
									<p className="muted">
										Additional answer content is outside this preview.
									</p>
									<button
										type="button"
										className="text-button"
										onClick={() =>
											props.openTab(
												openOperationTab(
													input.input_request_id,
													"Answer details",
												),
											)
										}
									>
										Open answer details
									</button>
								</>
							) : null}
						</div>
					) : null}
				</>
			)}
		</section>
	);
}

export function FlowRunAttention(props: {
	flow: FlowRunCardFacts;
	openTab: (tab: WebTab) => void;
}) {
	return (
		<>
			{props.flow.latest_error?.message && !props.flow.recovery?.needed ? (
				<div className="flow-failure" role="alert">
					<FlowRunFailureMessage error={props.flow.latest_error} />
				</div>
			) : null}
			{props.flow.captain_notice_delivery_exhausted ? (
				<p className="muted" role="status" data-testid="flow-notice-exhausted">{exhaustedNoticeText("the end of this FlowRun, sent to Captain")}</p>
			) : null}
			<BlockedAINodeList items={props.flow.presentation?.blocked_ai_nodes} openTab={props.openTab} />
			<FlowRunQuestions
				flow={props.flow}
				openTab={props.openTab}
				mode="pending"
			/>
			<FlowRunRestartButton
				sessionId={props.flow.session_id}
				flow={props.flow}
				openTab={props.openTab}
			/>
		</>
	);
}

export function FlowRunOutputs(props: { flow: FlowRunCardFacts; showEmpty?: boolean }) {
	const outputs = props.flow.presentation?.outputs;
	if (!outputs) return props.showEmpty ? <p className="flow-no-output muted">Output information is unavailable for this run.</p> : null;
	if (outputs.length === 0) return props.showEmpty ? <p className="flow-no-output muted">{("flow_status" in props.flow && isTerminalFlowRunStatus(String(props.flow.flow_status))) ? "No output was published in this FlowRun." : "No published output yet."}</p> : null;
	// Ordinal + content clue only disambiguates several same-label outputs; a single output keeps its label.
	const sharedLabel = flowRunOutputsShareLabel(outputs) ? outputs[0]?.label : undefined;
	return (
		<section className="flow-results" aria-label="Outputs">
			<h3>Outputs <span className="muted">{outputs.length}{sharedLabel ? ` · ${sharedLabel}` : ""}</span></h3>
			{outputs.map((output, index) => {
				const source = props.flow.presentation?.visits?.flatMap(visit => visit.attempts.map(attempt => ({ visit, attempt })))
					.find(({ attempt }) => attempt.output?.node_result_id === output.source_node_result_id);
				return <FlowRunOutput key={output.output_emission_id} sessionId={"session_id" in props.flow ? String(props.flow.session_id) : undefined} nodeKind={source?.visit.node_kind} shellToolInvocationId={source?.attempt.shell_tool_invocation_id} output={output} summaryTitle={outputs.length > 1 ? flowRunOutputSummaryTitle(outputs, index) : undefined} clue={outputs.length > 1 ? undefined : (jsonClue(output.text) ?? undefined)} />;
			})}
		</section>
	);
}

function flowRunOutputsShareLabel(outputs: readonly FlowRunOutputPresentationDTO[]): boolean {
	return outputs.length > 1 && outputs.every((output) => output.label === outputs[0]?.label);
}

/**
 * The summary title of one of several outputs: its ordinal, then its label, or a content
 * clue when every output carries the same label. A single output shows only its label and
 * never passes through here. Exported so acceptance checks state the same rule.
 */
export function flowRunOutputSummaryTitle(outputs: readonly FlowRunOutputPresentationDTO[], index: number): string {
	const output = outputs[index];
	if (!output) throw new Error(`flow_output_index_out_of_range: ${index}`);
	if (outputs.length === 1) return output.label;
	return `${index + 1}. ${flowRunOutputsShareLabel(outputs) ? outputClue(output, outputs) : output.label}`;
}

/** Compact one-line clue for JSON output bodies: top-level keys and brief values, never a bare brace. */
function jsonClue(text: string): string | undefined {
	const trimmed = text.trim();
	if (!/^[[{]/.test(trimmed)) return undefined;
	let value: unknown;
	try { value = JSON.parse(trimmed); } catch { return undefined; }
	const brief = (item: unknown): string =>
		Array.isArray(item) ? `[${item.length} items]`
		: item && typeof item === "object" ? "{…}"
		: typeof item === "string" ? JSON.stringify(item.length > 24 ? `${item.slice(0, 24)}…` : item)
		: String(item);
	if (Array.isArray(value)) return value.length ? `[${value.length} items] ${brief(value[0])}` : "[]";
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) return "{}";
		return `{ ${entries.slice(0, 3).map(([key, item]) => `${key}: ${brief(item)}`).join(", ")}${entries.length > 3 ? ", …" : ""} }`;
	}
	return brief(value);
}

function outputClue(output: FlowRunOutputPresentationDTO, outputs: readonly FlowRunOutputPresentationDTO[]): string {
	const lines = (text: string) => {
		const json = jsonClue(text);
		if (json !== undefined) return [json];
		return text.split("\n").slice(0, 12)
			.map((line) => line.trim().replace(/^#{1,6}\s*/, "").replace(/^[-*]\s*/, ""))
			.filter((line) => line && !/^[[\]{}(),;]+$/.test(line));
	};
	const own = lines(output.text);
	const otherLines = new Set(outputs.filter((item) => item.output_emission_id !== output.output_emission_id).flatMap((item) => lines(item.text)));
	const clue = own.find((line) => !otherLines.has(line)) ?? own[0] ?? "No text preview";
	return clue.length > 72 ? `${clue.slice(0, 72)}…` : clue;
}

export function FlowRunOutput(props: { sessionId?: string; nodeKind?: string; shellToolInvocationId?: string; output: FlowRunOutputPresentationDTO; summaryTitle?: string; clue?: string }) {
	const { output } = props;
	const [fullLoaded, setFullLoaded] = useState(false);
	const shellConsole = useShellConsoleTextByOperation(props.sessionId ?? "", props.sessionId ? props.shellToolInvocationId : undefined);
	return (
		<details className="flow-output">
			<summary data-clue={props.summaryTitle ? undefined : props.clue}>{props.summaryTitle ? <span className="flow-output-summary-title">{props.summaryTitle}</span> : output.label}{output.truncated && !fullLoaded ? <span className="muted"> · Partial preview</span> : null}</summary>
			<FlowRunOutputContent nodeKind={props.nodeKind} shellConsole={shellConsole} text={output.text} truncated={output.truncated} contentUrl={output.content_url} isJson={output.value_kind === "json"} onFullLoaded={setFullLoaded} />
			{output.artifacts.map((artifact) =>
				artifact.kind === "image" ? (
					<GeneratedImagePreview
						key={artifact.artifact_id}
						url={artifact.content_url}
						alt={artifact.label}
					/>
				) : (
					<a
						className="flow-artifact-link"
						key={artifact.artifact_id}
						href={artifact.content_url}
						target="_blank"
						rel="noreferrer"
					>
						<ExternalLink size={14} /> {artifact.label}
					</a>
				),
			)}
		</details>
	);
}

/**
 * How an output body renders: a JSON document tree (with its formatted source on demand),
 * formatted JSON source when the value has no tree (a scalar, or incomplete JSON), or the
 * text as message Markdown. Exported so acceptance checks expect exactly this rendering.
 */
export function flowRunOutputBodyPlan(text: string, isJson: boolean, incomplete = false):
	| { kind: "tree"; value: JsonValue; code: string; normalizedRedaction?: true }
	| { kind: "source"; code: string }
	| { kind: "markdown"; text: string } {
	let formatted: string | undefined;
	let normalizedRedaction: true | undefined;
	if (isJson || /^[\s]*[\[{]/.test(text)) {
		try {
			const visible = parseJsonWithBareRedactions(text);
			if (!visible) return { kind: "markdown", text };
			const parsed = visible.value;
			normalizedRedaction = visible.normalizedRedaction;
			if (isJson || (parsed !== null && typeof parsed === "object"))
				formatted = JSON.stringify(parsed, null, 2);
		} catch { /* Preserve non-JSON output as text. */ }
	}
	if (formatted === undefined) return { kind: "markdown", text };
	const document = jsonDocumentValue(formatted, "json", incomplete);
	return document ? { kind: "tree", value: document.value, code: formatted, ...(normalizedRedaction ? { normalizedRedaction } : {}) } : { kind: "source", code: formatted };
}

/** Output text as message Markdown, or JSON as a tree / source. */
export function FlowRunOutputBody(props: { text: string; isJson?: boolean; incomplete?: boolean; nodeKind?: string; shellConsole?: ShellConsoleText }) {
	const parts = props.incomplete ? { text: props.text } : splitFlowRunOutput(props.text, props.nodeKind);
	// The command's own console output (colored, arrival order) when it was kept; else the plain handoff text.
	const shell = parts.execution
		? props.shellConsole ? { text: props.shellConsole.text } : shellConsoleText(parts.text, parts.execution)
		: undefined;
	return <>
		{/* A Shell command's output reads as in a console: stdout and stderr in arrival order, never as Markdown. */}
		{shell ? <>
			{shell.text.trim() ? <ConsoleOutput text={shell.text} /> : <p className="muted">No text output.</p>}
			{shell.separate ? <details className="flow-execution-details"><summary>Separate stdout and stderr captures</summary>
				<p className="muted">The output above is in arrival order; these captures keep more of each stream.</p>
				{shell.separate.stdout.trim() ? <ConsoleOutput text={shell.separate.stdout} label="stdout" /> : null}
				{shell.separate.stderr.trim() ? <ConsoleOutput text={shell.separate.stderr} label="stderr" /> : null}
			</details> : null}
		</> : parts.text.trim() ? <FlowRunOutputText text={parts.text} isJson={props.isJson} incomplete={props.incomplete} /> : <p className="muted">No text output.</p>}
		{parts.data !== undefined ? <section aria-label="Result data">{parts.data !== null && typeof parts.data === "object"
			// An object or array: the JSON tree (values written without quotes) with its View source switch.
			? <SourceCodeViewer code={JSON.stringify(parts.data, null, 2)} language="json" />
			// The empty string, null and a string holding JSON keep their markers.
			: <JsonValueView value={parts.data as JsonValue} label="Result data JSON" />}</section> : null}
		{parts.execution ? <>
			{parts.execution.stdout_truncated || parts.execution.stderr_truncated ? <p className="muted" role="note">{parts.execution.stdout_truncated ? "Standard output was truncated by the command capture. " : ""}{parts.execution.stderr_truncated ? "Error output was truncated by the command capture." : ""}</p> : null}
			<FlowRunExecutionDetails record={parts.execution} />
		</> : null}
	</>;
}

/**
 * The text of a ShellNode's output: its arrival-order text, or a single
 * complete stream that covers a shortened arrival-order text. Separate
 * captures that hold more than the arrival-order text stay reachable.
 */
function shellConsoleText(text: string, record: NonNullable<ReturnType<typeof splitFlowRunOutput>["execution"]>) {
	const streams = shellOutputStreams(text, record);
	const nonEmpty = [streams.stdout, streams.stderr].filter((stream) => stream.length > 0);
	if (streams.additional === undefined && nonEmpty.length === 1) return { text: nonEmpty[0] };
	return { text, ...(streams.additional !== undefined && nonEmpty.length > 0 ? { separate: { stdout: streams.stdout, stderr: streams.stderr } } : {}) };
}

function FlowRunOutputText(props: { text: string; isJson?: boolean; incomplete?: boolean }) {
	const plan = flowRunOutputBodyPlan(props.text, Boolean(props.isJson), Boolean(props.incomplete));
	return <>
		{plan.kind === "markdown" ? <MessageContent text={plan.text} /> : <SourceCodeViewer code={plan.code} language="json" jsonIncomplete={props.incomplete} />}
		{plan.kind === "tree" && plan.normalizedRedaction ? <>
			<p className="muted" role="note">Redacted values are shown as “[redacted]”; their original content is unavailable.</p>
			<details className="flow-execution-details"><summary>Received text</summary><pre className="code-preview">{props.text}</pre></details>
		</> : null}
	</>;
}

export function FlowRunOutputContent(props: { nodeKind?: string; shellConsole?: ShellConsoleText; text: string; truncated: boolean; contentUrl?: string; isJson?: boolean; onFullLoaded?: (loaded: boolean) => void }) {
	const [requested, setRequested] = useState(false);
	const content = useQuery({
		queryKey: ["read", "flow-output-content", props.contentUrl],
		queryFn: readQueryFn(({ signal, timeoutMs }) => readContentText(props.contentUrl ?? "", signal, timeoutMs)),
		enabled: requested && Boolean(props.contentUrl),
		retry: false,
	});
	const fullText = content.data;
	useEffect(() => { if (fullText !== undefined) props.onFullLoaded?.(true); }, [fullText, props.onFullLoaded]);
	// A cut preview of a Shell step still reads as its console when the command's own output was kept.
	const previewConsole = fullText === undefined && props.truncated ? props.shellConsole : undefined;
	return <>
		{fullText !== undefined ? <FlowRunOutputBody nodeKind={props.nodeKind} shellConsole={props.shellConsole} text={fullText} isJson={props.isJson} />
			: previewConsole ? previewConsole.text ? <ConsoleOutput text={previewConsole.text} /> : <p className="muted">No text output.</p>
			: props.text ? props.truncated ? <pre className="result-excerpt">{props.text}</pre>
				: <FlowRunOutputBody nodeKind={props.nodeKind} shellConsole={props.shellConsole} text={props.text} isJson={props.isJson} />
				: <p className="muted">No text content in this output.</p>}
		{previewConsole?.truncated ? <p className="muted" role="note">The middle of this command's long output is omitted, as in its saved console output.</p> : null}
		{props.truncated && fullText === undefined ? <p className="muted" role="note">
			{previewConsole ? "The step's full result (with its execution details) is outside this preview." : "Additional output is outside this preview."}{" "}
			{props.contentUrl && !requested ? <button type="button" className="text-button" onClick={() => setRequested(true)}>Read full output</button> : null}
		</p> : null}
		{requested && content.isPending ? <p role="status" className="muted">Loading complete output…</p> : null}
		{content.isError ? <p role="alert" className="muted">Could not load the complete output. <button type="button" className="text-button" onClick={() => void content.refetch()}>Retry</button></p> : null}
	</>;
}

export function FlowRunVariables(props: { flow: FlowRunPageDTO; openTab?: (tab: WebTab) => void }) {
	if (props.flow.variables.length === 0) return null;
	return (
		<section
			className="flow-current-variables"
			aria-label="Current variable values"
		>
			<h3>Current values</h3>
			<dl>
				{props.flow.variables.map((variable) => (
					<div key={variable.variable_name}>
						<dt>
							{variable.variable_name}{" "}
							<span className="muted">{variable.variable_type}</span>
						</dt>
						<dd>
							{variable.is_set ? (
								<>
									<VariableValueView sessionId={props.flow.session_id} graphId={props.flow.graph_id} variableName={variable.variable_name} value={variable} loadFull={false} />
									{props.openTab && (variable.value_preview?.truncated || ["object", "array", "json"].includes(variable.value_kind ?? "")) ? <button type="button" className="text-button flow-variable-open" onClick={() => props.openTab?.(openVariableTab({ graphId: props.flow.graph_id, variableName: variable.variable_name, flowRunId: props.flow.flow_run_id }))}>Open this run’s value</button> : null}
								</>
							) : (
								<span className="muted">Not set</span>
							)}
						</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

/**
 * Where a step's Output button goes: its saved result, the Output it published, or for a Shell
 * command still running its live console. The label says which.
 */
export function visitOutputTarget(
	flowRun: FlowRunPageDTO,
	visit: FlowRunNodeVisitDTO,
	attempt: FlowRunNodeAttemptDTO | undefined,
	node: GraphVisualNodeDTO | undefined,
): { tab: WebTab; label: string } | undefined {
	const output = attempt?.output;
	if (output) return { tab: openFlowRunOutputTab({ flowRunId: flowRun.flow_run_id, nodeResultId: output.node_result_id, title: `${visit.label} · Output` }), label: "Output" };
	const published = flowRun.presentation?.outputs.find(item => item.node_run_id === attempt?.node_run_id);
	if (published) return { tab: openFlowRunOutputTab({ flowRunId: flowRun.flow_run_id, outputEmissionId: published.output_emission_id, title: `${published.label} · Output` }), label: "Output" };
	// A command still running has no output yet: its Shell detail shows the console live.
	if (attempt?.shell_tool_invocation_id && node) return { tab: openOperationTab(attempt.shell_tool_invocation_id, `${node.label} operation`), label: attempt.terminal_at ? "Output" : "Live output" };
	return undefined;
}

/** A Shell attempt's console output: live while the command runs, the saved colored output after it ends. */
export function FlowRunAttemptConsole(props: { sessionId: string; toolInvocationId: string; running: boolean }) {
	const output = useShellConsoleTextByOperation(props.sessionId, props.toolInvocationId);
	if (!output) return null;
	return (
		<section className="flow-attempt-console" aria-label="Command output">
			{output.text ? <ConsoleOutput text={output.text} testId="flow-shell-console-output" />
				: <p className="muted">{props.running ? "No output yet." : "No output."}</p>}
		</section>
	);
}

/** Recorded failure of one attempt; every string is the server's, verbatim. */
export function AttemptFailure(props: { error: NodeFailureDTO; label?: string }) {
	const { error } = props;
	const rest = error.diagnostics?.slice(1) ?? [];
	return (
		<div className="flow-failure flow-attempt-failure" role="alert">
			<strong>
				{props.label ?? "Failed"}
				<span className="flow-failure-code"> · {error.code}</span>
			</strong>
			<p>{error.message}</p>
			{error.expected !== undefined ? (
				<p>
					<span className="muted">Expected</span> <code>{error.expected}</code>
				</p>
			) : null}
			{error.actual !== undefined ? (
				<p>
					<span className="muted">Actual</span> <code>{error.actual}</code>
				</p>
			) : null}
			{rest.length ? (
				<ul className="flow-failure-diagnostics">
					{rest.map((entry) => (
						<li key={`${entry.code}\u0000${entry.message}`}>
							<span className="flow-failure-code">{entry.code}</span>{" "}
							{entry.message}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

export function flowRunAttemptTab(
	flowRun: FlowRunPageDTO,
	node: GraphVisualNodeDTO,
	attempt: FlowRunNodeAttemptDTO,
): WebTab | undefined {
	if (node.node_kind === "AINode" && attempt.ai_node_runtime?.conversation_id)
		return {
			id: `ai-node:${flowRun.graph_id}:${node.graph_node_id}`,
			kind: "ai-node",
			title: node.label,
			graphId: flowRun.graph_id,
			graphNodeId: node.graph_node_id,
			graphVersionId: flowRun.graph_version_id,
			flowRunId: flowRun.flow_run_id,
			nodeRunId: attempt.node_run_id,
			returnTab: { id: `flow:${flowRun.flow_run_id}`, kind: "flowrun", title: flowRunHeading(flowRun), flowRunId: flowRun.flow_run_id },
		};
	// A Shell call is its own operation; before the step records its execution, open the call itself.
	const operationId = attempt.execution_operation_ref?.operation_id ?? attempt.shell_tool_invocation_id;
	return operationId ? openOperationTab(operationId, `${node.label} operation`) : undefined;
}


/**
 * A repeated tool failure names the tool distinctly: bold tool name, the file
 * or target in code style, then the recorded sentence.
 */
function FlowRunFailureMessage(props: { error: NonNullable<FlowRunCardFacts["latest_error"]> }) {
	const details = props.error.details as { failure?: { tool?: { display_name: string; target_label?: string; count?: number; limit?: number } } } | undefined;
	const tool = details?.failure?.tool;
	if (!tool) return <>{props.error.message}</>;
	const counted = typeof tool.count === "number" && typeof tool.limit === "number";
	return (
		<span className="flow-failure-tool">
			<strong className="flow-failure-tool-name">{tool.display_name}</strong>
			{counted ? <> failed {tool.count} times in a row</> : <> failed repeatedly</>}
			{tool.target_label ? <> on <code className="flow-failure-tool-target">{tool.target_label}</code></> : null}
			. {props.error.message}
		</span>
	);
}
