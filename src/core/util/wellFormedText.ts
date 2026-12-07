import type { JsonValue } from "./jsonValue";

export function safeStringPrefix(value: string, maxChars: number): string {
	const normalized = wellFormedText(value);
	let end = Math.min(normalized.length, Math.max(0, maxChars));
	if (
		end > 0 &&
		end < normalized.length &&
		normalized.charCodeAt(end - 1) >= 0xd800 &&
		normalized.charCodeAt(end - 1) <= 0xdbff
	) {
		end -= 1;
	}
	return normalized.slice(0, end);
}

/** The same text with each lone UTF-16 surrogate replaced by U+FFFD, so it serializes as valid JSON. */
export function wellFormedText(value: string): string {
	let normalized = "";
	let lastCopied = 0;
	for (let index = 0; index < value.length; index += 1) {
		const unit = value.charCodeAt(index);
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				index += 1;
				continue;
			}
		} else if (unit < 0xdc00 || unit > 0xdfff) {
			continue;
		}
		normalized += value.slice(lastCopied, index);
		normalized += "�";
		lastCopied = index + 1;
	}
	return lastCopied === 0 ? value : normalized + value.slice(lastCopied);
}

/** `wellFormedText` applied to every string and object key of a JSON value; nothing else changes. */
export function wellFormedJson(value: JsonValue): JsonValue {
	if (typeof value === "string") return wellFormedText(value);
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(wellFormedJson);
	const visible = Object.create(null) as Record<string, JsonValue>;
	for (const [key, item] of Object.entries(value)) visible[wellFormedText(key)] = wellFormedJson(item);
	return visible;
}

/** Trims the input, then bounds the first line by UTF-16 code units. */
export function firstLineWithin(text: string, maxChars: number): string {
	const line = text.trim().split("\n")[0] ?? "";
	return line.length > maxChars ? `${line.slice(0, maxChars)}…` : line;
}

/** Text with its closing period(s) removed, for joining it into a sentence that adds its own punctuation. */
export function withoutClosingPeriod(text: string): string {
	return text.trimEnd().replace(/\.+$/u, "");
}
