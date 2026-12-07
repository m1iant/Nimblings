import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createLiveConnection,
	type LiveStatus,
} from "../../../../../webUI/data/liveConnection";

class Source extends EventTarget {
	closed = false;
	close() {
		this.closed = true;
	}
	emit(type: string, data?: object) {
		this.dispatchEvent(
			data
				? new MessageEvent(type, { data: JSON.stringify(data) })
				: new Event(type),
		);
	}
}
const connections: ReturnType<typeof createLiveConnection>[] = [];
async function flush() {
	for (let n = 0; n < 8; n++) await Promise.resolve();
}
function setup() {
	const sources: Source[] = [],
		urls: string[] = [],
		statuses: LiveStatus[] = [];
	const refresh = vi.fn(async () => undefined),
		push = vi.fn(),
		clear = vi.fn();
	const connection = createLiveConnection({
		sessionId: "session",
		connect(url) {
			const source = new Source();
			sources.push(source);
			urls.push(url);
			return source;
		},
		status: (value) => statuses.push(value),
		refresh,
		push,
		clear,
	});
	connections.push(connection);
	return { connection, sources, urls, statuses, refresh, push, clear };
}
const delta = {
	kind: "content_delta",
	session_id: "session",
	server_message_id: "event_42",
	sent_at: "now",
	stream_id: "model",
	content_kind: "model_text",
	text_delta: "part",
};
const heartbeat = {
	kind: "heartbeat", session_id: "session", server_message_id: "heartbeat_not_a_cursor",
	sent_at: "now", latest_event_seq: 42,
};
async function advanceWithHeartbeats(source: Source, duration: number) {
	for (let left = duration; left > 0;) {
		const step = Math.min(left, 15_000);
		await vi.advanceTimersByTimeAsync(step);
		source.emit("heartbeat", heartbeat);
		left -= step;
	}
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	for (const connection of connections.splice(0)) connection.dispose();
	vi.useRealTimers();
});

describe("live stream connection ownership", () => {
	it("freeze/resume constructs a new stream with its cursor and ignores the closed stream", async () => {
		const { connection, sources, urls, statuses, push, refresh } = setup();
		expect(statuses).toEqual(["Reconnecting"]);
		sources[0]?.emit("open");
		await flush();
		expect(statuses.at(-1)).toBe("Live");
		sources[0]?.emit("content_delta", delta);
		expect(push).toHaveBeenCalledTimes(1);
		connection.freeze();
		expect(sources[0]?.closed).toBe(true);
		expect(statuses.at(-1)).toBe("Snapshot");
		sources[0]?.emit("content_delta", {
			...delta,
			server_message_id: "old_late",
		});
		expect(push).toHaveBeenCalledTimes(1);
		connection.resume();
		expect(urls[1]).toBe(
			"/sessions/session/live?after_server_message_id=event_42",
		);
		await Promise.resolve();
		expect(statuses.at(-1)).toBe("Reconnecting");
		sources[1]?.emit("open");
		await flush();
		expect(statuses.at(-1)).toBe("Live");
		expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
	});
	it("keeps retrying past the cap, coalesces online wakes and does not announce Live from a timer", async () => {
		const { connection, sources, statuses } = setup();
		for (const delay of [
			5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000,
		]) {
			sources.at(-1)?.emit("error");
			const count = sources.length;
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(sources).toHaveLength(count);
			await vi.advanceTimersByTimeAsync(1);
			expect(sources).toHaveLength(count + 1);
		}
		expect(statuses.every((status) => status !== "Live")).toBe(true);
		sources.at(-1)?.emit("error");
		connection.online();
		connection.online();
		sources.at(-1)?.emit("open");
		const count = sources.length;
		await advanceWithHeartbeats(sources.at(-1)!, 300000);
		expect(sources).toHaveLength(count);
	});
	it("invalid cursors trigger authoritative refresh and are not reused", async () => {
		const { connection, sources, urls, clear, refresh } = setup();
		sources[0]?.emit("content_delta", delta);
		sources[0]?.emit("server_notice", {
			kind: "server_notice",
			session_id: "session",
			server_message_id: "notice",
			sent_at: "now",
			code: "reload_required",
		});
		await flush();
		expect(clear).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledTimes(1);
		connection.freeze();
		connection.resume();
		expect(urls[1]).toBe("/sessions/session/live");
	});
	it("late refresh completion, offline signals and disposal cannot resurrect a connection", async () => {
		const { connection, sources, statuses } = setup();
		sources[0]?.emit("open");
		connection.freeze();
		await Promise.resolve();
		expect(statuses.at(-1)).toBe("Snapshot");
		connection.online();
		expect(sources).toHaveLength(1);
		connection.resume();
		connection.offline();
		expect(statuses.at(-1)).toBe("Offline");
		connection.dispose();
		connection.online();
		connection.resume();
		await vi.advanceTimersByTimeAsync(300000);
		expect(sources).toHaveLength(2);
		expect(sources.every((source) => source.closed)).toBe(true);
	});
	it("a successful connection resets backoff and resumes content without deleting the retained prefix", async () => {
		const { sources, clear } = setup();
		sources[0]?.emit("error");
		await vi.advanceTimersByTimeAsync(5000);
		sources[1]?.emit("open");
		await Promise.resolve();
		sources[1]?.emit("error");
		await vi.advanceTimersByTimeAsync(4999);
		expect(sources).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(sources).toHaveLength(3);
		expect(clear).not.toHaveBeenCalled();
	});
	it("retries a failed authoritative refresh indefinitely while SSE stays connected", async () => {
		const { connection, sources, refresh, statuses } = setup();
		refresh.mockRejectedValue(new Error("read failed"));
		sources[0]?.emit("open");
		await flush();
		expect(statuses.at(-1)).toBe("Reconnecting");
		for (const delay of [
			5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000,
		])
			await advanceWithHeartbeats(sources[0]!, delay);
		expect(refresh).toHaveBeenCalledTimes(9);
		expect(sources).toHaveLength(1);
		expect(statuses).not.toContain("Live");
		refresh.mockResolvedValue(undefined);
		connection.online();
		await flush();
		expect(statuses.at(-1)).toBe("Live");
		connection.freeze();
		await vi.advanceTimersByTimeAsync(300000);
		expect(refresh).toHaveBeenCalledTimes(10);
	});
	it("retries synchronous EventSource construction errors and coalesces active refresh requests", async () => {
		const source = new Source(),
			statuses: LiveStatus[] = [];
		const connect = vi
			.fn()
			.mockImplementationOnce(() => {
				throw new Error("unavailable");
			})
			.mockReturnValue(source);
		let resolve!: () => void;
		const refresh = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<void>((done) => {
						resolve = done;
					}),
			)
			.mockResolvedValue(undefined);
		const connection = createLiveConnection({
			sessionId: "session",
			connect,
			status: (value) => statuses.push(value),
			refresh,
			push: vi.fn(),
			clear: vi.fn(),
		});
		connections.push(connection);
		await vi.advanceTimersByTimeAsync(5000);
		expect(connect).toHaveBeenCalledTimes(2);
		source.emit("open");
		await flush();
		connection.refresh();
		connection.online();
		connection.refresh();
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(statuses).not.toContain("Live");
		resolve();
		await flush();
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(statuses.at(-1)).toBe("Live");
	});
	it("immediately reconnects an open but silent source after 45 seconds", async () => {
		const { sources, statuses, refresh } = setup();
		sources[0]!.emit("open");
		await flush();
		await vi.advanceTimersByTimeAsync(44_999);
		expect(sources[0]!.closed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(sources[0]!.closed).toBe(true);
		expect(statuses.at(-1)).toBe("Reconnecting");
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(sources).toHaveLength(2);
		sources[1]!.emit("open");
		await flush();
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(statuses.at(-1)).toBe("Live");
	});
	it("replaces a connection that never opens or errors every 45 seconds without adding backoff", async () => {
		const { sources, statuses, refresh } = setup();
		await vi.advanceTimersByTimeAsync(44_999);
		expect(sources[0]!.closed).toBe(false);
		expect(sources).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sources[0]!.closed).toBe(true);
		expect(sources).toHaveLength(2);
		expect(statuses.at(-1)).toBe("Reconnecting");
		expect(refresh).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(45_000);
		expect(sources[1]!.closed).toBe(true);
		expect(sources).toHaveLength(3);
		sources[2]!.emit("open");
		await flush();
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(statuses.at(-1)).toBe("Live");
	});
	it("preserves native-error backoff across a silent replacement", async () => {
		const { sources } = setup();
		sources[0]!.emit("error");
		await vi.advanceTimersByTimeAsync(4_999);
		expect(sources).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sources).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(45_000);
		expect(sources[1]!.closed).toBe(true);
		expect(sources).toHaveLength(3);
		// Silence neither increments nor erases the first native error's failure count.
		sources[2]!.emit("error");
		await vi.advanceTimersByTimeAsync(9_999);
		expect(sources).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(sources).toHaveLength(4);
	});
	it.each(["freeze", "offline", "dispose"] as const)("%s clears the deadline of a source that has not opened", async action => {
		const { connection, sources } = setup();
		await vi.advanceTimersByTimeAsync(44_000);
		connection[action]();
		expect(sources[0]!.closed).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		sources[0]!.emit("open");
		sources[0]!.emit("heartbeat", heartbeat);
		await vi.advanceTimersByTimeAsync(90_000);
		expect(sources).toHaveLength(1);
	});
	it("keeps a legitimately idle connection alive on heartbeats without advancing the business cursor", async () => {
		const { sources, urls, refresh } = setup();
		sources[0]!.emit("open");
		sources[0]!.emit("content_delta", delta);
		await advanceWithHeartbeats(sources[0]!, 15_000 * 20);
		expect(sources).toHaveLength(1);
		expect(sources[0]!.closed).toBe(false);
		expect(refresh).toHaveBeenCalledTimes(1);
		sources[0]!.emit("error");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(urls[1]).toBe("/sessions/session/live?after_server_message_id=event_42");
	});
	it("counts named and unnamed data as liveness even when the data is not a valid business push", async () => {
		const { sources } = setup();
		sources[0]!.emit("open");
		await vi.advanceTimersByTimeAsync(40_000);
		sources[0]!.dispatchEvent(new MessageEvent("target_updated", { data: "invalid JSON" }));
		await vi.advanceTimersByTimeAsync(40_000);
		expect(sources[0]!.closed).toBe(false);
		sources[0]!.emit("message", { arbitrary: "data" });
		await vi.advanceTimersByTimeAsync(44_999);
		expect(sources[0]!.closed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(sources[0]!.closed).toBe(true);
	});
	it("late open/data from a closed source cannot extend its replacement's silence deadline", async () => {
		const { sources } = setup();
		sources[0]!.emit("open");
		sources[0]!.emit("error");
		await vi.advanceTimersByTimeAsync(5_000);
		sources[1]!.emit("open");
		await vi.advanceTimersByTimeAsync(44_000);
		sources[0]!.emit("open");
		sources[0]!.emit("heartbeat", heartbeat);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sources[1]!.closed).toBe(true);
		expect(sources).toHaveLength(3);
	});
	it("clears the silence timer on freeze, offline and disposal", async () => {
		const { connection, sources } = setup();
		sources[0]!.emit("open");
		await flush();
		expect(vi.getTimerCount()).toBe(1);
		connection.freeze();
		expect(vi.getTimerCount()).toBe(0);
		connection.resume(); sources[1]!.emit("open");
		await flush();
		connection.offline();
		expect(vi.getTimerCount()).toBe(0);
		connection.online(); sources[2]!.emit("open");
		await flush();
		connection.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});
});
