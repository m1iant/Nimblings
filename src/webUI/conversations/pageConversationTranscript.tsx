import { readQueryFn } from "../data/readQueryAttempt";
import { useQuery } from "@tanstack/react-query";
import { qk } from "../data/queryKeys";
import { type ConversationVisitFact } from "./conversationVisitFacts";
import "../operations/operationDetailRead";
import "../graphs/flowRunToolPresentation";
import "../flowRuns/flowRunInput";
import "lucide-react";
import { memo } from "react";
import { type ConversationItemDTO, type ConversationPageDTO, type OperationDTO, type SessionPageDTO, type SessionPageNotFoundDTO } from "../../server";
import "../graphs/blockedAINodes";
import { type JsonValue } from "../../core";
import { agentPromptFromInput } from "../operations/agentToolPresentation";
import "../operations/moveToBackgroundButton";
import { ConversationAgentToolRow } from "./conversationAgentToolRow";
import { AnsweredQuestionnaire } from "./conversationAnsweredQuestionnaire";
import "./theme-notebook-tools.css";
import "./input/conversationInputsNavigator";
import { useTheme } from "../components/theme";
import { formatNotebookDuration, notebookToolLabel } from "../operations/notebookToolLabel";
import { RelativeTime, useSharedClock } from "../components/relativeTime";
import { NotebookFamilyTarget } from "../operations/notebookToolTarget";
import "./conversationToolRequest";
import { ConversationGeneratedImage } from "./conversationGeneratedImage";
import "../components/readableToolValue";
import { createClientCommandId } from "../data/commandClient";
import "./conversationTurnActivity";
import "../data/liveModelText";
import { MessageContent } from "../components/messageMarkdown";
import "./input/orderedInputContent";
import { type WebTab } from "../navigation/tab";
import { openOperationTab } from "../navigation/openTab";
import { formatDuration } from "../components/timeFormat";
import { displayStatusText } from "../components/statusText";
import "../operations/operationLabels";
import { runtimeCallResultClass } from "../operations/operationDetailContent";
import "../operations/useShellConsoleOutput";
import "../operations/toolDisplayPolicy";
import "../operations/toolDropdownBudget";
import { conversationToolOperationRef, conversationToolDetailValue, graphInspectRecord } from "./conversationToolRowData";
import { FlowRunConversationRow } from "../graphs/flowRunConversationRow";
import { ConversationRuntimeToolInvocationRow } from "./conversationOperationToolRow";
import { ConversationPersistedToolInvocationRow } from "./conversationFallbackToolRow";



/**
 * A question the agent asked with tool:user.input_request, kept in the transcript after it
 * was answered. The whole question renders as the
 * agent's Markdown; the answer renders as the person's own message. While the question is
 * still waiting, the answer card at the end of the Turn represents it and this row stays out.
 */
export function ConversationInputExchangeRow(props: {
	sourceItem: ConversationItemDTO;
	resultItem?: ConversationItemDTO;
	operation?: OperationDTO;
	tool: NonNullable<ConversationItemDTO["tool"]>;
}) {
	const question = props.sourceItem.tool?.input_request;
	const answer = props.resultItem?.tool?.input_request?.answer;
	const questionnaire = props.resultItem?.tool?.input_request?.questionnaire;
	const status = props.resultItem?.tool?.outcome ?? props.operation?.outcome ?? props.tool.outcome
		?? props.operation?.operation_status ?? props.tool.operation_status;
	const ended = props.resultItem !== undefined || ["finished", "crashed"].includes(props.operation?.operation_status ?? props.tool.operation_status);
	// Nothing readable: still waiting (the answer card represents it), or an ended question whose text was not kept.
	if (answer === undefined && (!ended || question?.prompt === undefined)) return null;
	const answeredAt = props.resultItem?.created_at ?? props.operation?.terminal_at;
	return (
		<div
			className="conversation-input-exchange"
			data-tool-invocation-id={props.tool.tool_invocation_id}
			data-input-status={answer !== undefined ? "answered" : status}
		>
			<article className="message-row conversation-turn assistant conversation-input-question" aria-label="Question" data-item-id={props.sourceItem.item_id}>
				<div className="message-bubble">
					<div className="eyebrow">{question?.answer_label ? `Question · ${question.answer_label}` : "Question"}</div>
					{questionnaire ? <AnsweredQuestionnaire questionnaire={questionnaire} />
						: question?.prompt ? <MessageContent text={question.prompt} /> : <p className="muted conversation-input-missing">Question text not recorded.</p>}
				</div>
			</article>
			{answer !== undefined ? (
				<article className="message-row conversation-turn user conversation-input-answer" aria-label="User answer" data-item-id={props.resultItem?.item_id} data-margin-label="You">
					<div className="message-bubble">
						<div className="eyebrow">Your answer{answeredAt ? <> · <RelativeTime value={answeredAt} /></> : null}</div>
						<div className="message-content"><p className="conversation-input-answer-text">{answer}</p></div>
					</div>
				</article>
			) : (
				<div className="muted conversation-input-ended" role="note">No answer · {displayStatusText(status)}</div>
			)}
		</div>
	);
}



/** Seconds as `4m 10s` / `1h` / `45s`, for a delay or a time left. */
function reminderSpan(seconds: number): string {
	const total = Math.max(0, Math.round(seconds));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const rest = total % 60;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	if (minutes > 0) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
	return `${rest}s`;
}

/**
 * The call that scheduled a reminder: `Set reminder · in 10m · <note>` and, on the right, where the
 * reminder stands: pending (time left, on the page's shared clock), fired and waiting to be handed over, delivered (a button that
 * jumps to the line that handed it to Captain), or cancelled by a Stop.
 */
export function ConversationReminderToolRow(props: {
	sessionId: string;
	tool: NonNullable<ConversationItemDTO["tool"]>;
	reminder: NonNullable<NonNullable<ConversationItemDTO["tool"]>["reminder"]>;
}) {
	const now = useSharedClock();
	// Session pushes already refresh these current facts. Subscribe to this exact call only;
	// the completed Turn stays in its held history window and is never reread for its reminder.
	const { data: current } = useQuery({
		queryKey: qk.session(props.sessionId),
		queryFn: readQueryFn<SessionPageDTO | SessionPageNotFoundDTO>(({ readClient }) => readClient.sessionPage(props.sessionId)),
		enabled: false,
		select: session => session.status === "ok" && session.session_id === props.sessionId
			? session.background_work?.reminders.find(reminder => reminder.reminder_id === props.reminder.reminder_id) : undefined,
	});
	const reminder = current ?? props.reminder;
	const jump = () => {
		if (!reminder.delivered_item_id || typeof document === "undefined") return;
		const line = Array.from(document.querySelectorAll("[data-item-id]")).find((element) => element.getAttribute("data-item-id") === reminder.delivered_item_id);
		line?.scrollIntoView?.({ block: "center" });
	};
	const status = reminder.state === "pending"
		? <>Pending · due <RelativeTime value={reminder.due_at} title="Due" /> · {reminderSpan((Date.parse(reminder.due_at) - now) / 1000)} left</>
		: reminder.state === "fired"
			? <>Fired · waiting for delivery</>
			: reminder.state === "delivered"
				? <button type="button" className="text-button" onClick={jump}>Delivered{reminder.delivered_at ? <> <RelativeTime value={reminder.delivered_at} title="Delivered" /></> : null}</button>
				: <>{reminder.cancelled_by?.kind === "user" ? "Cancelled by you" : reminder.cancelled_by?.kind === "kill" ? "Cancelled by Kill" : reminder.cancelled_by?.kind === "captain" ? "Cancelled by Captain" : reminder.cancelled_by?.kind === "teammate" ? `Cancelled by Teammate ${reminder.cancelled_by.teammate_id}` : "Cancelled"}{reminder.cancelled_at ? <> · <RelativeTime value={reminder.cancelled_at} title="Cancelled" /></> : null}</>;
	return (
		<article className="tool-row transcript-tool-row" data-tool-invocation-id={props.tool.tool_invocation_id} data-reminder-state={reminder.state}>
			<div className="tool-line transcript-tool-line">
				<span className="tool-toggle" aria-hidden="true" />
				<span className="tool-kind">Set reminder</span>
				<span className="tool-main"><span className="tool-primary">in {reminderSpan(reminder.delay_seconds)}</span><span className="tool-secondary">{reminder.note}</span></span>
				<span className="tool-result"><span>{status}</span></span>
			</div>
		</article>
	);
}

 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)

export type OptimisticConversationInput = {
	kind: "conversation_input";
	inputId: string;
	clientCommandId: string;
	text: string;
	submittedAt?: number;
	acceptedCommandId?: string;
	acceptedItemId?: string;
};

export function createOptimisticConversationInput(
	text: string,
	clientCommandId = createClientCommandId(),
): OptimisticConversationInput {
	return {
		kind: "conversation_input",
		inputId: `optimistic-input-${clientCommandId}`,
		clientCommandId,
		text,
		submittedAt: Date.now(),
	};
}

export function optimisticConversationInputAcknowledged(
	optimistic: OptimisticConversationInput,
	conversation: ConversationPageDTO,
	includeQueued = true,
): boolean {
	const visibleItems = [
		...conversation.recent_turns.flatMap((turn) => [
			...(turn.input_item ? [turn.input_item] : []),
			...(turn.applied_inputs ?? []),
			...turn.items,
		]),
		...(includeQueued ? conversation.queued_inputs.map((queued) => queued.item) : []),
	];
	const exactVisible = visibleItems.some(
		(item) =>
			// Read state can confirm durable admission before the submitting HTTP
			// request returns. Never match by text: identical inputs are distinct.
			item.accepted_client_command_id === optimistic.clientCommandId ||
			(optimistic.acceptedItemId !== undefined &&
				item.item_id === optimistic.acceptedItemId) ||
			(optimistic.acceptedCommandId !== undefined &&
				item.accepted_command_id === optimistic.acceptedCommandId),
	);
	if (exactVisible) return true;
	return false;
}

export function optimisticConversationStorageKey(
	sessionId: string,
	conversationId: string,
): string {
	return `nimblings:conversationOptimistic:${encodeURIComponent(sessionId)}:${encodeURIComponent(conversationId)}`;
}

export function readStoredOptimisticConversationInputs(
	sessionId: string,
	conversationId: string,
	storage: Pick<Storage, "getItem"> | undefined = browserLocalStorage(),
): OptimisticConversationInput[] {
	if (!storage) return [];
	let parsed: unknown;
	try {
		const raw = storage.getItem(
			optimisticConversationStorageKey(sessionId, conversationId),
		);
		if (!raw) return [];
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const retained: OptimisticConversationInput[] = [];
	const seen = new Set<string>();
	for (const candidate of parsed) {
		if (!isStoredOptimisticConversationInput(candidate)) continue;
		if (seen.has(candidate.inputId)) continue;
		seen.add(candidate.inputId);
		retained.push(candidate);
	}
	return retained;
}

export function writeStoredOptimisticConversationInputs(
	sessionId: string,
	conversationId: string,
	inputs: readonly OptimisticConversationInput[],
	storage:
		| Pick<Storage, "setItem" | "removeItem">
		| undefined = browserLocalStorage(),
): void {
	if (!storage) return;
	const retained = mergeOptimisticConversationInputs(inputs).filter(
		(input) => input.acceptedCommandId || input.acceptedItemId,
	);
	const key = optimisticConversationStorageKey(sessionId, conversationId);
	try {
		if (retained.length === 0) storage.removeItem(key);
		else storage.setItem(key, JSON.stringify(retained));
	} catch {
		// Storage may be disabled or quota-bound. Exact in-memory identity remains.
	}
}

export function mergeOptimisticConversationInputs(
	inputs: readonly OptimisticConversationInput[],
): OptimisticConversationInput[] {
	const byId = new Map<string, OptimisticConversationInput>();
	for (const input of inputs) byId.set(input.inputId, input);
	return [...byId.values()];
}

function isStoredOptimisticConversationInput(
	value: unknown,
): value is OptimisticConversationInput {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const input = value as Record<string, unknown>;
	if (
		input.kind !== "conversation_input" ||
		typeof input.inputId !== "string" ||
		!input.inputId ||
		typeof input.clientCommandId !== "string" ||
		!input.clientCommandId ||
		typeof input.text !== "string"
	) {
		return false;
	}
	if (
		input.acceptedCommandId !== undefined &&
		typeof input.acceptedCommandId !== "string"
	) {
		return false;
	}
	if (
		input.acceptedItemId !== undefined &&
		typeof input.acceptedItemId !== "string"
	) {
		return false;
	}
	if (input.submittedAt !== undefined && (typeof input.submittedAt !== "number" || !Number.isFinite(input.submittedAt))) return false;
	return Boolean(input.acceptedCommandId || input.acceptedItemId);
}

function browserLocalStorage(): Storage | undefined {
	try {
		return globalThis.window?.localStorage;
	} catch {
		return undefined;
	}
}

function ConversationToolInvocationRowView(props: {
	sessionId: string;
	sourceItem: ConversationItemDTO;
	resultItem?: ConversationItemDTO;
	operation?: OperationDTO;
	openTab?: (tab: WebTab) => void;
	summaryOnly?: boolean;
}) {
	const tool = props.sourceItem.tool ?? props.resultItem?.tool;
	const notebook = useTheme().theme === "notebook";
	const formatTime = notebook ? formatNotebookDuration : formatDuration;
	if (tool?.tool_id === "tool:graph.create") {
		const ref = conversationToolOperationRef(tool, props.sessionId);
		const status = props.resultItem?.tool?.outcome ?? tool.outcome ?? props.operation?.outcome ?? tool.operation_status;
		const duration = props.operation ? formatTime(props.operation.started_at, props.operation.terminal_at) : undefined;
		const label = notebookToolLabel(tool.tool_id, "Create Graph");
		const target = props.resultItem?.tool?.target;
		const name = target?.graph_name ?? props.operation?.compact_target;
		return <article className="tool-row transcript-tool-row" data-tool-invocation-id={tool.tool_invocation_id} data-tool-outcome={status}>
			<div className="tool-line transcript-tool-line">
				<span className="tool-toggle" aria-hidden="true" />
				<span className="tool-kind">{notebook ? label.family : "Create Graph"}</span>
				{notebook
					? <span className="tool-main"><NotebookFamilyTarget label={label} toolId={tool.tool_id} target={target} name={name} /></span>
					: <span className="tool-main">{name}</span>}
				<span className={`tool-result ${runtimeCallResultClass(status)}`}>{displayStatusText(status)}</span>
				{props.openTab && ref ? <button type="button" className="text-button tool-open-detail"
					onClick={() => props.openTab?.(openOperationTab(ref.operation_id, "Create Graph"))}>Open detail</button> : null}
				{duration ? <span className="tool-duration">{duration}</span> : null}
			</div>
		</article>;
	}
	if ((tool?.tool_id === "tool:graph.inspect" || tool?.tool_id === "tool:introspection.graph")) {
		const result = props.resultItem;
		const status = result?.tool?.outcome ?? tool.outcome ?? props.operation?.outcome ?? tool.operation_status;
		const resultValue = result ? conversationToolDetailValue(result) : undefined;
		const resultRecord = graphInspectRecord(resultValue);
		const resultPayload = graphInspectRecord(resultRecord?.payload);
		const resultStructured = graphInspectRecord(resultPayload?.structured) ?? resultRecord;
		const selected = graphInspectRecord(resultStructured?.selected_preview) ?? graphInspectRecord(resultStructured?.selected_version);
		const source = graphInspectRecord(conversationToolDetailValue(props.sourceItem));
		const name = props.operation?.compact_target
			?? (typeof graphInspectRecord(resultStructured?.data)?.name === "string" ? String(graphInspectRecord(resultStructured?.data)?.name) : undefined)
			?? (typeof resultStructured?.name === "string" ? resultStructured.name : undefined)
			?? (typeof selected?.name === "string" ? selected.name : undefined)
			?? (resultStructured?.view === "list" ? "Graphs" : typeof source?.graph_id === "string" ? source.graph_id : "Graph");
		const error = graphInspectRecord(resultRecord?.error) ?? graphInspectRecord(resultPayload?.error);
		const failureMessage = status !== "success"
			? (typeof error?.message === "string" ? error.message : props.operation?.summary)
			: undefined;
		const duration = props.operation ? formatTime(props.operation.started_at, props.operation.terminal_at) : undefined;
		const label = notebookToolLabel(tool.tool_id, "Graph Inspect");
		return <article className="tool-row transcript-tool-row" data-tool-invocation-id={tool.tool_invocation_id} data-tool-outcome={status}>
			<div className="tool-line transcript-tool-line">
				<span className="tool-toggle" aria-hidden="true" />
				<span className="tool-kind">{notebook ? label.family : "Graph Inspect"}</span>
				{notebook
					? <span className="tool-main"><NotebookFamilyTarget label={label} toolId={tool.tool_id} target={props.resultItem?.tool?.target} name={name} />{failureMessage ? <span className="tool-secondary">{failureMessage}</span> : null}</span>
					: <span className="tool-main"><span className="tool-primary">{props.openTab ? <button type="button" className="text-button" onClick={() => props.openTab?.(openOperationTab(tool.tool_invocation_id, name))}>{name}</button> : name}</span>{failureMessage ? <span className="tool-secondary">{failureMessage}</span> : null}</span>}
				<span className={`tool-result ${runtimeCallResultClass(status)}`}>{displayStatusText(status)}</span>
				{notebook && props.openTab ? <button type="button" className="text-button tool-open-detail"
					onClick={() => props.openTab?.(openOperationTab(tool.tool_invocation_id, name))}>Open detail</button> : null}
				{duration ? <span className="tool-duration">{duration}</span> : null}
			</div>
		</article>;
	}
	if (tool?.tool_id === "tool:captain.reminder_set" && tool.reminder)
		return <ConversationReminderToolRow sessionId={props.sessionId} tool={tool} reminder={tool.reminder} />;
	if (tool?.tool_id === "tool:agent.spawn") {
		const operationRef = conversationToolOperationRef(tool, props.sessionId);
		return <ConversationAgentToolRow
			{...props}
			tool={tool}
			status={props.resultItem?.tool?.outcome ?? tool.outcome ?? tool.operation_status}
			operationId={operationRef?.operation_id}
			prompt={agentPromptFromInput(conversationToolDetailValue(props.sourceItem))}
		/>;
	}
	if (tool?.tool_id === "tool:graph.run")
		return <FlowRunConversationRow {...props} />;
	if (tool?.tool_id === "tool:user.input_request")
		return <ConversationInputExchangeRow {...props} tool={tool} />;
	const operationRef = tool ? conversationToolOperationRef(tool, props.sessionId) : undefined;
	const row = props.operation ? (
			<ConversationRuntimeToolInvocationRow
				{...props}
				operation={props.operation}
			/>
		) : <ConversationPersistedToolInvocationRow {...props} />;
	if (!tool || (tool.tool_id !== "tool:image.generate" && !tool.tool_id.startsWith("mcp:")) || !operationRef) return row;
	return <>
		{row}
		<ConversationGeneratedImage
			sessionId={props.sessionId} operationId={operationRef.operation_id}
			status={props.resultItem?.tool?.outcome ?? tool.outcome ?? tool.operation_status}
			toolId={tool.tool_id}
		/>
	</>;
}

export function OptimisticConversationInputRow(props: {
	input: OptimisticConversationInput;
}) {
	return (
		<article
			className="message-row conversation-turn user optimistic-message"
			aria-label="Sending input"
		>
			<div className="message-bubble">
				<MessageContent text={props.input.text} />
			</div>
		</article>
	);
}
export const ConversationToolInvocationRow = memo(ConversationToolInvocationRowView);
