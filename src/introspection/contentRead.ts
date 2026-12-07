import type { JsonValue } from "../core";
import type { IntrospectionRead } from "./contract";
import { renderContentText } from "./contentText";
import { runJsonQuerySync } from "../typescriptExecution";
import { matchLines, type SearchLine } from "./grep";

export class IntrospectionReadError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}
export function asObject(value: unknown): Record<string, JsonValue> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, JsonValue>)
		: {};
}
export function json(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}
export function contentSummary(value: JsonValue | undefined): JsonValue {
	if (value === undefined) return { available: false };
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return {
		type:
			value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
		chars: Array.from(text).length,
		bytes: Buffer.byteLength(text),
		...(typeof value === "string"
			? {
					lines: value.split("\n").length,
					preview: Array.from(value.replace(/\s+/g, " ")).slice(0, 80).join(""),
				}
			: {
					entries:
						value && typeof value === "object" ? Object.keys(value).length : 1,
				}),
	};
}

/** Exact field reads never silently clip a line or a JSON value. */
export function readContent(
	value: JsonValue | undefined,
	read: IntrospectionRead = {},
): JsonValue {
	if (value === undefined)
		return {
			available: false,
			reason: "This field was not persisted for this object.",
		};
	let selected = value;
	if (read.json_pointer !== undefined) {
		if (typeof selected === "string") {
			try {
				selected = JSON.parse(selected) as JsonValue;
			} catch {
				throw new IntrospectionReadError(
					"introspection_not_json",
					"json_pointer requires JSON content.",
				);
			}
		}
		const pointer = read.json_pointer;
		if (pointer !== "" && !pointer.startsWith("/"))
			throw new IntrospectionReadError(
				"introspection_pointer_invalid",
				"JSON pointer must be empty or start with /; escape ~ as ~0 and / as ~1.",
			);
		const parts = pointer === "" ? [] : pointer.slice(1).split("/");
		for (const [index, part] of parts.entries()) {
			if (/~(?![01])/u.test(part))
				throw new IntrospectionReadError(
					"introspection_pointer_invalid",
					"JSON pointer supports only ~0 and ~1 escapes.",
				);
			const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
			if (
				!selected ||
				typeof selected !== "object" ||
				!Object.hasOwn(selected, key)
			) {
				const prefix = parts.slice(0, index).map((p) => `/${p}`).join("");
				throw new IntrospectionReadError(
					"introspection_path_not_found",
					`JSON pointer does not exist: ${pointer}. ${describeContainer(selected, prefix)}`,
				);
			}
			selected = (selected as Record<string, JsonValue>)[key]!;
		}
	}
	if (read.query !== undefined) {
		// A read-only arrow function over the selected value, run in the TypeScript sandbox; its JSON result is what is read.
		let input = selected;
		if (typeof input === "string") {
			try { input = JSON.parse(input) as JsonValue; } catch { /* a plain string is passed as it is */ }
		}
		const evaluated = runJsonQuerySync(read.query, input);
		if (!evaluated.ok) throw new IntrospectionReadError("introspection_query_failed", `read.query failed: ${evaluated.message}`);
		selected = evaluated.value;
	}
	if (read.depth !== undefined) {
		const { bytes: ignoredBytes, ...content } = asObject(contentSummary(selected));
		return {
			available: true,
			structure: structure(selected, read.depth),
			content,
		};
	}
	const explicit = read.start_line !== undefined || read.max_lines !== undefined || read.match !== undefined;
	const characters = read.start_char !== undefined || read.max_chars !== undefined;
	// A value selected by pointer keeps where it came from, so a later grep names whole paths.
	// A whole value is the string itself or indented JSON; only line, character and grep reads use YAML text.
	if (!explicit && !characters) return { available: true, complete: true, selection_complete: true,
		...(typeof selected === "string" ? {} : { format: "json" }),
		...(read.json_pointer ? { json_pointer: read.json_pointer } : {}), ...(read.query !== undefined ? { query: read.query } : {}), value: selected };
	// Line, character and grep reads see one text: a string as is, anything else as YAML.
	const rendered = renderContentText(selected, read.json_pointer ?? "");
	const text = rendered.text;
	if (characters) {
		const chars = Array.from(text), start = Math.min(read.start_char ?? 0, chars.length);
		const chunk = chars.slice(start, start + (read.max_chars ?? 3000)).join("");
		const end = start + Array.from(chunk).length;
		const first = rendered.lines.find((line) => line.end_char >= start) ?? rendered.lines.at(-1);
		// Where each line of the chunk comes from, for a grep over it (not shown to the model).
		const sources = rendered.lines.filter((line) => line.end_char >= start && line.start_char <= end).map((line) => ({
			line: line.line, json_pointer: line.json_pointer, ...(line.string_line !== undefined ? { string_line: line.string_line } : {}),
		}));
		return { available: true, ...yamlFormat(rendered.format), text: chunk, start_char: start,
			end_char: end, total_chars: chars.length,
			start_line: first?.line ?? 1,
			...(first ? { json_pointer: first.json_pointer, ...(first.string_line !== undefined ? { string_line: first.string_line } : {}) } : {}),
			line_sources: sources,
			selection_complete: true, complete: start === 0 && Array.from(chunk).length === chars.length };
	}
	const lines: SearchLine[] = rendered.lines;
	const start = read.start_line ?? 1;
	const selectedLines = read.match !== undefined
		? matchLines(lines, { query:read.match, context_lines:read.context_lines ?? 2 }).lines
		: lines.slice(start - 1, start - 1 + (read.max_lines ?? 120));
	return { available:true, ...yamlFormat(rendered.format), total_lines:lines.length, total_chars:Array.from(text).length,
		lines:selectedLines,
		start_char:selectedLines[0]?.start_char ?? Array.from(text).length,
		end_char:selectedLines.at(-1)?.end_char ?? Array.from(text).length,
		complete:selectedLines.length === lines.length, selection_complete:true };

}
/** Only YAML is labelled; a string shown as is needs no label. */
const yamlFormat = (format: "text" | "yaml"): Record<string, JsonValue> => format === "yaml" ? { format } : {};
/** Where a JSON pointer stopped resolving, and what the model can select there instead. */
function describeContainer(value: JsonValue, prefix: string): string {
	const where = prefix === "" ? "The root" : `The value at ${prefix}`;
	if (Array.isArray(value)) return `${where} is an array of ${value.length} items; use an index such as ${prefix}/0.`;
	if (value && typeof value === "object") {
		const keys = Object.keys(value);
		return `${where} is an object with ${keys.length} keys: ${keys.slice(0, 40).join(", ")}${keys.length > 40 ? ", …" : ""}. Use one of them, or read.depth 1 at ${prefix || "the root"} to list its entries with sizes.`;
	}
	return `${where} is ${value === null ? "null" : `a ${typeof value}`} and has no children.`;
}
/**
 * A depth view is the cheap "ls" of a JSON value: short scalars appear as
 * themselves, long or multi-line strings as a size description, and a
 * container beyond the depth as its type, entry count and size.
 */
function structure(value: JsonValue, depth: number): JsonValue {
	if (value === null || typeof value !== "object") return scalarLeaf(value);
	if (depth === 0) return { type: Array.isArray(value) ? "array" : "object", entries: Object.keys(value).length, chars: JSON.stringify(value).length };
	return {
		type: Array.isArray(value) ? "array" : "object",
		entries: Object.fromEntries(Object.entries(value).map(([key, child]) => [key, structure(child, depth - 1)])),
	};
}
function scalarLeaf(value: string | number | boolean | null): JsonValue {
	if (typeof value !== "string" || (value.length <= 80 && !value.includes("\n"))) return value;
	return { type: "string", chars: Array.from(value).length, lines: value.split("\n").length, preview: Array.from(value.replace(/\s+/g, " ")).slice(0, 80).join("") };
}
