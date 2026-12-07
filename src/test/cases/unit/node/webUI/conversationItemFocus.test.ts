import { describe, expect, it } from "vitest";
import * as history from "../../../../../webUI/conversations/conversationHistory";

const target = { conversationId: "worker", toolInvocationId: "reminder" };
const frame = { conversationId: "worker", found: false, itemHeld: false, transcriptReady: true, loading: false, canLoadOlder: true, cursor: "turn:4" };
function step(state: history.ConversationItemFocusSearch, snapshot: history.ConversationItemFocusFrame) {
	return history.conversationItemFocusStep(state, snapshot);
}
describe("reminder tool focus across conversation history", () => {
	it("reveals an already mounted tool without reading an older page", () => expect(step(target, { ...frame, found: true })).toEqual({ kind: "found" }));
	it("reads multiple older pages, waits for each read, then reveals the actual row", () => {
		expect(step(target, frame)).toEqual({ kind: "load", cursor: "turn:4" });
		expect(step({ ...target, cursor: "turn:4" }, { ...frame, loading: true })).toEqual({ kind: "wait" });
		expect(step({ ...target, cursor: "turn:4" }, { ...frame, cursor: "turn:3" })).toEqual({ kind: "load", cursor: "turn:3" });
		expect(step({ ...target, cursor: "turn:3" }, { ...frame, cursor: "turn:2", found: true })).toEqual({ kind: "found" });
	});
	it("waits for deferred transcript content once the item has entered the data window", () => expect(step(target, { ...frame, itemHeld: true, transcriptReady: false })).toEqual({ kind: "wait" }));
	it("reports exhaustion, an unchanged cursor, or a hidden item without looping", () => {
		expect(step(target, { ...frame, canLoadOlder: false })).toEqual({ kind: "missing" });
		expect(step({ ...target, cursor: frame.cursor }, frame)).toEqual({ kind: "missing" });
		expect(step(target, { ...frame, itemHeld: true })).toEqual({ kind: "missing" });
	});
	it("cancels after a conversation switch even if the old tool response later arrives", () => expect(step(target, { ...frame, conversationId: "other", found: true })).toEqual({ kind: "cancelled" }));
	it("returns the read error instead of treating it as successful exhaustion", () => expect(step(target, { ...frame, error: "Offline" })).toEqual({ kind: "error" }));
});
