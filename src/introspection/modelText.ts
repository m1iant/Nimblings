import { inlineReadableValue, jsonWithRawText, type JsonValue } from "../core";
import { asObject } from "./contentRead";

const label = (key: string) => key.replaceAll("_", " ");
const technical = new Set(["snapshot_event_seq", "line_sources"]);
const modelFieldOrder = ["name","node_name","tool_name","title","role","task","target","status","outcome","work_status","reason","change","description","preview","text","value"];
function orderedEntries(value:Record<string,JsonValue>):Array<[string,JsonValue]> {
	const ids = new Set<string>();
	return Object.entries(value).filter(([key,item])=>{
		if (technical.has(key)) return false;
		if ((key === "id" || key.endsWith("_id")) && typeof item === "string") {
			if (ids.has(item)) return false; ids.add(item);
		}
		return true;
	}).sort(([a],[b])=>{
		const x=modelFieldOrder.indexOf(a), y=modelFieldOrder.indexOf(b);
		return (x < 0 ? 100:x)-(y < 0 ? 100:y);
	});
}
/** One formatter for the original tool response and any later context projection. */
export function formatIntrospectionModelText(envelope: Record<string, JsonValue>): string {
	const heading = `${String(envelope.domain ?? "Introspection")} · ${String(envelope.view ?? "")}`;
	const body = formatIntrospectionValue(envelope.data ?? null);
	const output = asObject(envelope.output);
	const projection = asObject(envelope.model_projection);
	return [heading, body, output.omitted ? "Output budget: partial selection. If the task needs more, select the missing field or continue from the actual returned character/line range." : "", projection.omitted ? "Model context narrowed this saved result; ranges above describe the content actually shown." : ""].filter(Boolean).join("\n");
}

export function formatIntrospectionValue(value: JsonValue, indent = ""): string {
	if (value === null) return `${indent}null`;
	if (typeof value !== "object") return `${indent}${String(value)}`;
	if (Array.isArray(value)) return value.length ? value.map((item, index) => {
		const row = asObject(item);
		if (Object.keys(row).length && row.available === undefined) {
			const entries = orderedEntries(row);
			// Small nested objects (an edge endpoint, a size summary) stay on the row as compact
			// JSON so a structure row is one line; larger ones expand underneath.
			// Written as `{key: value}` with strings as they are: a JSON string would escape every quote again.
			const inlineJson = (child: JsonValue) => { const text = child !== null && typeof child === "object" && !Array.isArray(child) ? `{${inlineReadableValue(child)}}` : inlineReadableValue(child); return text.length <= 120 ? text : undefined; };
			const scalar = entries.filter(([,child])=>child === null || typeof child !== "object" || (!Array.isArray(child) && inlineJson(child) !== undefined));
			const nested = entries.filter(([key])=>!scalar.some(([scalarKey])=>scalarKey === key));
			return [`${indent}${index + 1}. ${scalar.map(([key,child])=>`${label(key)}: ${child !== null && typeof child === "object" ? inlineJson(child) : String(child)}`).join(" · ")}`,
				...nested.map(([key,child])=>`${indent}  ${label(key)}:\n${key === "lines" && Array.isArray(child) ? formatLines(child,`${indent}    `) : formatIntrospectionValue(child,`${indent}    `)}`)].join("\n");
		}
		return `${indent}${index + 1}. ${formatIntrospectionValue(item, `${indent}  `).trimStart()}`;
	}).join("\n") : `${indent}(none)`;
	if (value.available === true && value.value !== undefined) {
		// A whole value reads as itself when it is a string, otherwise as indented
		// JSON; line, character and grep reads use the YAML text with coordinates.
		const text = typeof value.value === "string" ? value.value : jsonWithRawText(value.value);
		return text.split("\n").map((line) => `${indent}${line}`).join("\n");
	}
	if (value.available === false) return [
		`${indent}${String(value.reason ?? "Not available")}`,
		...Object.entries(value).filter(([key])=>!["available","reason"].includes(key)).map(([key,item])=>`${indent}${label(key)}:\n${formatIntrospectionValue(item, `${indent}  `)}`),
	].join("\n");
	return orderedEntries(value).map(([key, item]) => {
		if (key === "lines" && Array.isArray(item)) return formatLines(item, indent);
		if (item && typeof item === "object") return `${indent}${label(key)}:\n${formatIntrospectionValue(item, `${indent}  `)}`;
		if (typeof item === "string" && item.includes("\n")) return `${indent}${label(key)}:\n${item.split("\n").map((line) => `${indent}  ${line}`).join("\n")}`;
		return `${indent}${label(key)}: ${String(item)}`;
	}).join("\n");
}

/** Read and grep lines as "line: text"; context lines use "-", and a grep hit names its value, e.g. "10 /stderr_preview#3:". */
function formatLines(lines: JsonValue[], indent: string): string {
	return lines.map((entry) => {
		const line = asObject(entry);
		const source = line.matched === true && typeof line.json_pointer === "string" && line.json_pointer
			? ` ${pointerLabel(line.json_pointer)}${typeof line.string_line === "number" ? `#${line.string_line}` : ""}` : "";
		return `${indent}${line.line ?? ""}${source}${line.matched === false ? "-" : ":"} ${String(line.text ?? "")}${line.partial === true ? " [line continues]" : ""}`;
	}).join("\n");
}

/** A pointer whose keys hold spaces, "#", ":" or control characters is quoted so the label stays one unambiguous token. */
function pointerLabel(pointer: string): string {
	return /^[\p{L}\p{N}_\-./~]+$/u.test(pointer) ? pointer : JSON.stringify(pointer);
}
