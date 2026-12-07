import type { ConversationTurnSummaryDTO } from "../../server";
import { turnDisplayStatus } from "../flowRuns/runStatus";
import { type ThinkingSummary, type HeldThinking, type ActivityPresentation } from "../conversations/conversationActivityTypes";


/** About three lines of the activity row; older text is dropped at the start, never the newest. */
export const THINKING_SUMMARY_CHARS = 360;
/** How long a summary stays after the model moved on, unless nothing newer is visible yet. */
export const THINKING_SUMMARY_HOLD_MS = 5_000;

/** Splits a summary like "**Checking files**\n\nI read…" into its last heading and the text after it. */
export function thinkingSummary(raw: string): ThinkingSummary | undefined {
	let title: string | undefined;
	let text = raw;
	const headings = [...raw.matchAll(/\*\*([^*\n]+?)\*\*/g)];
	const last = headings.at(-1);
	if (last?.index !== undefined) {
		const before = raw.slice(0, last.index).trim();
		const after = raw.slice(last.index + last[0].length);
		// A heading is bold text on its own at the start of a part, not bold words inside a sentence.
		if (!before || /\n\s*$/.test(raw.slice(0, last.index))) {
			title = last[1]!.trim();
			text = after;
		}
	}
	const flat = text.replace(/\s+/g, " ").trim();
	if (!title && !flat) return undefined;
	const truncated = flat.length > THINKING_SUMMARY_CHARS;
	return { ...(title ? { title } : {}), text: truncated ? `…${flat.slice(-(THINKING_SUMMARY_CHARS - 1))}` : flat, truncated };
}

/**
 * Whether a summary that is no longer current still shows: for the same Turn while it works, at least
 * THINKING_SUMMARY_HOLD_MS, and longer while nothing newer (reply text, a tool, the next model call) is
 * visible. A Turn that waits, pauses, fails, ends or is uncertain shows its real state at once; a new
 * summary simply replaces the held one, so quick updates never queue up.
 */
export function heldThinkingPresentation(input: {
	held: HeldThinking | undefined;
	current: ActivityPresentation | null;
	turn: ConversationTurnSummaryDTO;
	uncertain: boolean;
	sessionStatus?: "running" | "pausing" | "paused";
	/** Server times of the latest visible reply text and of the latest tool selection, if any. */
	lastVisibleTextSentAt?: number;
	selectedToolSentAt?: number;
	now: number;
}): ActivityPresentation | null | undefined {
	const { held, current, turn } = input;
	if (!held || current?.summary || held.turn_id !== turn.turn_id) return undefined;
	if (input.uncertain || input.sessionStatus === "paused" || input.sessionStatus === "pausing" || turnDisplayStatus(turn) !== "running") return undefined;
	if (current && !current.animated) return undefined;
	const toolActive = turn.dependencies.some(dependency => dependency.kind === "tool_operation" && ["starting", "running"].includes(dependency.operation_status)) ||
		turn.model_progress?.progress.phase === "tool_arguments" || turn.model_progress?.progress.phase === "tool_call_received";
	// Reply text, a tool, the next model call or a new thinking phase is something newer to look at.
	const after = (at: number | undefined) => at !== undefined && held.summary_sent_at !== undefined && at > held.summary_sent_at;
	const newerVisible = current === null || current.kind === "thinking" || toolActive || turn.active_model_call_id !== held.model_call_id ||
		after(input.lastVisibleTextSentAt) || after(input.selectedToolSentAt);
	if (newerVisible && input.now - held.last_shown_at >= THINKING_SUMMARY_HOLD_MS) return undefined;
	// The row still says what is happening now; the summary sits under it.
	return { label: current?.label ?? "Writing the reply…", ...(current?.detail ? { detail: current.detail } : {}), animated: true, kind: "thinking", summary: held.summary };
}
