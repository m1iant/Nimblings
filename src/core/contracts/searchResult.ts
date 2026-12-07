import { isJsonObject, type JsonValue } from "../util/jsonValue";

/** Presentation of a successful search. Never infer empty from missing output. */
export function isEmptySearchResult(toolId: string, outcome: string | undefined, result: JsonValue | undefined): boolean {
	if (outcome !== "success" || !isJsonObject(result) || result.ok !== true) return false;
	const payload = result.payload_kind === "tool_result" && isJsonObject(result.payload) ? result.payload : result;
	const structured = payload.structured;
	if (!isJsonObject(structured) || structured.match_count !== 0) return false;
	if (toolId === "tool:shell.exec") return structured.search_outcome === "empty";
	return (toolId === "tool:search.grep" || toolId === "tool:search.glob") && structured.truncated !== true;
}

/** Text a search hands the model at most: about 10k tokens, the default output budget Codex gives a tool. */
export const SEARCH_MODEL_TEXT_CHARS = 40_000;

/** One grep match as the model reads it; the tool and the stored result both render it here. */
export function grepMatchLine(match: { path: string; line: number; column: number; text: string; line_truncated?: boolean }): string {
	return `${match.path}:${match.line}:${match.column}: ${match.line_truncated ? "[part of a longer line] " : ""}${match.text}`;
}

/** The last line of a cut search result, so the model knows there is more and how to reach it. */
export function searchTruncationNote(input: { shown: number; total: number; complete: boolean; unit: "matches" | "paths"; files?: number; narrow: string }): string {
	if (input.total === 0) return `[The search stopped early before any ${input.unit === "matches" ? "match" : "path"}; ${input.narrow}.]`;
	const more = input.complete ? "" : "+";
	const files = input.files === undefined ? "" : ` in ${input.files.toLocaleString("en-US")}${more} ${input.files === 1 && !more ? "file" : "files"}`;
	return `[Showing ${input.shown.toLocaleString("en-US")} of ${input.total.toLocaleString("en-US")}${more} ${input.unit}${files}; ${input.narrow} to see the rest.]`;
}

/** The leading lines that fit the model text budget, at least one. */
export function linesWithinBudget<T>(items: readonly T[], line: (item: T) => string, budget = SEARCH_MODEL_TEXT_CHARS): T[] {
	let used = 0;
	let count = 0;
	for (const item of items) {
		used += line(item).length + 1;
		if (count > 0 && used > budget) break;
		count += 1;
	}
	return items.slice(0, count);
}
