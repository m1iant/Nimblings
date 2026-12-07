import { describe, expect, it } from "vitest";

import {
	genericPatternMatches,
	isSupportedFilePathPattern,
	matchesFilePathPatternSet,
} from "../../../../../core";

describe("ability-policy pattern matching", () => {
	it("keeps generic edge-wildcard behavior unchanged", () => {
		expect(genericPatternMatches("*", "anything")).toBe(true);
		expect(genericPatternMatches("tool:file.*", "tool:file.read")).toBe(true);
		expect(genericPatternMatches("bun run *", "bun run build")).toBe(true);
		expect(genericPatternMatches("*/app.ts", "gallery/src/app.ts")).toBe(true);
		expect(genericPatternMatches("gallery/**", "gallery/src/app.ts")).toBe(
			false,
		);
		expect(genericPatternMatches("gallery/**", "gallery/*literal")).toBe(true);
	});

	it("treats only terminal directory globstar as a File recursive-prefix alias", () => {
		for (const path of [
			"gallery/package.json",
			"gallery/src/app.ts",
			"gallery/dist/assets/app.js",
		]) {
			expect(matchesFilePathPatternSet({ allow: ["gallery/**"] }, path)).toBe(true);
		}
		for (const path of [
			"gallery2/app.ts",
			"other/gallery/app.ts",
			"/gallery/app.ts",
		]) {
			expect(matchesFilePathPatternSet({ allow: ["gallery/**"] }, path)).toBe(false);
		}
		expect(matchesFilePathPatternSet({ allow: ["gallery/*"] }, "gallery/src/app.ts")).toBe(
			true,
		);
		expect(matchesFilePathPatternSet({ allow: ["*/app.ts"] }, "gallery/src/app.ts")).toBe(
			true,
		);
		expect(matchesFilePathPatternSet({ allow: ["gallery/app.js"] }, "gallery/app.js")).toBe(
			true,
		);
		expect(
			matchesFilePathPatternSet({ allow: ["gallery/app.js"] }, "gallery/src/app.js"),
		).toBe(false);
	});

	it("keeps deny precedence for recursive File patterns", () => {
		const policy = {
			allow: ["gallery/**"],
			deny: ["gallery/private/**"],
		};
		expect(matchesFilePathPatternSet(policy, "gallery/public/app.js")).toBe(
			true,
		);
		expect(matchesFilePathPatternSet(policy, "gallery/private/key")).toBe(
			false,
		);
	});

	it("fails closed for internal or malformed globstars", () => {
		for (const pattern of [
			"**",
			"gallery/**/secret.txt",
			"gallery/src/**/app.ts",
			"gallery/***",
		]) {
			expect(isSupportedFilePathPattern(pattern)).toBe(false);
			expect(matchesFilePathPatternSet({ allow: [pattern] }, pattern)).toBe(false);
			expect(
				matchesFilePathPatternSet(
					{ allow: ["gallery/**"], deny: [pattern] },
					"gallery/public/app.ts",
				),
			).toBe(false);
		}
		for (const pattern of [
			"*",
			"gallery/*",
			"gallery/**",
			"gallery/app.js",
			"*/app.ts",
		]) {
			expect(isSupportedFilePathPattern(pattern)).toBe(true);
		}
	});
});
