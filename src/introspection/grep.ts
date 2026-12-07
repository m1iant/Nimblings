import { RE2JS } from "re2js";
import type { JsonValue } from "../core";
import { asObject, IntrospectionReadError } from "./contentRead";
import { renderContentText } from "./contentText";
import { formatIntrospectionValue } from "./modelText";

export type IntrospectionGrep = { query: string; regex?: boolean; ignore_case?: boolean; context_lines?: number; max_matches?: number };
export type SearchLine = { line: number; start_char: number; end_char: number; text: string; json_pointer?: string; string_line?: number; partial?: boolean; matched?: boolean; match_start_char?: number; match_end_char?: number };
/** UTF-16 offsets internally; emitted source coordinates below count Unicode characters. */
function compileIntrospectionSearch(grep: IntrospectionGrep): (line: string) => {start:number;end:number} | undefined {
	if (!grep.regex) {
		const query = grep.ignore_case ? grep.query.toLocaleLowerCase() : grep.query;
		return (line) => {
			const folded = grep.ignore_case ? line.toLocaleLowerCase() : line;
			const start = folded.indexOf(query);
			if (start < 0) return undefined;
			if (!grep.ignore_case || folded.length === line.length) return {start,end:start+query.length};
			// Lowercasing can expand Unicode characters (for example İ).
			let original = 0, lower = 0, originalStart = 0, originalEnd = line.length;
			for (const char of line) {
				const next = lower + char.toLocaleLowerCase().length;
				if (lower <= start && start < next) originalStart = original;
				original += char.length;
				if (next >= start + query.length) {originalEnd = original;break;}
				lower = next;
			}
			return {start:originalStart,end:originalEnd};
		};
	}
	try {
		const expression = RE2JS.compile(grep.query, grep.ignore_case ? RE2JS.CASE_INSENSITIVE : 0);
		return (line) => {const match=expression.matcher(line);return match.find() ? {start:match.start(),end:match.end()} : undefined;};
	} catch (error) {
		throw new IntrospectionReadError("introspection_grep_invalid", `grep.query must use RE2 syntax: ${error instanceof Error ? error.message : String(error)}. Use character classes, groups, alternation and repetition; lookaround and backreferences are unsupported. Use regex:false for literal text.`);
	}
}
export function compileIntrospectionMatcher(grep: IntrospectionGrep): (line: string) => boolean {
	const search=compileIntrospectionSearch(grep);
	return line=>search(line)!==undefined;
}
export function textLines(text: string, startChar = 0, startLine = 1): SearchLine[] {
	let offset = startChar;
	return text.split("\n").map((text, i) => {
		const line = { line: startLine + i, start_char: offset, end_char: offset + Array.from(text).length, text };
		offset = line.end_char + 1;
		return line;
	});
}
/** Match once per line; merge context within this object only. Original coordinates survive. */
export function matchLines(lines: SearchLine[], grep: IntrospectionGrep, matches = compileIntrospectionMatcher(grep), remaining = grep.max_matches ?? Infinity) {
	const selected = new Set<number>(), hits = new Set<number>();
	const flags = lines.map((line) => matches(line.text));
	let count = 0;
	for (let i = 0; i < lines.length; i++) {
		if (!flags[i]) continue;
		count++;
		if (hits.size >= remaining) continue;
		hits.add(i);
		for (let j = Math.max(0, i - (grep.context_lines ?? 0)); j <= Math.min(lines.length - 1, i + (grep.context_lines ?? 0)); j++) selected.add(j);
	}
	const locate=compileIntrospectionSearch(grep);
	return { lines: [...selected].sort((a,b) => a-b).map((i) => {
		const line=lines[i]!, match=hits.has(i) ? locate(line.text) : undefined;
		return {...line,matched:hits.has(i),...(match ? {match_start_char:line.start_char+Array.from(line.text.slice(0,match.start)).length,match_end_char:line.start_char+Array.from(line.text.slice(0,match.end)).length}:{})};
	}), count, returned: hits.size };
}

/**
 * A teammate read keeps each line's source; restore it on the lines rebuilt from
 * its text, and keep only lines the rendered text really has (YAML's own final
 * newline is not a line; a string's trailing empty line is).
 */
function withSources(lines: SearchLine[], sources: JsonValue | undefined): SearchLine[] {
	if (!Array.isArray(sources)) return lines;
	const byLine = new Map(sources.map((source) => [Number(asObject(source).line), asObject(source)]));
	return lines.flatMap((line) => {
		const source = byLine.get(line.line);
		if (typeof source?.json_pointer !== "string") return [];
		return [{ ...line, json_pointer: source.json_pointer, ...(typeof source.string_line === "number" ? { string_line: source.string_line } : {}) }];
	});
}
const ignored = new Set(["line_sources", "guidance", "complete", "selection_complete", "scan_complete", "scanned", "returned", "total", "snapshot_event_seq", "available", "total_chars", "total_lines"]);
const identityKeys = ["item_id", "node_result_id", "output_emission_id", "guard_check_id", "policy_decision_id", "input_request_id", "typescript_execution_id", "agent_spawn_id", "message_id", "invocation_id", "tool_invocation_id", "node_run_id", "graph_node_id", "operation_id", "execution_id", "actor_id", "conversation_id", "turn_id", "result_id", "output_id", "request_id", "name", "id", "flow_run_id", "graph_id"];
export function grepIntrospectionValue(value: JsonValue, grep: IntrospectionGrep): JsonValue {
	const matcher = compileIntrospectionMatcher(grep);
	const documents: Array<{ object_id?: string; field: string; lines: SearchLine[] }> = [];
	let scanComplete = true;
	const visit = (value: JsonValue, path: string, identity?: string) => {
		if (Array.isArray(value)) { for (const [i,child] of value.entries()) visit(child, `${path}[${i}]`, identity); return; }
		if (!value || typeof value !== "object") { documents.push({ ...(identity ? {object_id:identity}:{}), field:path, lines:textLines(String(value)) }); return; }
		if (value.scan_complete === false || (value.complete === false && Array.isArray(value.items))) scanComplete = false;
		identity = identityKeys.map((key) => value[key]).find((item) => typeof item === "string") as string | undefined ?? identity;
		if (typeof value.field === "string" && value.content && typeof value.content === "object") { visit(value.content, path ? `${path}.${value.field}` : value.field, identity); return; }
		if (value.fields && typeof value.fields === "object" && !Array.isArray(value.fields)) { visit(value.fields, path ? `${path}.fields` : "fields", identity); return; }
		if (value.available === true) {
			let lines: SearchLine[];
			if (Array.isArray(value.lines)) lines = value.lines.map((row) => asObject(row) as unknown as SearchLine);
			else if (Object.hasOwn(value, "value")) lines = renderContentText(value.value ?? null, typeof value.json_pointer === "string" ? value.json_pointer : "").lines;
			else if (typeof value.text === "string") lines = withSources(textLines(value.text, Number(value.start_char ?? 0), Number(value.start_line ?? 1)), value.line_sources);
			else { documents.push({ object_id:identity, field:path, lines:textLines(formatIntrospectionValue(value)) }); return; }
			documents.push({ ...(identity ? {object_id:identity}:{}), field:path, lines }); return;
		}
		const scalars: Record<string, JsonValue> = {};
		for (const [key, child] of Object.entries(value)) {
			if (ignored.has(key)) continue;
			if (child !== null && typeof child === "object") visit(child, path ? `${path}.${key}` : key, identity);
			else scalars[key] = child;
		}
		if (Object.keys(scalars).length) documents.push({ ...(identity ? {object_id:identity}:{}), field:path || "summary", lines:textLines(formatIntrospectionValue(scalars)) });
	};
	visit(value, "");
	const results: JsonValue[] = [];
	let matched = 0, returned = 0;
	for (const document of documents) {
		const result = matchLines(document.lines, grep, matcher, Math.max(0, (grep.max_matches ?? Infinity) - returned));
		matched += result.count; returned += result.returned;
		if (result.lines.length) results.push({ ...document, lines: result.lines });
	}
	return { matches: results, matched_lines: matched, returned, scan_complete:scanComplete, selection_complete:scanComplete && returned === matched,
		...(!scanComplete ? {guidance:"The bounded candidate scan is incomplete. No match here does not establish absence from older records; if needed, narrow the owner or event range."}:{}),
		...(returned < matched ? {omitted_matches:matched-returned}:{}),
	};
}
