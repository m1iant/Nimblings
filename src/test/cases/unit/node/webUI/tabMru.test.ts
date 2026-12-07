import { describe, expect, it } from "vitest";
import {
	mostRecentRemainingTab,
	pruneTabVisits,
	recordTabVisit,
} from "../../../../../webUI/app";

describe("browser-local Tab MRU", () => {
	it("focuses the most recently visited remaining Tab before Captain", () => {
		const tabs = [
			{ id: "captain", pinned: true },
			{ id: "graph:a" },
			{ id: "flow:b" },
			{ id: "operation:c" },
		];
		const recent = ["operation:c", "graph:a", "flow:b", "captain"];
		expect(mostRecentRemainingTab(recent, tabs, "operation:c")).toBe(
			"graph:a",
		);
		expect(
			mostRecentRemainingTab(
				["graph:a", "captain"],
				tabs.slice(0, 2),
				"graph:a",
			),
		).toBe("captain");
	});

	it("moves revisited Tabs to the front and prunes closed identities", () => {
		expect(recordTabVisit(["flow:b", "graph:a", "captain"], "graph:a")).toEqual(
			["graph:a", "flow:b", "captain"],
		);
		expect(
			pruneTabVisits(["flow:b", "graph:a", "captain"], [
				{ id: "graph:a" },
				{ id: "captain" },
			]),
		).toEqual(["graph:a", "captain"]);
	});
});
