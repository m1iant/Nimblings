import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type ServerPush, idSchema } from "../../../../../core";
import {
	createLiveModelActivityStore,
	liveModelActivityStore,
} from "../../../../../webUI/data/liveModelActivity";
import {
	createLiveModelTextStore,
	liveModelTextStore,
	modelTextStreamId,
} from "../../../../../webUI/data/liveModelText";
import { ConversationStreamingMessageRow } from "../../../../../webUI/conversations/conversationStreamingMessageRow";

const sessionId = idSchema.parse("session_live_model_text");
const modelCallId = "model_call_live_model_text";
const streamId = modelTextStreamId(modelCallId);

afterEach(() => {
	liveModelTextStore.clearSession(sessionId);
	liveModelActivityStore.clearSession(sessionId);
});

describe("live model text", () => {
	it("tracks only accepted visible delta time with stable snapshots and exact stream cleanup", () => {
		let now = 100;
		const store = createLiveModelTextStore({ now: () => now, maxStreamCharacters: 16 });
		const empty = store.getSnapshot(sessionId, streamId);
		expect(store.getSnapshot(sessionId, streamId)).toBe(empty);
		store.append(delta("space", 0, "  "));
		expect(store.getSnapshot(sessionId, streamId).lastVisibleDeltaAt).toBeUndefined();
		store.append(delta("visible", 2, "Visible"));
		const visible = store.getSnapshot(sessionId, streamId);
		expect(visible).toEqual({ text: "  Visible", messages: [{ id: "legacy", text: "  Visible", phase: undefined }], lastVisibleDeltaAt: 100, lastVisibleDeltaSentAt: Date.parse(delta("visible", 2, "Visible").sent_at) });
		now = 200;
		store.append(delta("visible", 2, "Visible"));
		store.append(delta("old", 1, "Old"));
		store.append(delta("large", 3, "x".repeat(20)));
		expect(store.getSnapshot(sessionId, streamId)).toBe(visible);
		store.append(delta("space_after", 3, "\n"));
		expect(store.getSnapshot(sessionId, streamId).lastVisibleDeltaAt).toBe(100);
		expect(store.getSnapshot("other_session", streamId)).toBe(empty);
		store.append(delta("last", 4, "!"));
		expect(store.getSnapshot(sessionId, streamId).lastVisibleDeltaAt).toBe(200);
		store.clear(sessionId, streamId);
		expect(store.getSnapshot(sessionId, streamId)).toBe(empty);
	});

	it("appends ordered deltas and notifies only the matching stream", () => {
		const store = createLiveModelTextStore();
		const matchingListener = vi.fn();
		const otherListener = vi.fn();
		store.subscribe(sessionId, streamId, matchingListener);
		store.subscribe("session_other", streamId, otherListener);

		store.append(delta("push_1", 0, "# Long "));
		store.append(delta("push_2", 1, "answer"));

		expect(store.get(sessionId, streamId)).toBe("# Long answer");
		expect(matchingListener).toHaveBeenCalledTimes(2);
		expect(otherListener).not.toHaveBeenCalled();
	});

	it("coalesces browser-paced deltas into one render notification", () => {
		const scheduled: Array<() => void> = [];
		const delays: number[] = [];
		const store = createLiveModelTextStore({
			notificationScheduler: (flush, delayMs) => {
				scheduled.push(flush);
				delays.push(delayMs);
			},
		});
		const listener = vi.fn();
		store.subscribe(sessionId, streamId, listener);

		store.append(delta("push_1", 0, "# Long "));
		store.append(delta("push_2", 1, "answer"));

		expect(store.get(sessionId, streamId)).toBe("# Long answer");
		expect(scheduled).toHaveLength(1);
		expect(delays).toEqual([0]);
		expect(listener).not.toHaveBeenCalled();

		scheduled[0]?.();
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it("throttles only long renders and immediately converges when cleared", () => {
		const scheduled: Array<() => void> = [];
		const delays: number[] = [];
		const store = createLiveModelTextStore({
			notificationScheduler: (flush, delayMs) => {
				scheduled.push(flush);
				delays.push(delayMs);
			},
		});
		const listener = vi.fn();
		store.subscribe(sessionId, streamId, listener);

		store.append(delta("push_long", 0, "x".repeat(70 * 1024)));
		expect(delays).toEqual([160]);
		expect(listener).not.toHaveBeenCalled();

		store.clear(sessionId, streamId);
		expect(store.get(sessionId, streamId)).toBe("");
		expect(listener).toHaveBeenCalledTimes(1);

		scheduled[0]?.();
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it("deduplicates replayed pushes and rejects an out-of-order older delta", () => {
		const store = createLiveModelTextStore();
		store.append(delta("push_2", 2, "second"));
		store.append(delta("push_2", 2, "second"));
		store.append(delta("push_1", 1, "first"));

		expect(store.get(sessionId, streamId)).toBe("second");
	});

	it("ignores non-model output and isolates explicit session cleanup", () => {
		const store = createLiveModelTextStore();
		store.append(delta("push_1", 0, "kept"));
		store.append({
			...delta("shell_push", 1, "ignored"),
			content_kind: "shell_stdout",
		});
		store.append({
			...delta("other_push", 0, "other"),
			session_id: idSchema.parse("session_other"),
		});

		store.clearSession(sessionId);

		expect(store.get(sessionId, streamId)).toBe("");
		expect(store.get("session_other", streamId)).toBe("other");
	});

	it("bounds transient text without affecting the durable final-message path", () => {
		const store = createLiveModelTextStore({ maxStreamCharacters: 5 });
		store.append(delta("push_1", 0, "12345"));
		store.append(delta("push_2", 1, "6"));

		expect(store.get(sessionId, streamId)).toBe("12345");
	});

	it("renders partial Markdown in Streamdown streaming mode", () => {
		liveModelTextStore.append(
			delta("push_render", 0, "## Partial\n\n```ts\nconst value = 1;"),
		);

		const html = renderToStaticMarkup(
			createElement(ConversationStreamingMessageRow, {
				sessionId,
				modelCallId,
			}),
		);

		expect(html).toContain(`streaming-message-${modelCallId}`);
		expect(html).toContain('data-streamdown="heading-2"');
		expect(html).toContain("Partial");
		expect(html).toContain("const value = 1;");
		expect(html).not.toContain("Working…");
	});

	it("renders commentary as its own live message before the final message", () => {
		liveModelTextStore.append({ ...delta("comment_1", 0, "Checking"), message_id: "msg_comment", message_phase: "commentary" });
		liveModelTextStore.append({ ...delta("comment_2", 1, " files."), message_id: "msg_comment", message_phase: "commentary" });
		liveModelTextStore.append({ ...delta("final_1", 2, "Done."), message_id: "msg_final", message_phase: "final_answer" });
		const snapshot = liveModelTextStore.getSnapshot(sessionId, streamId);
		expect(snapshot.messages).toEqual([
			{ id: "msg_comment", phase: "commentary", text: "Checking files." },
			{ id: "msg_final", phase: "final_answer", text: "Done." },
		]);
		const html = renderToStaticMarkup(createElement(ConversationStreamingMessageRow, { sessionId, modelCallId }));
		expect(html).toContain('data-message-phase="commentary"');
		expect(html).toContain('data-message-phase="final_answer"');
		expect(html).not.toContain(">Commentary<");
		expect(html.indexOf("Checking files.")).toBeLessThan(html.indexOf("Done."));
	});

	it("keeps reasoning summaries for transient activity without adding transcript blocks or visible body text", () => {
		const store = createLiveModelTextStore({ now: () => 5 });
		store.append({ ...delta("reason_1", 0, "Plan "), content_kind: "model_reasoning", message_id: "rs_1#0" });
		store.append({ ...delta("reason_2", 1, "the fix"), content_kind: "model_reasoning", message_id: "rs_1#0" });
		const reasoningOnly = store.getSnapshot(sessionId, streamId);
		expect(reasoningOnly.text).toBe("");
		expect(reasoningOnly.lastVisibleDeltaAt).toBeUndefined();
		expect(reasoningOnly.lastReasoningDeltaSentAt).toBe(Date.parse(delta("reason_2", 1, "the fix").sent_at));
		expect(reasoningOnly.messages).toEqual([{ id: "rs_1#0", kind: "reasoning", phase: undefined, text: "Plan the fix" }]);
		store.append({ ...delta("final_1", 2, "Done."), message_id: "msg_1", message_phase: "final_answer" });
		const withAnswer = store.getSnapshot(sessionId, streamId);
		expect(withAnswer.text).toBe("Done.");
		expect(withAnswer.lastVisibleDeltaAt).toBe(5);
		expect(withAnswer.messages.map((message) => message.kind ?? message.phase)).toEqual(["reasoning", "final_answer"]);

		liveModelTextStore.append({ ...delta("live_reason", 0, "Plan the fix"), content_kind: "model_reasoning", message_id: "rs_1#0" });
		liveModelTextStore.append({ ...delta("live_final", 1, "Done."), message_id: "msg_1", message_phase: "final_answer" });
		const html = renderToStaticMarkup(createElement(ConversationStreamingMessageRow, { sessionId, modelCallId }));
		expect(html).not.toContain('data-reasoning="summary"');
		expect(html).not.toContain("Plan the fix");
		expect(html).toContain("Done.");
		// A reasoning block without a message id has no stable identity and is dropped.
		store.append({ ...delta("anonymous", 3, "stray"), content_kind: "model_reasoning" });
		expect(store.getSnapshot(sessionId, streamId)).toBe(withAnswer);
	});

	it("updates the phase of already streamed text without repeating it", () => {
		const store = createLiveModelTextStore();
		store.append({ ...delta("unknown_phase", 0, "Checking."), message_id: "msg_unknown" });
		store.append({ ...delta("resolved_phase", 1, ""), message_id: "msg_unknown", message_phase: "commentary" });
		expect(store.getSnapshot(sessionId, streamId).messages).toEqual([
			{ id: "msg_unknown", phase: "commentary", text: "Checking." },
		]);
		expect(store.get(sessionId, streamId)).toBe("Checking.");
	});

	it("notifies the concrete tool after the model selects it", () => {
		const store = createLiveModelActivityStore();
		const listener = vi.fn();
		store.subscribe(sessionId, modelCallId, listener);
		store.append(activity("activity_1", "tool:graph.update"));

		expect(store.get(sessionId, modelCallId)?.tool_id).toBe(
			"tool:graph.update",
		);
		expect(listener).toHaveBeenCalledOnce();

	});
});

function delta(
	serverMessageId: string,
	sequence: number,
	textDelta: string,
): Extract<ServerPush, { kind: "content_delta" }> {
	return {
		kind: "content_delta",
		session_id: sessionId,
		server_message_id: serverMessageId,
		sent_at: "2026-08-11T00:00:00.000Z",
		stream_id: streamId,
		content_kind: "model_text",
		sequence,
		text_delta: textDelta,
	};
}

function activity(
	serverMessageId: string,
	toolId: string,
): Extract<ServerPush, { kind: "model_activity" }> {
	return {
		kind: "model_activity",
		session_id: sessionId,
		server_message_id: serverMessageId,
		sent_at: "2026-08-12T00:00:00.000Z",
		model_call_id: modelCallId,
		tool_call_id: "tool_call_live_activity",
		tool_id: toolId,
		status: "preparing",
	};
}
