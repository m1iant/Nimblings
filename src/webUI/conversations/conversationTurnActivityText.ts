import type { ConversationTurnSummaryDTO } from "../../server";
import { type LiveModelTextSnapshot } from "../data/liveModelText";
import { formatElapsed } from "../components/timeFormat";
import { displayStatusText } from "../components/statusText";
import { turnDisplayStatus } from "../flowRuns/runStatus";
import { type LiveStatus } from "../data/liveConnection";
import { type ActivityPresentation } from "./conversationActivityTypes";
import { isTerminalConversationTurn } from "./conversationStatus";
import { thinkingSummary } from "../components/thinkingSummary";
import { parseMcpToolId } from "../operations/operationLabels";


function isCaptainTurn(turn: ConversationTurnSummaryDTO): boolean {
	return turn.actor.kind === "actor" && turn.actor.actor_kind === "captain";
}

/** Avoid flicker between ordinary token bursts without guessing a network failure. */
export const MODEL_TEXT_QUIET_MS = 3_000;

export function conversationTurnActivityPresentation(input: {
	turn: ConversationTurnSummaryDTO;
	live: LiveStatus;
	sessionStatus?: "running" | "pausing" | "paused";
	uncertain: boolean;
	text: LiveModelTextSnapshot;
	selectedToolId?: string;
	selectedToolAt?: string;
	now: number;
}): ActivityPresentation | null {
	const { turn, live, sessionStatus, now } = input;
	if (isTerminalConversationTurn(turn.status)) return null;
	if (input.uncertain)
		return {
			label:
				live === "Reconnecting"
					? "Reconnecting — confirming turn status…"
					: "Turn status unconfirmed — waiting for an update…",
			animated: false,
		};
	if (sessionStatus === "paused")
		return {
			label: "Paused — use Continue Session to resume",
			animated: false,
		};
	if (sessionStatus === "pausing")
		return {
			label: "Pausing — waiting for current work to settle…",
			animated: true,
		};
	// Waiting on a tool, a spawned Agent or a FlowRun is the Turn's own work; Captain waiting for its Agent stays waiting.
	if (turnDisplayStatus(turn) !== "running")
		return {
			label: turnActivityLabel(turn),
			animated: turn.status === "pausing",
		};
	if (turn.model_retry)
		return {
			label:
				turn.model_retry.phase === "retrying"
					? "Retrying model request…"
					: "Waiting to retry model request…",
			animated: turn.model_retry.phase === "retrying",
		};
	const activeTools = turn.dependencies.filter(
		(dependency) =>
			dependency.kind === "tool_operation" &&
			["starting", "running"].includes(dependency.operation_status),
	);
	const tool = activeTools[0];
	// The compact FlowRun row and the Flow card already own this progress.
	// A blocking tool wait can include pause/input/recovery, so it is not "running".
	if (activeTools.length > 0 && activeTools.every(dependency =>
		dependency.kind === "tool_operation" && (dependency.tool_id === "tool:graph.run"))) return null;
	if (tool?.kind === "tool_operation")
		return {
			label: `${tool.operation_status === "starting" ? "Starting" : "Running"} tool: ${toolLabel(tool.tool_id)}${activeTools.length > 1 ? ` (+${activeTools.length - 1})` : ""}`,
			animated: true,
		};
	if (turn.status !== "running")
		return { label: turnActivityLabel(turn), animated: true };
	if (turn.context_compaction) {
		const progress = turn.model_progress?.model_call_id === turn.context_compaction.model_call_id
			? turn.model_progress : undefined;
		const phaseLabel = progress?.progress.phase === "body"
			? "Summary output received"
			: progress?.progress.phase === "tool_arguments"
				? "Preparing context update…"
				: progress ? modelPhaseLabel(progress.progress) : undefined;
		return {
			label: "Updating conversation context…",
			detail: progress
				? `${phaseLabel} · ${elapsedSince(now, progress.phase_since)} in this phase`
				: undefined,
			animated: true,
		};
	}
	const progress =
		turn.active_model_call_id &&
		turn.model_progress?.model_call_id === turn.active_model_call_id
			? turn.model_progress
			: undefined;
	const latestMessage = input.text.messages.at(-1);
	const reasoningAt = input.text.lastReasoningDeltaSentAt;
	const progressAt = progress ? Date.parse(progress.phase_since) : undefined;
	const selectedToolAt = input.selectedToolAt ? Date.parse(input.selectedToolAt) : undefined;
	const summaryAfterProgress = progressAt === undefined ||
		(progress?.progress.phase === "reasoning" ? reasoningAt !== undefined && reasoningAt >= progressAt
			: reasoningAt !== undefined && reasoningAt > progressAt);
	const summaryIsCurrent = latestMessage?.kind === "reasoning" && reasoningAt !== undefined &&
		(input.text.lastVisibleDeltaSentAt === undefined || reasoningAt >= input.text.lastVisibleDeltaSentAt) &&
		(selectedToolAt === undefined || reasoningAt > selectedToolAt) &&
		summaryAfterProgress;
	const phaseIsThinking = progress?.progress.phase === "reasoning" && progressAt !== undefined &&
		(input.text.lastVisibleDeltaSentAt === undefined || progressAt > input.text.lastVisibleDeltaSentAt) &&
		(selectedToolAt === undefined || progressAt > selectedToolAt);
	if (summaryIsCurrent || phaseIsThinking) {
		const summary = summaryIsCurrent ? thinkingSummary(latestMessage.text) : undefined;
		return {
			label: "Thinking",
			...(summary ? { summary } : {}),
			animated: true,
			kind: "thinking",
		};
	}
	const lastTextAt = turn.active_model_call_id
		? input.text.lastVisibleDeltaAt
		: undefined;
	// A later recorded phase supersedes an earlier text burst; delayed DTO refresh
	// must not hide text that is visibly arriving for this exact active call.
	const phaseAfterText =
		progress &&
		input.text.lastVisibleDeltaSentAt !== undefined &&
		Date.parse(progress.phase_since) > input.text.lastVisibleDeltaSentAt;
	if (
		lastTextAt !== undefined &&
		input.text.text.trim() &&
		now - lastTextAt < MODEL_TEXT_QUIET_MS &&
		!phaseAfterText
	)
		return null;
	// Visible output is newer evidence than a lagging preparation/response read.
	if (
		lastTextAt !== undefined &&
		!phaseAfterText &&
		progress?.progress.phase !== "body"
	)
		return {
			label: "Waiting for more output…",
			animated: true,
			detail: `last output ${formatElapsed(Math.max(0, now - lastTextAt))} ago`,
		};
	if (progress) {
		const phaseElapsed = elapsedSince(now, progress.phase_since);
		const phaseDetail = phaseElapsed
			? `${phaseElapsed} in this phase`
			: undefined;
		if (progress.progress.phase === "body") {
			const outputElapsed =
				lastTextAt === undefined
					? elapsedSince(now, progress.last_observed_at)
					: formatElapsed(Math.max(0, now - lastTextAt));
			return {
				label: "Waiting for more output…",
				animated: true,
				detail: [
					phaseDetail,
					outputElapsed
						? `last ${lastTextAt === undefined ? "recorded " : ""}output ${outputElapsed} ago`
						: undefined,
				]
					.filter(Boolean)
					.join(" · "),
			};
		}
		return {
			label: modelPhaseLabel(progress.progress),
			detail: phaseDetail,
			animated: true,
		};
	}
	return {
		label: turnActivityLabel(turn),
		animated: true,
		// A legacy preparing event proves selection, never ongoing execution.
		detail: input.selectedToolId
			? `Last tool selected: ${toolLabel(input.selectedToolId)}`
			: undefined,
	};
}

function modelPhaseLabel(
	progress: NonNullable<
		ConversationTurnSummaryDTO["model_progress"]
	>["progress"],
): string {
	switch (progress.phase) {
		case "preparing_provider_request":
			return "Preparing model request…";
		case "authenticating":
			return "Authenticating with model service…";
		case "requesting":
			return "Requesting model service…";
		case "awaiting_output":
			return "Service responded — waiting for output…";
		case "reasoning":
			return "Thinking…";
		case "reasoning_complete":
			return "Waiting for model output…";
		case "tool_arguments":
			return progress.tool_id
				? `Receiving tool call: ${toolLabel(progress.tool_id)}…`
				: "Receiving tool call…";
		case "tool_call_received":
			return "Tool call received — finishing model response…";
		case "body":
			return "Waiting for more output…";
	}
}

function toolLabel(id: string): string {
	const mcp = parseMcpToolId(id);
	if (mcp) return mcp.server === mcp.tool ? `MCP · ${mcp.tool}` : `MCP · ${mcp.server} / ${mcp.tool}`;
	return id.replace(/^tool:/, "").replace(/[._:-]+/g, " ");
}
function elapsedSince(now: number, timestamp: string): string {
	return formatElapsed(Math.max(0, now - Date.parse(timestamp)));
}

function turnActivityLabel(turn: ConversationTurnSummaryDTO): string {
	switch (turn.status) {
		case "queued":
			return turn.started_at ? "Working…" : "Queued — waiting to start";
		case "running":
			return "Working…";
		case "pausing":
			return "Pausing…";
		case "waiting_input":
			return "Waiting for input";
		case "waiting_agent":
			return isCaptainTurn(turn) ? "Waiting for agent" : "Working…";
		case "waiting_tool":
			return "Working…";
		case "paused":
			return "Paused";
		default:
			return displayStatusText(turn.status);
	}
}
