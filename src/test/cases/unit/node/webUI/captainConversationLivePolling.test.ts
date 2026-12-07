import { describe, expect, it } from "vitest";

import type { ConversationTurnSummaryDTO } from "../../../../../server";
import { conversationRefreshFromOrdinal, conversationWindowGap, mergeConversationTurns } from "../../../../../webUI/conversations/conversationHistory";

describe("Conversation Turn windows", () => {
	it("keeps actual Turn order and lets the latest copy replace stale overlapping state", () => {
		const turn = (ordinal: number, status = "completed") => ({
			turn_id: `turn_${ordinal}`, turn_ordinal: ordinal, status,
			items: [{item_id: `item_${ordinal}_${status}`, item_ordinal: ordinal}],
		}) as ConversationTurnSummaryDTO;
		const older = [turn(1), turn(2), turn(3, "running")];
		const latest = [turn(3), turn(4)];
		const merged = mergeConversationTurns(older, latest);
		expect(merged.map((row) => row.turn_ordinal)).toEqual([1, 2, 3, 4]);
		expect(merged[2]?.status).toBe("completed");
		expect(merged[2]?.items.map((item) => item.item_id)).toEqual(["item_3_completed"]);
	});

	it("keeps the earlier steps of a large Turn that a refresh starts after", () => {
		const item = (ordinal: number) => ({ item_id: `item_${ordinal}`, item_ordinal: ordinal });
		const held = { turn_id: "turn_9", turn_ordinal: 9, status: "running", items: [item(10), item(11), item(12)],
			earlier_items: { count: 8, before_item_ordinal: 10 } } as unknown as ConversationTurnSummaryDTO;
		const fresh = { turn_id: "turn_9", turn_ordinal: 9, status: "running", items: [item(12), item(13)],
			earlier_items: { count: 10, before_item_ordinal: 12 } } as unknown as ConversationTurnSummaryDTO;
		const [merged] = mergeConversationTurns([held], [fresh]);
		expect(merged?.items.map((row) => row.item_ordinal)).toEqual([10, 11, 12, 13]);
		expect(merged?.earlier_items).toEqual({ count: 8, before_item_ordinal: 10 });
	});

	it("finds a hole between the held Turns and a fresh read that starts later", () => {
		const turns = (...ordinals: number[]) => ordinals.map((ordinal) => ({ turn_id: `t${ordinal}`, turn_ordinal: ordinal, status: "completed", items: [] }) as unknown as ConversationTurnSummaryDTO);
		// Held 1–3; a reconnect refresh from Turn 3 returned only the newest 100 of 3–203.
		expect(conversationWindowGap(turns(1, 2, 3), turns(104, 105, 203))).toBe(true);
		expect(conversationWindowGap(turns(1, 2, 3), turns(3, 4, 5))).toBe(false);
		expect(conversationWindowGap(turns(1, 2, 3), turns(4))).toBe(false);
		expect(conversationWindowGap([], turns(9))).toBe(false);
	});

	it("refreshes from the oldest Turn that can still change, else from the newest held Turn", () => {
		const turn = (ordinal: number, status: string) => ({ turn_id: `t${ordinal}`, turn_ordinal: ordinal, status, items: [] }) as unknown as ConversationTurnSummaryDTO;
		expect(conversationRefreshFromOrdinal([turn(1, "completed"), turn(2, "waiting_tool"), turn(3, "running")])).toBe(2);
		expect(conversationRefreshFromOrdinal([turn(1, "completed"), turn(2, "failed")])).toBe(2);
		expect(conversationRefreshFromOrdinal([])).toBeUndefined();
	});
});
