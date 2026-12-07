import { describe, expect, it } from "vitest";

import { filePathPatternContains } from "../../../../../tools";

describe("tools file-path policy containment", () => {
	it("proves safe File-pattern containment for Agent policy narrowing", () => {
		expect(filePathPatternContains("gallery/**", "gallery/src/app.ts")).toBe(true);
		expect(filePathPatternContains("gallery/**", "gallery/*")).toBe(true);
		expect(filePathPatternContains("gallery/*", "gallery/**")).toBe(true);
		expect(filePathPatternContains("gallery/src/app.ts", "gallery/**")).toBe(false);
		expect(filePathPatternContains("other/**", "gallery/**")).toBe(false);
		expect(filePathPatternContains("gallery/**", "*")).toBe(false);
	});
});
