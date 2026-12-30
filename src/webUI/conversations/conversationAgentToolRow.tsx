import { SessionBackgroundContext } from "../sessions/sessionBackgroundContext";
import { IdentityAvatar } from "../identityAvatar";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import type {
	ConversationItemToolDTO,
	OperationDTO,
	TextPreviewDTO,
} from "../../server";
import {
	AgentPromptDetails,
	agentDetailNeedsTerminalRefresh,
	agentExecutionConversationTab,
	agentPromptForView,
	agentSummaryConversationTab,
	agentToolCompactPresentation,
} from "../operations/agentToolPresentation";
import { useOperationDetailRead, OperationDetailReadState } from "../operations/operationDetailRead";
import { type WebTab } from "../navigation/tab";
import { openOperationTab } from "../navigation/openTab";
import { displayStatusText } from "../components/statusText";
import { runtimeCallResultClass } from "../operations/operationDetailContent";
import { useOnlineStatus, useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { operationSupportsDetailed } from "../operations/toolDisplayPolicy";
import { useTheme } from "../components/theme";
import { formatNotebookDuration } from "../operations/notebookToolLabel";

export function ConversationAgentToolRow(props: {
	sessionId: string;
	tool: ConversationItemToolDTO;
	status: string;
	operationId?: string;
	operation?: OperationDTO;
	prompt?: TextPreviewDTO;
	openTab?: (tab: WebTab) => void;
	summaryOnly?: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	const background = useContext(SessionBackgroundContext);
	const notebook = useTheme().theme === "notebook";
	const online = useOnlineStatus();
	const needsDetail = expanded || !props.tool.agent || props.tool.agent.spawn_state === "not_created";
	const detail = useOperationDetailRead(props.sessionId, needsDetail ? props.operationId : undefined);
	const data =
		detail.displayData?.status === "ok" &&
		detail.displayData.session_id === props.sessionId &&
		detail.displayData.operation.operation_id === props.operationId
			? detail.displayData
			: undefined;
	const terminalAt = props.operation?.terminal_at ?? props.tool.terminal_at;
	const terminalRefresh = useRef<string | undefined>(undefined);
	const terminalKey = `${props.sessionId}:${props.operationId}:${props.status}:${terminalAt ?? ""}`;
	const needsTerminalRefresh = agentDetailNeedsTerminalRefresh({ detail: data, status: props.status, terminalAt });
	useEffect(() => {
		if (!needsDetail || !online || !needsTerminalRefresh || terminalRefresh.current === terminalKey) return;
		terminalRefresh.current = terminalKey;
		void detail.refetch();
	}, [needsDetail, online, needsTerminalRefresh, terminalKey, detail.refetch]);
	const prompt =
		(data ? agentPromptForView(data.view) : undefined) ?? props.prompt;
	// A child that runs as a Teammate is named after it and opens the Teammate's own page.
	const teammateId = props.tool.agent?.child_teammate_id ?? (data?.view.kind === "agent" ? data.view.child_teammate_id : undefined);
	const teammates = useReadQuery(qk.teammates(props.sessionId), ({ readClient }) => readClient.teammates(props.sessionId), { enabled: Boolean(teammateId) });
	const teammateName = teammateId && teammates.displayData?.status === "ok"
		? teammates.displayData.teammates.find((teammate) => teammate.teammate_id === teammateId)?.name : undefined;
	const summary = agentToolCompactPresentation({
		summary: props.tool.agent,
		view: data?.view,
		operation: data?.operation ?? props.operation,
		prompt,
		status: props.status,
		teammateName: teammateName,
		formatDuration: notebook ? formatNotebookDuration : undefined,
	});
	// The transcript can precede its spawn projection. The sidebar and detail
	// already carry the exact invocation identity; titles and executors do not.
	const isBackground = props.tool.agent?.mode === "background"
		|| background?.model.rows.some(row => row.kind === "spawn" && row.agent?.agent_spawn_id === props.operationId)
		|| (data?.view.kind === "agent" && (data.view.mode === "background" || Boolean(data.view.background)));
	const asyncWork = props.operationId && isBackground ? {kind:"spawn" as const, operationId:props.operationId} : undefined;
	const asyncSelected = Boolean(asyncWork && background?.selectedAsyncWork?.kind === "spawn" && background.selectedAsyncWork.operationId === asyncWork.operationId);
	const select = (toggle = false) => { if (asyncWork) background?.selectAsyncWork?.(asyncWork, {toggle}); };
	const toggleExpanded = () => { setExpanded(!expanded); if (asyncWork) { if (!expanded) select(); else if (asyncSelected) background?.selectAsyncWork?.(undefined); } };
	const canExpand = !props.summaryOnly && Boolean(props.tool.agent?.prompt_available ?? prompt?.text);
	const executionTab = props.operationId ? openOperationTab(props.operationId, summary.title) : undefined;
	const conversationTab =
		(props.tool.agent ? agentSummaryConversationTab(props.tool.agent, teammateName) : undefined) ??
		(data ? agentExecutionConversationTab(data, teammateName) : undefined);
	const showDetails =
		data &&
		props.operationId &&
		props.openTab &&
		operationSupportsDetailed(data.operation, data.view);
	const avatar = <IdentityAvatar teammateId={teammateId} nimblingConversationId={props.tool.agent?.child_actor_kind === "nimbling" ? props.tool.agent.child_conversation_id : data?.view.kind === "agent" && data.view.child_actor_kind === "nimbling" ? data.view.child_conversation_id : undefined}
		name={teammateId ? undefined : summary.task || undefined} />;
	const line = (
		<>
			<span className="tool-toggle" aria-hidden="true">
				{canExpand ? (
					expanded ? (
						<ChevronDown size={14} />
					) : (
						<ChevronRight size={14} />
					)
				) : null}
			</span>
			{/* Notebook's narrow margin holds the name only; the portrait sits before the task. */}
			<span className="tool-kind">{notebook ? null : avatar}{summary.title}</span>
			<span className="tool-main">
				<span className="tool-primary">{notebook ? avatar : null}{summary.task}</span>
			</span>
			<span className={`tool-result ${runtimeCallResultClass(summary.status)}`}>
				{summary.statusText ?? displayStatusText(summary.status)}
			</span>
		</>
	);
	return (
		<article
			className="tool-row transcript-tool-row"
			data-async-selected={asyncSelected ? "true" : undefined}
			data-expanded={expanded && canExpand ? "true" : "false"}
			data-tool-invocation-id={props.tool.tool_invocation_id}
			data-tool-outcome={summary.status}
		>
			<div className="agent-tool-summary">
			{canExpand ? (
				<button
					type="button"
					className="tool-line transcript-tool-line"
					aria-expanded={expanded}
					aria-label={`${expanded ? "Collapse" : "Expand"} ${summary.title}`}
					aria-pressed={asyncWork ? asyncSelected : undefined}
					onClick={toggleExpanded}
				>
					{line}
				</button>
			) : (
				<div className="tool-line transcript-tool-line" role={asyncWork ? "button" : undefined} tabIndex={asyncWork ? 0 : undefined} aria-pressed={asyncWork ? asyncSelected : undefined} onClick={() => select(true)} onKeyDown={event => { if (asyncWork && ["Enter", " "].includes(event.key)) { event.preventDefault(); select(true); } }}>{line}</div>
			)}
			{props.openTab && conversationTab ? (
				<button
					type="button"
					className="text-button tool-open-detail"
					title="Open this agent’s conversation"
					onClick={() => { select(); props.openTab?.(conversationTab); }}
				>
					Open conversation
				</button>
			) : null}
			{props.openTab ? (
				<button
					type="button"
					className="text-button tool-open-detail"
					disabled={!executionTab}
					title="Open this task’s details"
					onClick={() => { if (executionTab) { select(); props.openTab?.(executionTab); } }}
				>
					Open detail
				</button>
			) : null}
			{summary.duration ? <span className="tool-duration">{summary.duration}</span> : null}
			</div>
			{expanded && canExpand ? (
				<div className="transcript-tool-detail">
					<OperationDetailReadState query={detail} />
					{prompt ? <AgentPromptDetails prompt={prompt} compact /> : null}
					{showDetails ? (
						<button
							type="button"
							className="text-button"
							onClick={() =>
								props.openTab?.(
									openOperationTab(props.operationId as string, "Agent task"),
								)
							}
						>
							Open full prompt
						</button>
					) : null}
				</div>
			) : null}
			{needsDetail && !expanded ? <OperationDetailReadState query={detail} /> : null}
		</article>
	);
}
