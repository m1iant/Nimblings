import { describe, expect, it } from "vitest";
import { inlineReadableValue, jsonWithRawText, readableValueMarker, stringifiedJsonValue } from "../../../../../core";

describe("readable values", () => {
	it("keeps the empty string, null and unset apart", () => {
		expect(readableValueMarker("")).toBe("empty");
		expect(readableValueMarker(null)).toBe("null");
		expect(readableValueMarker(undefined)).toBe("unset");
		expect(readableValueMarker("(empty)")).toBeUndefined();
		expect(readableValueMarker("null")).toBeUndefined();
	});

	it("writes keys and strings without quotes on one line", () => {
		expect(inlineReadableValue({ integration: 2, inter: 1 })).toBe("integration: 2, inter: 1");
		expect(inlineReadableValue({ a: "b", c: { d: [1, "x"] } })).toBe("a: b, c: {d: [1, x]}");
		expect(inlineReadableValue("say \"hi\"")).toBe("say \"hi\"");
	});

	it("reads a string holding JSON one level only", () => {
		expect(stringifiedJsonValue('{"a":"b"}')).toEqual({ a: "b" });
		expect(stringifiedJsonValue("plain")).toBeUndefined();
		expect(stringifiedJsonValue('"quoted"')).toBeUndefined();
	});

	it("takes long text out of JSON strings for a model", () => {
		const output = "line \"one\"\n".repeat(30);
		const text = jsonWithRawText({ exit_code: 0, stdout_preview: output });
		expect(text).toContain('"stdout_preview": "<text stdout_preview, below>"');
		expect(text).toContain(`--- stdout_preview ---\n${output}`);
		expect(text).not.toContain('\\"');
		expect(jsonWithRawText({ a: 1 })).toBe('{\n  "a": 1\n}');
	});
});
