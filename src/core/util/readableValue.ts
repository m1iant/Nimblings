import type { JsonValue } from "./jsonValue";

/**
 * How a stored JSON value reads to a person: strings without quotes, keys
 * without quotes, and the empty string, null and an unset value as three
 * distinct markers instead of `""`, `null` text and a blank. Storage and
 * program interfaces keep strict JSON; only presentation uses this.
 */
export type ReadableValueMarker = "empty" | "null" | "unset";

export const READABLE_VALUE_MARKER_TEXT: Record<ReadableValueMarker, string> = {
	empty: "(empty)",
	null: "null",
	unset: "Unset",
};

/** The object or array a string holds when its whole content is JSON; one level only. */
export function stringifiedJsonValue(text: string): JsonValue[] | { [key: string]: JsonValue } | undefined {
	const trimmed = text.trim();
	if (!(trimmed.startsWith("{") && trimmed.endsWith("}")) && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) return undefined;
	try {
		const value = JSON.parse(trimmed) as JsonValue;
		return value !== null && typeof value === "object" ? value : undefined;
	} catch {
		return undefined;
	}
}

/** The marker a whole value shows instead of text, if any. */
export function readableValueMarker(value: JsonValue | undefined): ReadableValueMarker | undefined {
	if (value === undefined) return "unset";
	if (value === null) return "null";
	return value === "" ? "empty" : undefined;
}

/**
 * One-line reading of a value: `integration: 2, inter: 1`, `[a, b]`.
 * Nested strings are written as they are; nested empty strings and nulls
 * use the marker words, which a one-line preview cannot style apart.
 */
export function inlineReadableValue(value: JsonValue): string {
	if (value === null) return READABLE_VALUE_MARKER_TEXT.null;
	if (typeof value === "string") return value === "" ? READABLE_VALUE_MARKER_TEXT.empty : value.replace(/\s*\n\s*/g, " ⏎ ");
	if (typeof value !== "object") return String(value);
	if (Array.isArray(value)) return `[${value.map(inlineReadableValue).join(", ")}]`;
	const entries = Object.entries(value).map(([key, item]) =>
		`${key}: ${item !== null && typeof item === "object" && !Array.isArray(item) ? `{${inlineReadableValue(item)}}` : inlineReadableValue(item)}`);
	return entries.join(", ");
}

/**
 * A value for a model as JSON serialized once, with long text (command output,
 * code, documents) taken out of its JSON string and written below as its own
 * section, so quotes and newlines in it are not escaped. Short strings stay inline.
 */
export function jsonWithRawText(value: JsonValue, options: { minChars?: number } = {}): string {
	const minChars = options.minChars ?? 200;
	const sections: Array<{ path: string; text: string }> = [];
	const walk = (item: JsonValue, path: string): JsonValue => {
		if (typeof item === "string") {
			if (item.length < minChars && !(item.includes("\n") && item.length >= 40)) return item;
			sections.push({ path, text: item });
			return `<text ${path}, below>`;
		}
		if (item === null || typeof item !== "object") return item;
		if (Array.isArray(item)) return item.map((child, index) => walk(child, `${path}[${index}]`));
		return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, walk(child, path ? `${path}.${key}` : key)]));
	};
	const shaped = walk(value, "");
	if (sections.length === 0) return JSON.stringify(value, null, 2);
	const head = typeof shaped === "string" ? "" : `${JSON.stringify(shaped, null, 2)}\n\n`;
	return `${head}${sections.map((section) => `--- ${section.path || "text"} ---\n${section.text}`).join("\n\n")}`;
}
