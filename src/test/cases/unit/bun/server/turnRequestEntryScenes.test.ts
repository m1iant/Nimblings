import { describe, it } from "vitest";
import { captureMixedEntry, captureOrdinaryReuse, captureSiblingOrder } from "../../../../support/fixtures/server/turnRequestEntry.support";
import { captureCompactionRetry, captureNoAnswerBudget, captureNodeNoAnswerBudget } from "../../../../support/fixtures/server/turnRequestCompaction.support";

describe("turn request product entry scenes", () => {
	for (const owner of ["captain", "node"] as const) for (const kind of ["graph", "spawn", "questionnaire"] as const) {
		it(`${owner} mixed ${kind}: preserves actual admission priority and no side effects`, () => captureMixedEntry(owner, kind));
	}
	for (const order of [["A", "B"], ["B", "A"]] as const) {
		it(`Teammate siblings finish ${order.join(" then ")}`, () => captureSiblingOrder(order));
	}
	it("reuses an existing ordinary Agent created through a real AINode visit", captureOrdinaryReuse);
	for (const owner of ["captain", "teammate", "node"] as const) {
		it(`${owner} provider compaction retries its frozen sample before applying a later Guide`, () => captureCompactionRetry(owner));
	}
	it("maxTurns without a final answer fails after the one real tool step", captureNoAnswerBudget);
	it("node maxTurns without a completion fails the Flow after one real tool step", captureNodeNoAnswerBudget);
});
