import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationTurnSummaryDTO } from "../../../../../server";
import { idSchema } from "../../../../../core";
import { ConversationTurnActivity } from "../../../../../webUI/conversations/conversationTurnActivity";
import { ConversationActivityContext } from "../../../../../webUI/conversations/conversationActivityContext";
import { heldThinkingPresentation, THINKING_SUMMARY_CHARS, THINKING_SUMMARY_HOLD_MS, thinkingSummary } from "../../../../../webUI/components/thinkingSummary";
import { MODEL_TEXT_QUIET_MS } from "../../../../../webUI/conversations/conversationTurnActivityText";
import { liveModelActivityStore } from "../../../../../webUI/data/liveModelActivity";
import {
	liveModelTextStore,
	modelTextStreamId,
} from "../../../../../webUI/data/liveModelText";

const sessionId = idSchema.parse("session_progress_ui");
const start = Date.parse("2026-09-23T10:00:00Z");
type Progress = NonNullable<
	ConversationTurnSummaryDTO["model_progress"]
>["progress"];

function turn(progress?: Progress): ConversationTurnSummaryDTO {
	return {
		turn_id: "turn_progress",
		conversation_id: "conversation_progress",
		turn_ordinal: 1,
		status: "running",
		actor: {
			actor_id: "actor_captain",
			kind: "actor",
			actor_kind: "captain",
			lifecycle: "active",
		},
		input_item_id: "input",
		retry_captain_turn_id: "turn_progress",
		retry_ordinal: 0,
		ready_event_seq: 1,
		items: [],
		dependencies: [],
		active_model_call_id: "model_current",
		target_ref: {
			kind: "conversation",
			session_id: sessionId,
			conversation_id: "conversation_progress",
		},
		created_at: new Date(start).toISOString(),
		...(progress
			? {
					model_progress: {
						model_call_id: "model_current",
						progress,
						phase_since: new Date(start).toISOString(),
						last_observed_at: new Date(start).toISOString(),
						event_seq: 4,
					},
				}
			: {}),
	};
}

function render(
	active: ConversationTurnSummaryDTO,
	context: React.ContextType<typeof ConversationActivityContext> = {
		live: "Live",
	},
) {
	return renderToStaticMarkup(
		<ConversationActivityContext.Provider value={context}>
			<ConversationTurnActivity sessionId={sessionId} turn={active} />
		</ConversationActivityContext.Provider>,
	);

}

function text(
	id: string,
	content: string,
	modelCallId = "model_current",
	sequence = 1,
) {
	liveModelTextStore.append({
		kind: "content_delta",
		content_kind: "model_text",
		session_id: sessionId,
		server_message_id: id,
		sent_at: new Date(start).toISOString(),
		stream_id: modelTextStreamId(modelCallId),
		text_delta: content,
		sequence,
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(start + 12_000);
});
afterEach(() => {
	liveModelTextStore.clearSession(sessionId);
	liveModelActivityStore.clearSession(sessionId);
	vi.useRealTimers();
});

describe("model request activity", () => {
	it("shows only the current thinking summary and clears it at tool, body, next thinking and terminal transitions", () => {
		const active = turn({ phase: "reasoning", evidence: "reasoning_event" });
		const streamId = modelTextStreamId("model_current");
		const reason = (id: string, summary: string, at: number, sequence: number) => liveModelTextStore.append({
			kind: "content_delta", content_kind: "model_reasoning", session_id: sessionId,
			server_message_id: id, sent_at: new Date(start + at).toISOString(), stream_id: streamId,
			message_id: id, text_delta: summary, sequence,
		});
		reason("first-reason", "Checking the files", 100, 1);
		expect(render(active)).toContain("Thinking");
		expect(render(active)).toContain("Checking the files");
		reason("second-reason", "Choosing a safer edit", 200, 2);
		expect(render(active)).toContain("Choosing a safer edit");
		expect(render(active)).not.toContain("Checking the files");
		const initialProgress = active.model_progress;
		if (!initialProgress) throw new Error("Expected active model progress.");
		active.model_progress = { ...initialProgress, progress: {
			phase: "reasoning_complete", evidence: "reasoning_item_completed",
		}, phase_since: new Date(start + 250).toISOString() };
		expect(render(active)).toContain("Waiting for model output");
		expect(render(active)).not.toContain("Choosing a safer edit");
		active.model_progress = { ...active.model_progress, progress: {
			phase: "reasoning", evidence: "reasoning_event",
		}, phase_since: new Date(start + 275).toISOString() };
		expect(render(active)).toContain("Thinking");
		expect(render(active)).not.toContain("Choosing a safer edit");
		reason("third-reason", "Checking the new result", 280, 3);
		expect(render(active)).toContain("Checking the new result");
		active.model_progress = { ...active.model_progress, progress: {
			phase: "tool_arguments", evidence: "tool_call_event", tool_call_id: "call", tool_id: "tool:file.read",
		}, phase_since: new Date(start + 300).toISOString() };
		expect(render(active)).toContain("Receiving tool call: file read");
		expect(render(active)).not.toContain("Choosing a safer edit");
		active.model_progress = { ...active.model_progress, progress: {
			phase: "tool_call_received", evidence: "tool_call_completed", tool_call_id: "call", tool_id: "tool:file.read",
		}, phase_since: new Date(start + 400).toISOString() };
		expect(render(active)).toContain("Tool call received — finishing model response");
		text("body-after-reason", "Here is the answer.", "model_current", 4);
		active.model_progress = { ...active.model_progress, progress: { phase: "body", evidence: "text_delta" },
			phase_since: new Date(start + 500).toISOString() };
		expect(render(active)).not.toContain("Thinking");
		active.model_progress = { ...active.model_progress, progress: { phase: "reasoning", evidence: "reasoning_event" },
			phase_since: new Date(start + 600).toISOString() };
		reason("fourth-reason", "One more check", 700, 5);
		expect(render(active)).toContain("One more check");
		active.status = "completed";
		expect(render(active)).toBe("");
	});
	it.each([
		[
			{ phase: "preparing_provider_request", evidence: "model_call_started" },
			"Preparing model request…",
		],
		[
			{ phase: "authenticating", evidence: "auth_resolution_started" },
			"Authenticating with model service…",
		],
		[
			{ phase: "requesting", evidence: "model_fetch_started" },
			"Requesting model service…",
		],
		[
			{ phase: "awaiting_output", evidence: "http_success_headers" },
			"Service responded — waiting for output…",
		],
		[
			{ phase: "reasoning", evidence: "reasoning_event" },
			"Thinking",
		],
		[
			{ phase: "reasoning_complete", evidence: "reasoning_item_completed" },
			"Waiting for model output…",
		],
		[
			{
				phase: "tool_arguments",
				evidence: "tool_call_event",
				tool_call_id: "call",
				tool_id: "tool:file.read",
			},
			"Receiving tool call: file read…",
		],
		[
			{ phase: "tool_call_received", evidence: "tool_call_completed", tool_call_id: "call", tool_id: "tool:file.read" },
			"Tool call received — finishing model response…",
		],
		[{ phase: "body", evidence: "text_delta" }, "Waiting for more output…"],
	] satisfies Array<[Progress, string]>)(
		"renders recorded phase %j and elapsed time after reload",
		(progress, label) => {
			const html = render(turn(progress));
			expect(html).toContain(label);
			if (progress.phase === "reasoning") {
				expect(html).toContain('data-thinking="true"');
				expect(html).not.toContain("in this phase");
			} else expect(html).toContain("12s in this phase");
			expect(html).not.toMatch(/accepted|Running tool/);
		},
	);

	it("hides only during recent actual body deltas and returns neutral waiting after a quiet interval", () => {
		const active = turn({ phase: "body", evidence: "text_delta" });
		text("first", "An introduction.");
		expect(render(active)).toBe("");
		vi.advanceTimersByTime(MODEL_TEXT_QUIET_MS - 1);
		expect(render(active)).toBe("");
		vi.advanceTimersByTime(1);
		const waiting = render(active);
		expect(waiting).toContain("Waiting for more output…");
		expect(waiting).toContain("15s in this phase");
		expect(waiting).toContain("last output 3s ago");
		expect(waiting).not.toMatch(/failed|Reconnecting|retry|Thinking/);
		text("second", " More content.", "model_current", 2);
		expect(render(active)).toBe("");
	});

	it("does not extend body suppression for replayed, stale or whitespace-only deltas", () => {
		const active = turn({ phase: "body", evidence: "text_delta" });
		text("first", "Visible", "model_current", 3);
		vi.advanceTimersByTime(MODEL_TEXT_QUIET_MS);
		text("first", "Visible", "model_current", 3);
		text("older", "Late old text", "model_current", 2);
		text("space", "\n  ", "model_current", 4);
		expect(render(active)).toContain("last output 3s ago");
	});

	it("lets visible body precede a delayed progress read, but a newer recorded phase wins", () => {
		const active = turn({
			phase: "awaiting_output",
			evidence: "http_success_headers",
		});
		text("body", "Live response");
		expect(render(active)).toBe("");
		vi.advanceTimersByTime(500);
		active.model_progress = {
			model_call_id: "model_current",
			event_seq: 8,
			progress: {
				phase: "tool_arguments",
				evidence: "tool_call_event",
				tool_call_id: "call",
				tool_id: "tool:shell.exec",
			},
			phase_since: new Date(Date.now()).toISOString(),
			last_observed_at: new Date(Date.now()).toISOString(),
		};
		expect(render(active)).toContain("Receiving tool call: shell exec…");
		expect(render(active)).not.toContain("Running tool");
	});

	it("keeps exact new call activity visible and ignores unowned progress", () => {
		const active = turn({ phase: "body", evidence: "text_delta" });
		text("old_body", "Old call body");
		active.active_model_call_id = "model_next";
		expect(render(active)).toContain("Working…");
		expect(render(active)).not.toContain("Waiting for more output");
		if (active.model_progress)
			active.model_progress.model_call_id = "model_compaction";
		expect(render(active)).toContain("Working…");
		delete active.active_model_call_id;
		expect(render(active)).toContain("Working…");
	});

	it.each([
		[{ phase: "preparing_provider_request", evidence: "model_call_started" }, "Preparing model request…"],
		[{ phase: "authenticating", evidence: "auth_resolution_started" }, "Authenticating with model service…"],
		[{ phase: "requesting", evidence: "model_fetch_started" }, "Requesting model service…"],
		[{ phase: "awaiting_output", evidence: "http_success_headers" }, "Service responded — waiting for output…"],
		[{ phase: "reasoning", evidence: "reasoning_event" }, "Thinking…"],
		[{ phase: "body", evidence: "text_delta" }, "Summary output received"],
	] satisfies Array<[Progress, string]>)("shows compaction phase %j without exposing or suppressing for summary text", (progress, label) => {
		const active = turn(progress);
		delete active.active_model_call_id;
		active.context_compaction = { model_call_id: "model_current" };
		text("internal_summary", "Private context summary");
		const html = render(active);
		expect(html).toContain("Updating conversation context…");
		expect(html).toContain(label);
		expect(html).toContain("12s in this phase");
		expect(html).not.toContain("Private context summary");
		expect(html).not.toContain("Waiting for more output");
	});

	it("rejects stale compaction progress and preserves pause, retry, connection and terminal precedence", () => {
		const active = turn({ phase: "awaiting_output", evidence: "http_success_headers" });
		delete active.active_model_call_id;
		active.context_compaction = { model_call_id: "model_next" };
		expect(render(active)).toContain("Updating conversation context…");
		expect(render(active)).not.toContain("Service responded");
		active.model_retry = { episode_id: "retry", attempts_started: 2, first_failed_at: new Date(start).toISOString(), phase: "waiting" };
		expect(render(active)).toContain("Waiting to retry model request…");
		expect(render(active, { live: "Live", sessionStatus: "paused" })).toContain("Continue Session");
		expect(render(active, { live: "Reconnecting" })).toContain("confirming turn status");
		active.status = "completed";
		expect(render(active)).toBe("");
	});

	it("uses server timestamps for phase ordering and local time only for quiet duration", () => {
		vi.setSystemTime(start - 60_000);
		const active = turn({
			phase: "awaiting_output",
			evidence: "http_success_headers",
		});
		text("skew_body", "Visible despite the browser clock being behind");
		expect(render(active)).toBe("");
		vi.advanceTimersByTime(MODEL_TEXT_QUIET_MS);
		expect(render(active)).toContain("Waiting for more output");
		vi.setSystemTime(start + 60_000);
		text("skew_next", "Next body", "model_current", 2);
		expect(render(active)).toBe("");
		active.model_progress = {
			model_call_id: "model_current",
			event_seq: 9,
			progress: {
				phase: "tool_arguments",
				evidence: "tool_call_event",
				tool_call_id: "call",
			},
			phase_since: new Date(start + 500).toISOString(),
			last_observed_at: new Date(start + 500).toISOString(),
		};
		expect(render(active)).toContain("Receiving tool call…");
	});

	it.each([
		["queued", "Queued — waiting to start"],
		["pausing", "Pausing…"],
		["paused", "Paused"],
		["waiting_input", "Waiting for input"],
		// A tool call is the Turn's own work; Captain waiting for its spawned Agent stays waiting.
		["waiting_agent", "Waiting for agent"],
		["waiting_tool", "Working…"],
	] as const)("keeps %s authoritative during visible body", (status, label) => {
		const active = turn({ phase: "body", evidence: "text_delta" });
		active.status = status;
		text("body", "Visible");
		expect(render(active)).toContain(label);
	});

	it("shows a Turn that started and went back to queued as working", () => {
		const active = turn({ phase: "body", evidence: "text_delta" });
		active.status = "queued";
		active.started_at = new Date(start).toISOString();
		text("body", "Visible");
		expect(render(active)).not.toContain("Queued");
	});

	it("shows an AINode or Teammate Turn waiting for its spawned Agent as working, Captain as waiting", () => {
		const captainTurn = turn({ phase: "body", evidence: "text_delta" });
		captainTurn.status = "waiting_agent";
		text("body", "Visible");
		expect(render(captainTurn)).toContain("Waiting for agent");
		expect(render(captainTurn)).not.toContain("working-dots");
		const node = { ...captainTurn, actor: { kind: "actor", actor_id: "actor_teammate", actor_kind: "teammate", lifecycle: "active" } } as ConversationTurnSummaryDTO;
		expect(render(node)).toContain("Working…");
		expect(render(node)).not.toContain("Waiting for agent");
	});

	it("keeps Session pause, uncertain connection and provider retry above recent text and progress", () => {
		const active = turn({ phase: "body", evidence: "text_delta" });
		text("body", "Visible");
		active.model_retry = {
			episode_id: "retry",
			attempts_started: 2,
			first_failed_at: new Date(start).toISOString(),
			phase: "waiting",
		};
		expect(render(active)).toContain("Waiting to retry model request…");
		expect(render(active)).not.toContain("working-dots");
		active.model_retry.phase = "retrying";
		expect(render(active)).toContain("Retrying model request…");
		expect(render(active, { live: "Live", sessionStatus: "paused" })).toContain(
			"Continue Session",
		);
		expect(
			render(active, { live: "Live", sessionStatus: "pausing" }),
		).toContain("waiting for current work to settle");
		expect(render(active, { live: "Reconnecting" })).toContain(
			"confirming turn status",
		);
		expect(
			render(active, { live: "Live", readStateUncertain: true }),
		).toContain("Turn status unconfirmed");
	});

	it("shows real ToolInvocation state independently of model selection and body", () => {
		const active = turn({ phase: "body", evidence: "text_delta" });
		text("body", "Visible");
		active.dependencies = [
			{
				kind: "tool_operation",
				tool_invocation_id: "invocation",
				tool_id: "tool:file.read",
				operation_status: "starting",
			},
		];
		expect(render(active)).toContain("Starting tool: file read");
		const dependency = active.dependencies[0];
		if (dependency?.kind !== "tool_operation") throw new Error("Expected tool dependency");
		dependency.operation_status = "running";
		expect(render(active)).toContain("Running tool: file read");
		dependency.operation_status = "finished";
		expect(render(active)).toBe("");
		vi.advanceTimersByTime(MODEL_TEXT_QUIET_MS);
		expect(render(active)).toContain("Waiting for more output");
	});

	it("leaves FlowRun progress to its Flow summary instead of repeating running tool", () => {
		const active = turn();
		active.status = "waiting_tool";
		active.dependencies = [{ kind: "tool_operation", tool_invocation_id: "run", tool_id: "tool:graph.run", operation_status: "running" }];
		expect(render(active)).toBe("");
		expect(render(active, { live: "Reconnecting" })).toContain("confirming turn status");
		expect(render(active, { live: "Live", sessionStatus: "paused" })).toContain("Paused");
	});

	it.each(["completed", "failed", "cancelled", "interrupted"] as const)(
		"clears activity for terminal %s",
		(status) => {
			const active = turn({ phase: "reasoning", evidence: "reasoning_event" });
			active.status = status;
			expect(render(active, { live: "Offline" })).toBe("");
		},
	);

	it("does not animate an old selected tool as ongoing work", () => {
		liveModelActivityStore.append({
			kind: "model_activity",
			session_id: sessionId,
			server_message_id: "selected",
			sent_at: new Date(start).toISOString(),
			model_call_id: "model_current",
			tool_call_id: "call",
			tool_id: "tool:file.read",
			status: "preparing",
		});
		expect(render(turn())).toContain("Last tool selected: file read");
		const active = turn({
			phase: "requesting",
			evidence: "model_fetch_started",
		});
		expect(render(active)).toContain("Requesting model service…");
		expect(render(active)).not.toContain("Last tool selected");
	});

	it("shows a summary's heading on its own line and keeps the newest text, cutting old text at the start", () => {
		expect(thinkingSummary("**Checking the files**\n\nI read the config first.")).toEqual({ title: "Checking the files", text: "I read the config first.", truncated: false });
		// Bold words inside a sentence are not a heading.
		expect(thinkingSummary("I will **not** touch tests.")).toEqual({ text: "I will **not** touch tests.", truncated: false });
		const long = thinkingSummary(`**Planning**\n\n${"old words ".repeat(60)}the newest sentence.`);
		expect(long?.title).toBe("Planning");
		expect(long?.truncated).toBe(true);
		expect(long?.text.startsWith("…")).toBe(true);
		expect(long?.text.endsWith("the newest sentence.")).toBe(true);
		expect(long?.text.length).toBe(THINKING_SUMMARY_CHARS);
		const html = (() => {
			const active = turn({ phase: "reasoning", evidence: "reasoning_event" });
			liveModelTextStore.append({
				kind: "content_delta", content_kind: "model_reasoning", session_id: sessionId,
				server_message_id: "titled", sent_at: new Date(start + 100).toISOString(), stream_id: modelTextStreamId("model_current"),
				message_id: "titled", text_delta: "**Reading the plan**\n\nThe plan has three steps.", sequence: 1,
			});
			return render(active);
		})();
		expect(html).toContain('<strong class="turn-activity-summary-title">Reading the plan</strong>');
		expect(html).toContain("The plan has three steps.");
	});

	it("holds the last summary for a while after the model moves on, and drops it at once when the Turn waits or ends", () => {
		const summary = { title: "Checking", text: "Looking at the test output.", truncated: false };
		const active = turn({ phase: "tool_call_received", evidence: "tool_call_completed", tool_call_id: "call", tool_id: "tool:file.read" });
		const held = { turn_id: active.turn_id, model_call_id: "model_current", summary, last_shown_at: start };
		const toolPhase = { label: "Tool call received — finishing model response…", animated: true };
		const hold = (now: number, current: Parameters<typeof heldThinkingPresentation>[0]["current"] = toolPhase, turnValue = active) =>
			heldThinkingPresentation({ held, current, turn: turnValue, uncertain: false, now });
		// Short reasoning right before a tool call: still readable, under the real phase.
		expect(hold(start + 1_000)).toMatchObject({ label: toolPhase.label, summary });
		// Something newer is visible and the hold is over.
		expect(hold(start + THINKING_SUMMARY_HOLD_MS)).toBeUndefined();
		// Nothing newer visible yet (waiting for output): it stays longer than the hold.
		const waitingOutput = turn({ phase: "reasoning_complete", evidence: "reasoning_item_completed" });
		expect(hold(start + 20_000, { label: "Waiting for model output…", animated: true }, waitingOutput)).toMatchObject({ summary });
		// A new summary replaces it instead of queueing behind it.
		expect(hold(start + 1_000, { label: "Thinking", animated: true, kind: "thinking", summary: { text: "Next", truncated: false } })).toBeUndefined();
		// Waiting for the user, ending, or another Turn shows the real state at once.
		expect(hold(start + 1_000, { label: "Waiting for input", animated: false }, { ...active, status: "waiting_input" })).toBeUndefined();
		expect(hold(start + 1_000, null, { ...active, status: "failed" })).toBeUndefined();
		expect(hold(start + 1_000, toolPhase, { ...active, turn_id: "turn_next" })).toBeUndefined();
		expect(heldThinkingPresentation({ held, current: toolPhase, turn: active, uncertain: false, sessionStatus: "paused", now: start + 1_000 })).toBeUndefined();
		// Reply text that came after the summary is newer: once the hold is over the summary leaves,
		// even when the row has gone back to "Waiting for more output…".
		const timed = { ...held, summary_sent_at: start };
		const waitingMore = { label: "Waiting for more output…", animated: true };
		expect(heldThinkingPresentation({ held: timed, current: waitingMore, turn: waitingOutput, uncertain: false, now: start + 20_000, lastVisibleTextSentAt: start + 10 })).toBeUndefined();
		expect(heldThinkingPresentation({ held: timed, current: waitingMore, turn: waitingOutput, uncertain: false, now: start + 20_000 })).toMatchObject({ summary });
		// A running Session is the normal case and keeps the hold.
		expect(heldThinkingPresentation({ held, current: toolPhase, turn: active, uncertain: false, sessionStatus: "running", now: start + 1_000 })).toMatchObject({ summary });
	});
});
