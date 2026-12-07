import { describe, expect, it } from "vitest";

import {
	utf8ByteLength,
	utf8PrefixWithinByteLimit,
} from "../../../../../core";

// Snapshot of payload-policy at 23ae1ab1, before removing its Buffer dependency.
// Compare only well-formed text: Bun previously undercounted lone surrogates.
const legacyPayloadUtf8 = (() => {
	const bufferByteLength = Buffer.byteLength;

	function utf8ByteLength(value: string): number {
		return bufferByteLength(value, "utf8");
	}

	function utf8PrefixWithinByteLimit(
		text: string,
		maxBytes: number,
	): { text: string; bytes: number } {
		if (maxBytes <= 0) return { text: "", bytes: 0 };
		let bytes = 0;
		let prefix = "";
		for (const character of text) {
			const characterBytes = utf8ByteLength(character);
			if (bytes + characterBytes > maxBytes) break;
			prefix += character;
			bytes += characterBytes;
		}
		return { text: prefix, bytes };
	}

	return { utf8ByteLength, utf8PrefixWithinByteLimit };
})();

const validInputs = [
	{ label: "empty", text: "" },
	{ label: "ASCII", text: "ascii\0\n\u007f" },
	{ label: "two-byte characters", text: "\u0080¢\u07ff" },
	{ label: "three-byte characters", text: "\u0800あ\ud7ff\ue000\uffff" },
	{ label: "four-byte characters", text: "😀𐀀\u{10ffff}" },
	{ label: "explicit surrogate pair", text: "\ud83d\ude00" },
	{ label: "mixed byte widths", text: "aあ😀b" },
	{ label: "long mixed text", text: "ASCII éあ😀\n".repeat(100) },
];

const loneSurrogateInputs = [
	{ label: "isolated high surrogate", text: "\ud800" },
	{ label: "isolated low surrogate", text: "\udc00" },
	{ label: "trailing high surrogate", text: "tail\udbff" },
	{ label: "leading low surrogate after a page offset", text: "\udfffheadあ😀" },
	{ label: "reversed surrogate pair", text: "\ude00\ud83d" },
	{ label: "consecutive high surrogates", text: "\ud800".repeat(8) },
	{ label: "consecutive low surrogates", text: "\udfff".repeat(8) },
	{ label: "lone surrogate beside a valid pair", text: "\ud800\ud83d\ude00\udfff" },
	{ label: "surrogates mixed with normal text", text: "a\ud800あ😀x\udc00b" },
];

function encodedBytes(text: string): number {
	return new TextEncoder().encode(text).length;
}

describe("payload UTF-8 encoding and compatibility", () => {
	it.each(validInputs)("preserves legacy lengths and every integer prefix budget for $label", ({ text }) => {
		const totalBytes = encodedBytes(text);
		expect(utf8ByteLength(text)).toBe(totalBytes);
		expect(utf8ByteLength(text)).toBe(legacyPayloadUtf8.utf8ByteLength(text));
		for (let budget = 0; budget <= totalBytes + 1; budget += 1) {
			expect(utf8PrefixWithinByteLimit(text, budget), `budget ${budget}`).toEqual(
				legacyPayloadUtf8.utf8PrefixWithinByteLimit(text, budget),
			);
		}
	});

	it.each([
		{ budget: 0, text: "", bytes: 0 },
		{ budget: -1, text: "", bytes: 0 },
		{ budget: -0.5, text: "", bytes: 0 },
		{ budget: -Infinity, text: "", bytes: 0 },
		{ budget: 0.5, text: "", bytes: 0 },
		{ budget: 1.5, text: "a", bytes: 1 },
		{ budget: 3.5, text: "a", bytes: 1 },
		{ budget: 4.5, text: "aあ", bytes: 4 },
		{ budget: 8.5, text: "aあ😀", bytes: 8 },
		{ budget: NaN, text: "aあ😀b", bytes: 9 },
		{ budget: Infinity, text: "aあ😀b", bytes: 9 },
	])("preserves unusual prefix budget $budget", ({ budget, ...expected }) => {
		expect(utf8PrefixWithinByteLimit("aあ😀b", budget)).toEqual(expected);
		expect(legacyPayloadUtf8.utf8PrefixWithinByteLimit("aあ😀b", budget)).toEqual(expected);
	});

	it.each(loneSurrogateInputs)("counts actual UTF-8 bytes and returns maximal whole-character prefixes for $label", ({ text }) => {
		expect(utf8ByteLength(text)).toBe(encodedBytes(text));
		for (let budget = 0; budget <= encodedBytes(text) + 1; budget += 1) {
			const prefix = utf8PrefixWithinByteLimit(text, budget);
			expect(text.startsWith(prefix.text)).toBe(true);
			expect(prefix.bytes).toBe(encodedBytes(prefix.text));
			expect(prefix.bytes).toBeLessThanOrEqual(budget);
			const end = prefix.text.length;
			const last = text.charCodeAt(end - 1);
			const next = text.charCodeAt(end);
			expect(last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff).toBe(false);
			const nextCharacter = Array.from(text.slice(end))[0];
			if (nextCharacter !== undefined) {
				expect(encodedBytes(prefix.text + nextCharacter)).toBeGreaterThan(budget);
			}
		}
	});

	it("keeps cumulative lone-surrogate truncation and UTF-16 page coordinates", () => {
		expect(utf8PrefixWithinByteLimit("\ud800".repeat(8), 8)).toEqual({
			text: "\ud800\ud800", bytes: encodedBytes("\ud800\ud800"),
		});
		const text = "😀headあ😀";
		const offset = 1;
		const page = utf8PrefixWithinByteLimit(text.slice(offset), 7);
		expect(page).toEqual({ text: "\ude00head", bytes: 7 });
		const nextOffset = offset + page.text.length;
		expect(nextOffset).toBe(6);
		expect(text.slice(nextOffset)).toBe("あ😀");
	});
});
