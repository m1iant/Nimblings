import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
	createContentDeltaPush,
	createHeartbeatPush,
	createInMemoryServerPushBus,
	createTargetUpdatedPush,
} from "../../../../../server";
import * as httpServer from "../../../../../server/http/server";

describe("SSE event ordering and backpressure", () => {
	it("coalescing target_updated moves the merged event to the tail so server_message_id never jumps ahead of unread content_delta", async () => {
		const bus = createInMemoryServerPushBus({ historyLimit: 20 });
		const sub = bus.subscribe({ sessionId: "session_p2_10" });

		bus.publish(
			createTargetUpdatedPush({
				sessionId: "session_p2_10",
				serverMessageId: "push_1",
				latestEventSeq: 1,
				affectedTargets: [{ kind: "session", session_id: "session_p2_10" }],
				readModelHints: [],
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_p2_10",
				serverMessageId: "push_2",
				streamId: "model:mc1:text",
				contentKind: "model_text",
				sequence: 0,
				textDelta: "Do ",
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_p2_10",
				serverMessageId: "push_3",
				streamId: "model:mc1:text",
				contentKind: "model_text",
				sequence: 1,
				textDelta: "not ",
			}),
		);
		bus.publish(
			createTargetUpdatedPush({
				sessionId: "session_p2_10",
				serverMessageId: "push_4",
				latestEventSeq: 2,
				affectedTargets: [{ kind: "session", session_id: "session_p2_10" }],
				readModelHints: [],
			}),
		);

		const first = await sub.next();
		const second = await sub.next();
		sub.close();

		// Must deliver unread content_delta (push_3 coalesced from push_2+push_3) BEFORE target_updated(push_4)!
		expect(first.done).toBe(false);
		expect(second.done).toBe(false);
		expect(first.value?.kind).toBe("content_delta");
		expect(first.value?.server_message_id).toBe("push_3");
		expect(second.value?.kind).toBe("target_updated");
		expect(second.value?.server_message_id).toBe("push_4");
	});

	it("coalescing heartbeat also preserves monotonically increasing server_message_id order", async () => {
		const bus = createInMemoryServerPushBus({ historyLimit: 20 });
		const sub = bus.subscribe({ sessionId: "session_p2_10_hb" });

		bus.publish(
			createHeartbeatPush({
				sessionId: "session_p2_10_hb",
				serverMessageId: "hb_1",
				latestEventSeq: 1,
			}),
		);
		bus.publish(
			createContentDeltaPush({
				sessionId: "session_p2_10_hb",
				serverMessageId: "delta_2",
				streamId: "model:mc2:text",
				contentKind: "model_text",
				sequence: 0,
				textDelta: "not ",
			}),
		);
		bus.publish(
			createHeartbeatPush({
				sessionId: "session_p2_10_hb",
				serverMessageId: "hb_3",
				latestEventSeq: 2,
			}),
		);

		const first = await sub.next();
		const second = await sub.next();
		sub.close();

		expect(first.value?.kind).toBe("content_delta");
		expect(first.value?.server_message_id).toBe("delta_2");
		expect(second.value?.kind).toBe("heartbeat");
		expect(second.value?.server_message_id).toBe("hb_3");
	});

	it("waitForSseDrainOrClose resolves false immediately when client disconnects during backpressure instead of hanging forever", async () => {
		const waitDrain = (httpServer as Record<string, unknown>).waitForSseDrainOrClose as
			| ((req: EventEmitter & { destroyed: boolean }, res: EventEmitter & { destroyed: boolean; writableEnded: boolean }) => Promise<boolean>)
			| undefined;
		expect(typeof waitDrain).toBe("function");

		const req = Object.assign(new EventEmitter(), { destroyed: false });
		const res = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false });

		const pending = waitDrain!(req, res);
		// Client disconnects while backpressured ("drain" never fires)
		res.destroyed = true;
		res.emit("close");

		const drained = await Promise.race([
			pending,
			new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 200)),
		]);
		expect(drained).toBe(false);
		expect(res.listenerCount("drain")).toBe(0);
		expect(res.listenerCount("close")).toBe(0);
		expect(req.listenerCount("close")).toBe(0);
	});
});
