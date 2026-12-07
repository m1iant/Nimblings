import { READABLE_VALUE_MARKER_TEXT, type JsonValue } from "../../core";

/** Internal tool prose can carry an encoded result envelope; source viewers do not use this. */
export function readableToolText(text: string, format?: "json"): string {
	if (format === "json") return readableInternalJsonText(text);
	const first = text.trimStart()[0];
	if (first !== "[" && first !== "{") return text;
	try {
		return readableToolValue(JSON.parse(text) as JsonValue);
	} catch {
		// Brackets are also ordinary Markdown/code; uncertain prose stays intact.
		return text;
	}
}

/** Format authorized internal values as readable fields, never serialized JSON. */
export function readableToolValue(value: JsonValue): string {
	if (value === null) return READABLE_VALUE_MARKER_TEXT.null;
	if (value === "") return READABLE_VALUE_MARKER_TEXT.empty;
	if (typeof value !== "object") return String(value);
	if (Array.isArray(value)) {
		return value.length
			? value
					.map((item, index) => `${index + 1}. ${readableToolValue(item)}`)
					.join("\n")
			: "No items";
	}
	const entries = Object.entries(value);
	return entries.length
		? entries
				.map(([key, item]) => {
					const label = key.replace(/[_-]+/g, " ");
					const content = readableToolValue(readableToolFieldValue(key, item));
					return `${label}: ${content}`;
				})
				.join("\n")
		: "No fields";
}

/** Only use for a body explicitly identified as internal JSON, not user content. */
export function readableInternalJsonText(text: string): string {
	try {
		return readableToolValue(JSON.parse(text) as JsonValue);
	} catch {
		const value = readBoundedJsonValue(text);
		return [
			...(value === undefined ? [] : [readableToolValue(value)]),
			"Additional structured detail is outside this preview.",
		].join("\n");
	}
}

export function readableToolFieldValue(
	key: string,
	value: JsonValue,
): JsonValue {
	if (
		typeof value !== "string" ||
		![
			"arguments_json",
			"input_json",
			"result_json",
			"diagnostics_json",
			"modelText",
			"model_text",
		].includes(key)
	)
		return value;
	return key === "modelText" || key === "model_text"
		? readableToolText(value)
		: readableInternalJsonText(value);
}

/** Read only the available JSON prefix; incomplete keys/numbers are never invented. */
function readBoundedJsonValue(text: string): JsonValue | undefined {
	let offset = 0;
	const skipWhitespace = () => {
		while (/\s/.test(text[offset] ?? "") && offset < text.length) offset += 1;
	};
	const readString = (allowPartial: boolean): string | undefined => {
		const token = /"(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*/y;
		token.lastIndex = offset;
		const prefix = token.exec(text)?.[0];
		if (prefix === undefined) return undefined;
		offset += prefix.length;
		const complete = text[offset] === '"';
		if (complete) offset += 1;
		if (!complete && !allowPartial) return undefined;
		try {
			return JSON.parse(`${prefix}"`) as string;
		} catch {
			return undefined;
		}
	};
	const readValue = (depth: number): JsonValue | undefined => {
		if (depth > 64) return undefined;
		skipWhitespace();
		if (text[offset] === '"') return readString(true);
		if (text[offset] === "{") {
			offset += 1;
			const entries: [string, JsonValue][] = [];
			for (;;) {
				skipWhitespace();
				if (text[offset] === "}") {
					offset += 1;
					return Object.fromEntries(entries);
				}
				const key = readString(false);
				skipWhitespace();
				if (key === undefined || text[offset] !== ":") break;
				offset += 1;
				const value = readValue(depth + 1);
				if (value === undefined) break;
				entries.push([key, value]);
				skipWhitespace();
				if (text[offset] !== ",") {
					if (text[offset] === "}") offset += 1;
					break;
				}
				offset += 1;
			}
			return entries.length ? Object.fromEntries(entries) : undefined;
		}
		if (text[offset] === "[") {
			offset += 1;
			const items: JsonValue[] = [];
			for (;;) {
				skipWhitespace();
				if (text[offset] === "]") {
					offset += 1;
					return items;
				}
				const value = readValue(depth + 1);
				if (value === undefined) break;
				items.push(value);
				skipWhitespace();
				if (text[offset] !== ",") {
					if (text[offset] === "]") offset += 1;
					break;
				}
				offset += 1;
			}
			return items.length ? items : undefined;
		}
		const token =
			/(?:true|false|null)(?=\s*(?:[,}\]]|$))|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?=\s*[,}\]])/y;
		token.lastIndex = offset;
		const match = token.exec(text)?.[0];
		if (match === undefined) return undefined;
		offset += match.length;
		return JSON.parse(match) as JsonValue;
	};
	return readValue(0);
}
