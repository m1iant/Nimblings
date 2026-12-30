import { describe, expect, it, vi } from "vitest";
import { createLiveConnection } from "../../../../../webUI/data/liveConnection";
import {
	createLiveModelTextStore,
	liveModelTextStore,
	modelTextStreamId,
} from "../../../../../webUI/data/liveModelText";
import * as liveInvalidation from "../../../../../webUI/data/useLiveInvalidation";
import {
	clearSessionLiveCursor,
	getSessionLiveCursor,
	rememberSessionLiveCursor,
} from "../../../../../webUI/data/useLiveInvalidation";

class FakeSource extends EventTarget {
	closed = false;
	close() {
		this.closed = true;
	}
	emit(type: string, data?: object) {
		this.dispatchEvent(
			data ? new MessageEvent(type, { data: JSON.stringify(data) }) : new Event(type),
		);
	}
}

describe("Session stream cursors across reconnects", () => {
	it("preserves cursor across connection recreate so missed 'not ' is replayed (or cleared on reload_required) instead of corrupting 'Do not proceed' into 'Do proceed'", () => {
		const getCursor = (liveInvalidation as Record<string, unknown>).getSessionLiveCursor as
			| ((sessionId: string) => string | undefined)
			| undefined;
		expect(typeof getCursor).toBe("function");

		const sessionId = "session_p2_9";
		const streamId = modelTextStreamId("mc_1");
		const store = createLiveModelTextStore();
		const urls: string[] = [];
		const sources: FakeSource[] = [];
		let savedCursor: string | undefined;

		const openConn = (initialCursor?: string) =>
			createLiveConnection({
				sessionId,
				...(initialCursor ? { initialCursor } : {}),
				onCursorChange: (c: string | undefined) => {
					savedCursor = c;
				},
				connect(url) {
					urls.push(url);
					const src = new FakeSource();
					sources.push(src);
					return src;
				},
				status: vi.fn(),
				refresh: vi.fn(async () => undefined),
				clear: () => store.clearSession(sessionId),
				push: (p) => {
					if (p.kind === "content_delta") store.append(p);
				},
			} as Parameters<typeof createLiveConnection>[0]);

		// 1. User receives "Do " then navigates away (disposes connection)
		const c1 = openConn();
		sources[0]!.emit("content_delta", {
			kind: "content_delta",
			session_id: sessionId,
			server_message_id: "msg_1",
			sent_at: "2026-05-18T00:00:01.000Z",
			stream_id: streamId,
			content_kind: "model_text",
			sequence: 0,
			text_delta: "Do ",
		});
		expect(store.get(sessionId, streamId)).toBe("Do ");
		c1.dispose();

		// Cursor MUST be captured so returning to the session resumes from msg_1
		expect(savedCursor).toBe("msg_1");

		// 2. User returns -> reconnects WITH after_server_message_id=msg_1
		const c2 = openConn(savedCursor);
		expect(urls[1]).toBe(`/sessions/${sessionId}/live?after_server_message_id=msg_1`);

		// Server either replays "not " + "proceed" -> "Do not proceed"
		sources[1]!.emit("content_delta", {
			kind: "content_delta",
			session_id: sessionId,
			server_message_id: "msg_2",
			sent_at: "2026-05-18T00:00:02.000Z",
			stream_id: streamId,
			content_kind: "model_text",
			sequence: 1,
			text_delta: "not ",
		});
		sources[1]!.emit("content_delta", {
			kind: "content_delta",
			session_id: sessionId,
			server_message_id: "msg_3",
			sent_at: "2026-05-18T00:00:03.000Z",
			stream_id: streamId,
			content_kind: "model_text",
			sequence: 2,
			text_delta: "proceed",
		});
		expect(store.get(sessionId, streamId)).toBe("Do not proceed");
		c2.dispose();
	});

	it("bounds sessionLiveCursors with LRU eviction and clears evicted session streams", () => {
		clearSessionLiveCursor();
		for (let i = 1; i <= 5; i += 1) {
			const sid = `session_lru_${i}`;
			liveModelTextStore.append({
				kind: "content_delta",
				session_id: sid,
				server_message_id: `msg_${i}`,
				sent_at: "2026-05-18T00:00:00.000Z",
				stream_id: `stream_${i}`,
				content_kind: "model_text",
				sequence: 0,
				text_delta: `text_${i}`,
			});
			rememberSessionLiveCursor(sid, `cursor_${i}`);
		}
		// Session 1 (oldest) must be evicted and its stream text cleared
		expect(getSessionLiveCursor("session_lru_1")).toBeUndefined();
		expect(liveModelTextStore.get("session_lru_1", "stream_1")).toBe("");
		// Sessions 2..5 retained
		expect(getSessionLiveCursor("session_lru_2")).toBe("cursor_2");
		expect(getSessionLiveCursor("session_lru_5")).toBe("cursor_5");
		clearSessionLiveCursor();
	});
});
