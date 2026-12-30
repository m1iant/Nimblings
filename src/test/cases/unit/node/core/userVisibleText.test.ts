import { describe, expect, it } from "vitest";

import {
	materializeUserVisibleRuntimeText,
	safeStringPrefix,
	USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
	wellFormedJson,
	wellFormedText,
} from "../../../../../core";

describe("user-visible runtime text", () => {
	it.each([
		// A URL path inside code is not a file path (the command a user copied from the page).
		'const response=await fetch(root+"/data/industry/current/manifest.json")',
		"sed -n '/^## Rules/,/^## /p' docs/a.md",
		"python3 tools/x.py --sort_key=price --out /tmp/a/b.json",
		"ls /Users/test-user/project/docs/current",
		"C:\\Users\\test-user\\file.txt and \\\\server\\share\\file.txt",
		'primary_key = "IND-0252"',
		"curl -H 'Authorization: Bearer abc.def' https://user:pw@example.com/x?token=abc&q=1",
		"api_key=sk-live-123; password='first\nsecond'",
		"Expected input to match the pattern ^/api/v1/.+$.",
	])("shows the original text unchanged: %s", (text) => {
		expect(materializeUserVisibleRuntimeText(text)).toEqual({
			text,
			omitted: false,
			omittedChars: 0,
		});
	});

	it("cuts only at the display budget and reports what was cut", () => {
		const text = `/Users/test-user/${"x".repeat(USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS)}`;
		const visible = materializeUserVisibleRuntimeText(text);
		expect(visible.text).toBe(text.slice(0, USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS));
		expect(visible.omitted).toBe(true);
		expect(visible.omittedChars).toBe(text.length - USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS);
	});

	it("replaces only lone surrogates and never splits a pair", () => {
		expect(wellFormedText("a 😀\ud800 b")).toBe("a 😀\ufffd b");
		expect(safeStringPrefix("😀x", 1)).toBe("");
		expect(safeStringPrefix("😀x", 2)).toBe("😀");
	});

	it("keeps every JSON key and value, including credential-like names", () => {
		const value = { payload: { password: "p", note: "/Users/test-user/a.txt" }, "/tmp/k\ud800": [1, "token=abc"] };
		expect(wellFormedJson(value)).toEqual({
			payload: { password: "p", note: "/Users/test-user/a.txt" },
			"/tmp/k\ufffd": [1, "token=abc"],
		});
	});
});
