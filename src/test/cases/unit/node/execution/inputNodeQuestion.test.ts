import { describe, expect, it } from "vitest";
import { composeInputNodeQuestion } from "../../../../../execution/flowRuns/nodes/inputNodeExecution";

describe("InputNode question", () => {
	it("asks the configured fixed prompt", () => {
		expect(composeInputNodeQuestion({ config: { prompt: "Continue with the release?" }, label: "Confirm release" })).toBe("Continue with the release?");
	});
	it("falls back to the label or default for missing and blank questions", () => {
		expect(composeInputNodeQuestion({ config: {}, label: "Confirm release" })).toBe("Confirm release");
		expect(composeInputNodeQuestion({ config: { prompt: "   " }, label: "  " })).toBe("Input required");
	});
});
