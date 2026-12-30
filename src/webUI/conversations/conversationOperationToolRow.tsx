import { SessionBackgroundContext } from "../sessions/sessionBackgroundContext";
import { OperationDetailReadState, useOperationDetailRead } from "../operations/operationDetailRead";
import { BookOpen, ChevronDown, ChevronRight, Plug } from "lucide-react";
import { useContext, useState } from "react";
import type { ConversationItemDTO, OperationDTO } from "../../server";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { ENDED_PROCESSES_FIRST_SHOWN, ENDED_PROCESSES_PAGE } from "../operations/processPresentation";
import { MoveToBackgroundButton } from "../operations/moveToBackgroundButton";
import { useTheme } from "../components/theme";
import { formatNotebookDuration, notebookToolLabel } from "../operations/notebookToolLabel";
import { NotebookFamilyTarget } from "../operations/notebookToolTarget";
import { type WebTab } from "../navigation/tab";
import { openOperationTab } from "../navigation/openTab";
import { formatDuration } from "../components/timeFormat";
import { displayStatusText } from "../components/statusText";
import { useTeammateName } from "../identityAvatar";
import { displayOperationTitle, parseMcpToolId } from "../operations/operationLabels";
import { InlineOperationDetails, inlineOperationSummary, runtimeCallResultClass } from "../operations/operationDetailContent";
import { useShellConsoleOutput } from "../operations/useShellConsoleOutput";
import { operationIsConversationVisible, operationSupportsDetailed, operationSupportsDropdown } from "../operations/toolDisplayPolicy";
import { teammateAvatarCatalogText } from "../operations/genericToolPresentation";
import { conversationToolDetailView, runtimeCallPrimaryRepeatsAction, toolRowProjectionText, conversationToolOperationRef } from "./conversationToolRowData";


type RuntimeToolRowProps = {
	sessionId: string;
	sourceItem: ConversationItemDTO;
	resultItem?: ConversationItemDTO;
	operation: OperationDTO;
	openTab?: (tab: WebTab) => void;
};

export function ConversationRuntimeToolInvocationRow(props: RuntimeToolRowProps) {
	const tool = props.sourceItem.tool ?? props.resultItem?.tool;
	return tool?.tool_id === "tool:shell.stop"
		? <ShellStopToolRow {...props} />
		: <RuntimeToolRow {...props} />;
}

function stopProcessRef(value: unknown): string | undefined {
	if (!value || typeof value !== "object") return undefined;
	const input = value as Record<string, unknown>;
	return typeof input.process_ref === "string" ? input.process_ref : undefined;
}

function ShellStopToolRow(props: RuntimeToolRowProps) {
	const inline = conversationToolDetailView(props.sourceItem, props.resultItem);
	const inlineRef = inline.kind === "tool" ? stopProcessRef(inline.input_value) : undefined;
	const detail = useOperationDetailRead(props.sessionId, inlineRef ? undefined : props.operation.operation_id);
	const view = detail.displayData?.status === "ok" ? detail.displayData.view : undefined;
	const input = view?.kind === "tool" ? view.input_value : undefined;
	const args = input && typeof input === "object" ? (input as Record<string, unknown>).arguments_json : undefined;
	const processRef = inlineRef ?? stopProcessRef(args) ?? stopProcessRef(input);
	const processes = useReadQuery(qk.processes(props.sessionId, 0),
		({ readClient }) => readClient.processes(props.sessionId, { limit: ENDED_PROCESSES_FIRST_SHOWN }), { enabled: Boolean(processRef) });
	const first = processes.displayData;
	const process = first?.status === "ok" ? first.processes.find(p => p.process_ref === processRef) : undefined;
	const cursor = first?.status === "ok" ? first.next_before : undefined;
	// A past Stop must retain its command when newer ended processes fill the first page.
	const older = useReadQuery(["shell-stop-command", props.sessionId, processRef, cursor], async ({ readClient }) => {
		let before = cursor;
		const seen = new Set<string>();
		while (before && !seen.has(before)) {
			seen.add(before);
			const page = await readClient.processes(props.sessionId, { limit: ENDED_PROCESSES_PAGE, before });
			if (page.status !== "ok" || page.processes.some(p => p.process_ref === processRef)) return page;
			before = page.next_before;
		}
		return first!;
	}, { enabled: Boolean(processRef && !process && cursor) });
	const command = process?.command ?? (older.displayData?.status === "ok"
		? older.displayData.processes.find(p => p.process_ref === processRef)?.command : undefined);
	return <RuntimeToolRow {...props} stopCommand={command} />;
}

function RuntimeToolRow(props: RuntimeToolRowProps & { stopCommand?: string }) {
	const [expanded, setExpanded] = useState(false);
	const background = useContext(SessionBackgroundContext);
	const notebook = useTheme().theme === "notebook";
	const tool = props.sourceItem.tool ?? props.resultItem?.tool;
	const target = props.resultItem?.tool?.target ?? props.sourceItem.tool?.target;
	const teammateName = useTeammateName(target?.teammate_id);
	if (!tool) return null;
	if (!operationIsConversationVisible(props.operation)) return null;
	const fallbackView = conversationToolDetailView(
		props.sourceItem,
		props.resultItem,
	);
	const availability = props.sourceItem.tool?.detail_availability === "available" || props.resultItem?.tool?.detail_availability === "available"
		? "available" : tool.detail_availability;
	const catalogText = teammateAvatarCatalogText(fallbackView, target?.avatar_catalog);
	const canExpand = !catalogText && operationSupportsDropdown(props.operation, fallbackView, availability);
	const showsExpanded = expanded && canExpand;
	const title = displayOperationTitle(props.operation, props.operation.title);
	const rawPrimary =
		props.stopCommand ?? target?.graph_name ?? teammateName ?? target?.teammate_id ??
		props.operation.compact_target ?? title;
	const rawSecondary = catalogText ?? inlineOperationSummary(props.operation);
	const primaryIsActionRepeat = runtimeCallPrimaryRepeatsAction(
		title,
		rawPrimary,
	);
	const backgroundProcess = props.resultItem?.tool?.background_process ?? tool.background_process;
	const asyncWork = backgroundProcess ? {kind: "shell" as const, operationId: backgroundProcess.operation_id} : undefined;
	const asyncSelected = Boolean(asyncWork && background?.selectedAsyncWork?.kind === "shell" && background.selectedAsyncWork.operationId === asyncWork.operationId);
	const select = (toggle = false) => { if (asyncWork) background?.selectAsyncWork?.(asyncWork, {toggle}); };
	const toggleExpanded = () => { setExpanded(!expanded); if (asyncWork) { if (!expanded) select(); else if (asyncSelected) background?.selectAsyncWork?.(undefined); } };
	const status =
		props.resultItem?.tool?.outcome ??
		tool.outcome ??
		props.operation.outcome ??
		props.operation.operation_status;
	const statusRepeat = (value: string | undefined) => {
		const normalized = value?.trim().replace(/\.$/, "").toLowerCase();
		if (!normalized) return false;
		const labels = [title, props.operation.title, "shell", "file", "read file", "search", "tool", "command"];
		return ["completed successfully", "succeeded", "failed", "running", "started", "queued", "cancelled", "canceled"].some((state) =>
			normalized === state || labels.some((label) => normalized === `${label.toLowerCase()} ${state}`));
	};
	const primary = primaryIsActionRepeat && !statusRepeat(rawSecondary) ? rawSecondary : rawPrimary;
	// Small result projections carried by the transcript item: the file lines actually
	// read (L<start>-<end>) and search counts, so the row says what came back.
	const projected = toolRowProjectionText(props.resultItem?.tool ?? tool);
	const secondary = projected ?? (primaryIsActionRepeat || statusRepeat(rawSecondary) || rawSecondary === primary ? undefined : rawSecondary);
	const duration = (notebook ? formatNotebookDuration : formatDuration)(
		props.operation.started_at,
		props.operation.terminal_at,
	);
	const empty = status === "success" && props.resultItem?.tool?.empty_result === true;
	const label = notebookToolLabel(tool.tool_id, title);
	const mcp = parseMcpToolId(tool.tool_id);
	const isSkill = tool.tool_id.startsWith("tool:skill.");
	const mcpExtra = mcp ? (primary !== title ? primary : secondary) : undefined;
	const failed = ["failure", "failed", "crashed", "denied", "invalid"].includes(status);
	const operationRef = conversationToolOperationRef(tool, props.sessionId);
	const supportsDetailed = tool.tool_id !== "tool:introspection.overview" && operationSupportsDetailed(props.operation, fallbackView, availability === "available" ? "available" : undefined);
	const lineContent = (
		<>
			<span className="tool-toggle" aria-hidden="true">
				{canExpand ? (
					showsExpanded ? (
						<ChevronDown size={14} />
					) : (
						<ChevronRight size={14} />
					)
				) : null}
			</span>
			<span className="tool-kind">
				{notebook ? label.family : mcp ? <><Plug size={12} aria-hidden="true" /> MCP</> : isSkill ? <><BookOpen size={12} aria-hidden="true" /> {title}</> : title}
			</span>
			{notebook && label.verb && !label.plainTarget ? (
				// Notebook: the family sits in the margin; the row starts with the action and its object.
				<span className="tool-main">
					<NotebookFamilyTarget label={label} toolId={tool.tool_id} target={target}
						text={primary !== title ? primary : undefined} />
					{failed && secondary ? <span className="tool-secondary">{secondary}</span> : null}
				</span>
			) : !notebook && mcp ? (
				<span className="tool-main">
					<span className="tool-mcp-server">{mcp.server}</span>
					<span className="tool-primary tool-mcp-name">{mcp.tool}</span>
					{mcpExtra ? <span className="tool-secondary">{mcpExtra}</span> : null}
				</span>
			) : (
				<span className="tool-main">
					{notebook && label.verb ? <span className="tool-verb">{label.verb}</span> : null}
					{/* The Notebook theme names the tool once, in the margin, so a target that only repeats it is hidden there. */}
					{/* A tool with no target of its own (Teammate List) shows its name once, not twice (B4). */}
					{!notebook && primary.trim().toLowerCase() === title.trim().toLowerCase() && !secondary ? null
						: <span className="tool-primary" data-repeats-tool-name={primary === title && (secondary || (notebook && label.verb)) ? "true" : undefined}>{primary}</span>}
					{secondary ? <span className="tool-secondary">{secondary}</span> : null}
				</span>
			)}
		</>
	);
	return (
		<article
			className="tool-row transcript-tool-row"
			data-async-selected={asyncSelected ? "true" : undefined}
			data-expanded={showsExpanded ? "true" : "false"}
			data-tool-invocation-id={tool.tool_invocation_id}
			data-tool-outcome={status}
			data-tool-source={mcp ? "mcp" : isSkill ? "skill" : undefined}
		>
			<div className="tool-line transcript-runtime-line">
			{canExpand ? (
				<button
					type="button"
					className="tool-row-toggle"
					aria-expanded={showsExpanded}
					aria-label={`${showsExpanded ? "Collapse" : "Expand"} ${title}`}
					aria-pressed={asyncWork ? asyncSelected : undefined}
					onClick={toggleExpanded}
				>
					{lineContent}
				</button>
			) : (
				<div className="tool-row-toggle" role={asyncWork ? "button" : undefined} tabIndex={asyncWork ? 0 : undefined} aria-pressed={asyncWork ? asyncSelected : undefined} onClick={() => select(true)} onKeyDown={event => { if (asyncWork && ["Enter", " "].includes(event.key)) { event.preventDefault(); select(true); } }}>{lineContent}</div>
			)}
			<span className={`tool-result ${empty ? "" : runtimeCallResultClass(status)}`} title={backgroundProcess ? "Call succeeded; Background opens task details" : undefined}>{empty ? "Empty" : displayStatusText(status)}</span>
			{backgroundProcess ? props.openTab
				? <button type="button" className="text-button tool-background-process" onClick={() => { select(); props.openTab?.(openOperationTab(backgroundProcess.operation_id, primary)); }}>Background</button>
				: <span className="tool-background-process">Background</span> : null}
			{supportsDetailed && props.openTab && operationRef ? <button type="button" className="text-button tool-open-detail" onClick={() => { select(); props.openTab?.(openOperationTab(operationRef.operation_id, title)); }}>Open detail</button> : null}
			{duration ? <span className="tool-duration">{duration}</span> : null}
			</div>
			{tool.tool_id === "tool:shell.exec" ? <MoveToBackgroundButton sessionId={props.sessionId} operationId={tool.tool_invocation_id} background={tool.background} /> : null}
			{showsExpanded ? (
				<ConversationRuntimeToolInvocationDetails
					sessionId={props.sessionId}
					sourceItem={props.sourceItem}
					resultItem={props.resultItem}
					operation={props.operation}
					title={title}
					openTab={props.openTab}
				/>
			) : null}
		</article>
	);
}

function ConversationRuntimeToolInvocationDetails(props: {
	sessionId: string;
	sourceItem: ConversationItemDTO;
	resultItem?: ConversationItemDTO;
	operation: OperationDTO;
	title: string;
	openTab?: (tab: WebTab) => void;
}) {
	const tool = props.sourceItem.tool ?? props.resultItem?.tool;
	const operationRef = tool
		? conversationToolOperationRef(tool, props.sessionId)
		: undefined;
	const detail = useOperationDetailRead(props.sessionId, operationRef?.operation_id);
	const detailData =
		detail.displayData?.status === "ok" ? detail.displayData : undefined;
	const shellConsole = useShellConsoleOutput(props.sessionId, operationRef?.operation_id, detail.displayData);
	return (
		<div className="transcript-tool-detail">
			<OperationDetailReadState query={detail} />
			{detailData ? (
				<InlineOperationDetails
					data={detailData}
					openTab={props.openTab}
					shellConsole={shellConsole}
					suppressImagePreview={tool?.tool_id === "tool:image.generate" || tool?.tool_id.startsWith("mcp:")}
				/>
			) : null}

		</div>
	);
}
