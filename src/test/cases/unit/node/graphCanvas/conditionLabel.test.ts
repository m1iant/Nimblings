import { describe, expect, it } from "vitest";

import { conditionLabel } from "../../../../../graphCanvas";

describe("Decision branch labels", () => {
	it("labels every unlabelled branch, so a true branch is not blank beside its else", () => {
		expect(conditionLabel({ kind: "decision_case", value: "fix" })).toBe("fix");
		expect(conditionLabel({ kind: "boolean", expected: true })).toBe("true");
		expect(conditionLabel({ kind: "default" })).toBe("else");
		expect(conditionLabel(undefined)).toBeUndefined();
	});
});
