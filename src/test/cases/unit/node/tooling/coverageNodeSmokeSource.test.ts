import { describe, expect, it } from "vitest";
import { doubleForCoverageSmoke } from "../../../../tooling/coverage/coverageNodeSmokeSource";

describe("Node V8 coverage smoke source", () => {
	it("executes through Vitest", () => {
		expect(doubleForCoverageSmoke(4)).toBe(8);
	});
});
