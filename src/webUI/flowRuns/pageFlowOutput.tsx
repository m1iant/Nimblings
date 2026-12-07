import { readQueryFn } from "../data/readQueryAttempt";
import { useQuery } from "@tanstack/react-query";
import { RelativeTime } from "../components/relativeTime";
import { Play } from "lucide-react";
import { readClient, readContentText } from "../data/readClient";
import { FlowRunOutputBody } from "./flowRunPresentation";
import { type WebTab } from "../navigation/tab";
import { tabFromRuntimeRef } from "../navigation/openTab";
import { GeneratedImagePreview } from "../operations/pageOperationImage";
import { ReadOnlyFallback } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { useShellConsoleTextByOperation } from "../operations/useShellConsoleOutput";

/**
 * One step's complete output (a NodeResult) or one published output, read
 * whole from its content route: Markdown text rendered as a message, JSON as
 * a tree. A NodeResult never changes, so the content is read once.
 */
export function FlowRunOutputPanel(props: {
	sessionId: string;
	flowRunId: string;
	nodeResultId?: string;
	outputEmissionId?: string;
	title: string;
	openTab: (tab: WebTab) => void;
}) {
	const flowRun = useReadQuery(
		qk.flowRun(props.sessionId, props.flowRunId),
		({ readClient }) => readClient.flowRun(props.sessionId, props.flowRunId),
	);
	const run = `/sessions/${encodeURIComponent(props.sessionId)}/flow-runs/${encodeURIComponent(props.flowRunId)}`;
	const contentUrl = props.nodeResultId
		? `${run}/node-results/${encodeURIComponent(props.nodeResultId)}/content`
		: `${run}/outputs/${encodeURIComponent(props.outputEmissionId ?? "")}/content`;
	const content = useQuery({
		queryKey: ["read", props.sessionId, "flow-output-content", contentUrl],
		queryFn: readQueryFn(({ signal, timeoutMs }) => readContentText(contentUrl, signal, timeoutMs)),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
	const data = flowRun.displayData;
	const shellConsole = useShellConsoleTextByOperation(props.sessionId, shellCallOf(data, props.nodeResultId, props.outputEmissionId));
	if (data?.status !== "ok") return <ReadOnlyFallback query={flowRun} />;
	const presentation = data.presentation;
	const published = props.outputEmissionId
		? presentation?.outputs.find((item) => item.output_emission_id === props.outputEmissionId)
		: undefined;
	// The execution this output belongs to: the attempt that produced the NodeResult,
	// or the OutputNode attempt that published the emission.
	const step = presentation?.visits.flatMap((visit) => visit.attempts.map((attempt) => ({ visit, attempt })))
		.find((item) => props.nodeResultId
			? item.attempt.output?.node_result_id === props.nodeResultId
			: Boolean(published?.node_run_id) && item.attempt.node_run_id === published?.node_run_id);
	const sourceStep = published?.source_node_result_id
		? presentation?.visits.find(visit => visit.attempts.some(attempt => attempt.output?.node_result_id === published.source_node_result_id))
		: step?.visit;
	const label = published?.label ?? step?.visit.label ?? props.title;
	const isJson = (step?.attempt.output?.value_kind ?? published?.value_kind) === "json";
	const runTab = tabFromRuntimeRef(
		{ kind: "flow_run", session_id: props.sessionId, flow_run_id: props.flowRunId },
		{ graphId: data.graph_id },
	);
	const endedAt = step?.attempt.terminal_at;
	return (
		<div className="page-stack flow-output-page" data-node-result-id={props.nodeResultId} data-output-emission-id={props.outputEmissionId}>
			<header className="page-header">
				<div>
					<h2>{label}</h2>
					<p className="muted">
						{presentation?.graph_name ?? "Graph"}
						{presentation?.run_index ? ` · FlowRun ${presentation.run_index}` : ""}
						{step ? ` · Attempt ${step.attempt.attempt}` : ""}
						{endedAt ? <> · <RelativeTime value={endedAt} /></> : null}
					</p>
				</div>
				{runTab ? (
					<div className="variable-header-actions">
						<button type="button" className="text-button" onClick={() => props.openTab(runTab)}>
							<Play size={14} /> Open FlowRun
						</button>
					</div>
				) : null}
			</header>
			<section className="flow-output-full" aria-label={`${label} output`}>
				{content.data !== undefined ? (
					content.data.trim() ? <FlowRunOutputBody nodeKind={sourceStep?.node_kind} shellConsole={shellConsole} text={content.data} isJson={isJson} /> : <p className="muted">No text content in this output.</p>
				) : content.isError ? (
					<p role="alert" className="muted">
						Could not load the complete output.{" "}
						<button type="button" className="text-button" onClick={() => void content.refetch()}>Retry</button>
					</p>
				) : (
					<p role="status" className="muted">Loading complete output…</p>
				)}
				{published?.artifacts.map((artifact) => artifact.kind === "image"
					? <GeneratedImagePreview key={artifact.artifact_id} url={artifact.content_url} alt={artifact.label} />
					: <a key={artifact.artifact_id} href={artifact.content_url} target="_blank" rel="noreferrer">{artifact.label}</a>)}
			</section>
		</div>
	);
}

/** The shell.exec call behind this output: the step's own, or the step a published output came from. */
function shellCallOf(
	data: Awaited<ReturnType<typeof readClient.flowRun>> | undefined,
	nodeResultId: string | undefined,
	outputEmissionId: string | undefined,
): string | undefined {
	if (data?.status !== "ok" || !data.presentation) return undefined;
	const attempts = data.presentation.visits.flatMap((visit) => visit.attempts);
	const resultId = nodeResultId ?? data.presentation.outputs.find((item) => item.output_emission_id === outputEmissionId)?.source_node_result_id;
	return resultId ? attempts.find((attempt) => attempt.output?.node_result_id === resultId)?.shell_tool_invocation_id : undefined;
}
