import type {
	ConversationAgentSummaryDTO,
	OperationDetailDTO,
	OperationDetailView,
	OperationDTO,
	TextPreviewDTO,
} from "../../server";
import type { JsonValue } from "../../core";
import { MessageContent } from "../components/messageMarkdown";
import { formatDuration as formatDefaultDuration } from "../components/timeFormat";
import { exhaustedNoticeText } from "../sessions/sessionStopView";
import { ToolDropdownBudget } from "./toolDropdownBudget";
import { type WebTab } from "../navigation/tab";
import { openAgentExecutionTab, openTeammateConversationTab } from "../navigation/openTab";

export function agentSummaryConversationTab(summary: ConversationAgentSummaryDTO, teammateName?: string): WebTab | undefined {
	if (summary.spawn_state !== "created" || !summary.child_conversation_id || !summary.child_turn_id) return undefined;
	// A Teammate has one Conversation per Session: open exactly the page the sidebar opens.
	if (summary.child_teammate_id) return openTeammateConversationTab(summary.child_teammate_id, teammateName ?? "Teammate");
	const task = summary.task_label;
	return agentChildTab(summary, summary.child_conversation_id, summary.child_turn_id, task);
}

export function agentExecutionConversationTab(detail: OperationDetailDTO, teammateName?: string): WebTab | undefined {
	const view = detail.view;
	if (view.kind !== "agent" || view.spawn_state !== "created" ||
		!view.child_conversation_id || !view.child_turn_id) return undefined;
	if (view.child_teammate_id) return openTeammateConversationTab(view.child_teammate_id, teammateName ?? "Teammate");
	const task = view.prompt_preview?.text.trim().replace(/\s+/g, " ");
	return agentChildTab(view, view.child_conversation_id, view.child_turn_id, task);
}


/** Builds the child Turn tab after each source has selected its task text. */
function agentChildTab(
	child: Pick<Extract<OperationDetailView, { kind: "agent" }>, "child_actor_kind" | "parent_conversation_id" | "parent_turn_id">,
	conversationId: string,
	turnId: string,
	task: string | undefined,
): WebTab {
	return openAgentExecutionTab({
		conversationId,
		nimblingConversationId: child.child_actor_kind === "nimbling" ? conversationId : undefined,
		turnId,
		title: task ? `Agent: ${task.length > 60 ? `${task.slice(0, 59)}…` : task}` : "Agent task",
		parentConversationId: child.parent_conversation_id,
		parentTurnId: child.parent_turn_id,
	});
}

/** A final transcript result can arrive before an older first detail response. */
export function agentDetailNeedsTerminalRefresh(input: {
	detail?: OperationDetailDTO;
	status: string;
	terminalAt?: string;
}): boolean {
	const view = input.detail?.view;
	if (input.detail?.view_boundary.kind !== "current_latest" || view?.kind !== "agent") return false;
	const transcriptTerminal = input.terminalAt !== undefined ||
		["success", "failure", "finished", "crashed", "completed", "failed", "cancelled", "interrupted"].includes(input.status);
	if (!transcriptTerminal) return false;
	const operation = input.detail.operation;
	if (!["finished", "crashed"].includes(operation.operation_status)) return true;
	return input.terminalAt !== undefined && operation.terminal_at === undefined;
}

export function agentPromptForView(
	view: OperationDetailView,
): TextPreviewDTO | undefined {
	if (view.kind === "agent") return view.prompt_preview;
	if (view.kind !== "tool" || view.tool_id !== "tool:agent.spawn")
		return undefined;
	return agentPromptFromInput(view.input_value);
}

/** The only supported fallback envelope is the actual tool-call arguments. */
export function agentPromptFromInput(
	value: JsonValue | undefined,
): TextPreviewDTO | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	if (typeof value.prompt === "string") {
		return {
			text: value.prompt,
			truncated: false,
			omitted_chars: 0,
			max_chars: value.prompt.length,
		};
	}
	if (value.arguments_json !== undefined) {
		try {
			const input =
				typeof value.arguments_json === "string"
					? (JSON.parse(value.arguments_json) as JsonValue)
					: value.arguments_json;
			if (
				input &&
				typeof input === "object" &&
				!Array.isArray(input) &&
				typeof input.prompt === "string"
			) {
				return {
					text: input.prompt,
					truncated: false,
					omitted_chars: 0,
					max_chars: input.prompt.length,
				};
			}
		} catch {
			// An incomplete serialized envelope is not a readable task prompt.
		}
	}
	return undefined;
}

export function agentToolCompactPresentation(input: {
	summary?: ConversationAgentSummaryDTO;
	view?: OperationDetailView;
	operation?: OperationDTO;
	prompt?: TextPreviewDTO;
	status: string;
	/** Resolved name of the child Teammate, when the child runs as one. */
	teammateName?: string;
	/** How the row writes the duration; Notebook writes long ones as hours and minutes. */
	formatDuration?: (startedAt?: string, finishedAt?: string) => string;
}) {
	const view = input.view?.kind === "agent" ? input.view : undefined;
	const formatDuration = input.formatDuration ?? formatDefaultDuration;
	const prompt = (view ? agentPromptForView(view) : undefined) ?? input.prompt;
	const task = prompt?.text.trim().replace(/\s+/g, " ");
	const teammateId = input.summary?.child_teammate_id ?? view?.child_teammate_id;
	const isTeammate = Boolean(teammateId) || input.summary?.child_actor_kind === "teammate" || view?.child_actor_kind === "teammate";
	const taskText = input.summary?.task_label ?? (task
		? task.length > 160
			? `${task.slice(0, 159)}…`
			: task
		: "Delegated task");
	const name = input.teammateName ?? teammateId;
	const status = input.summary?.child_turn_status ?? view?.child_turn_status ?? view?.outcome ?? input.status;
	// A background spawn's call has ended: the parent does not wait, so a running child is not shown as waiting.
	const resultPending = input.summary?.mode === "background" &&
		!["completed", "failed", "cancelled", "interrupted"].includes(status);
	return {
		title: isTeammate ? "Teammate" : "Agent",
		teammateId: teammateId,
		task: isTeammate && name ? `${name} · ${taskText}` : taskText,
		status: resultPending ? "sent" : status,
		...(resultPending ? { statusText: "Sent · result comes later" } : input.summary?.mode === "background"
			? { statusText: `${status.replaceAll("_", " ")} · ${input.summary.result_delivered ? "result delivered" : input.summary.result_delivery_exhausted ? exhaustedNoticeText("this agent's result") : "result not delivered yet"}` }
			: {}),
		duration:
			formatDuration(input.summary?.child_started_at, input.summary?.child_terminal_at) ||
			formatDuration(view?.child_started_at, view?.child_terminal_at) ||
			formatDuration(input.operation?.started_at, input.operation?.terminal_at),
	};
}

export function AgentPromptDetails(props: {
	prompt?: TextPreviewDTO;
	compact?: boolean;
}) {
	const budget = new ToolDropdownBudget();
	const selected = props.compact
		? budget.takeText(props.prompt?.text, { record: true })
		: { text: props.prompt?.text, truncated: false };
	const omitted =
		(budget.omission()?.characters ?? 0) + (props.prompt?.omitted_chars ?? 0);
	return (
		<div className="inline-operation-body agent-task-prompt">
			{selected.text ? (
				<MessageContent text={selected.text} />
			) : (
				<p className="muted">Task prompt is unavailable.</p>
			)}
			{omitted > 0 ? (
				<p className="muted" role="status">
					Prompt preview bounded · {omitted} characters omitted.
				</p>
			) : null}
		</div>
	);
}
