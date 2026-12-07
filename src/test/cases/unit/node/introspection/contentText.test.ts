import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../../../../../core";
import { asObject, readContent } from "../../../../../introspection/contentRead";
import { contentText, renderContentText } from "../../../../../introspection/contentText";
import { normalizeIntrospectionRequest, introspectionInputSchema } from "../../../../../introspection/contract";
import { introspectionProjector } from "../../../../../modelContext/toolResultProjection";
import { renderBoundedToolResultFollowup } from "../../../../../modelContext/toolResultProjection";
import { budgetIntrospectionEnvelope } from "../../../../../introspection/budget";
import { buildIntrospectionResult } from "../../../../../introspection/result";
import { formatIntrospectionModelText } from "../../../../../introspection/modelText";
import { INTROSPECTION_DESCRIPTIONS } from "../../../../../prompts";

const shell = {
	mode: "foreground",
	exit_code: 1,
	stdout_preview: "ok\nrunning 3 tests\n",
	stderr_preview: 'Traceback (most recent call last):\n  File "service.py", line 12\nSyntaxError: invalid syntax',
	stdout_truncated: false,
};

describe("Introspection text for line reads, character reads and grep", () => {
	it("renders a value as standard YAML whose multi-line strings keep their real lines", () => {
		const rendered = renderContentText(shell, "/items/2");
		expect(rendered.format).toBe("yaml");
		expect(parse(rendered.text)).toEqual(shell);
		expect(rendered.lines.map((line) => [line.line, line.json_pointer, line.string_line ?? null, line.text])).toEqual([
			[1, "/items/2/mode", null, "mode: foreground"],
			[2, "/items/2/exit_code", null, "exit_code: 1"],
			[3, "/items/2/stdout_preview", null, "stdout_preview: |"],
			[4, "/items/2/stdout_preview", 1, "  ok"],
			[5, "/items/2/stdout_preview", 2, "  running 3 tests"],
			[6, "/items/2/stderr_preview", null, "stderr_preview: |-"],
			[7, "/items/2/stderr_preview", 1, "  Traceback (most recent call last):"],
			[8, "/items/2/stderr_preview", 2, '    File "service.py", line 12'],
			[9, "/items/2/stderr_preview", 3, "  SyntaxError: invalid syntax"],
			[10, "/items/2/stdout_truncated", null, "stdout_truncated: false"],
		]);
		// Character coordinates count Unicode characters over the whole text.
		expect(rendered.lines[1]).toMatchObject({ start_char: 17, end_char: 29 });
	});

	it("shows a selected string as is and keeps edge cases parseable, naming the most specific value", () => {
		expect(renderContentText("a\nb", "/body")).toMatchObject({ format: "text", text: "a\nb", lines: [
			{ line: 1, text: "a", json_pointer: "/body", string_line: 1 }, { line: 2, text: "b", json_pointer: "/body", string_line: 2 },
		] });
		const value: JsonValue = {
			json: '{"selected_feature": "delete"}', number_text: "123", empty: "", crlf: "a\r\nb", lead: "  indented\nnext", keep: "a\n\n",
			list: [{ name: "Tea", body: "x\ny" }, [1, 2], {}], "we/ird~key": 1, none: null,
		};
		const rendered = renderContentText(value);
		expect(parse(rendered.text)).toEqual(value);
		const row = (text: string) => rendered.lines.find((line) => line.text === text);
		// Double quotes inside a string stay as written, so a grep for "selected_feature" still finds them.
		expect(row(`json: '{"selected_feature": "delete"}'`)).toMatchObject({ json_pointer: "/json" });
		expect(row('number_text: "123"')).toBeDefined();
		expect(row('empty: ""')).toBeDefined();
		// A string YAML cannot show as a literal block stays one quoted line without string coordinates.
		expect(row('crlf: "a\\r\\nb"')).toEqual(expect.not.objectContaining({ string_line: expect.anything() }));
		expect(row("lead: |2-")).toMatchObject({ json_pointer: "/lead" });
		expect(row("    indented")).toMatchObject({ json_pointer: "/lead", string_line: 1 });
		expect(row("keep: |+")).toMatchObject({ json_pointer: "/keep" });
		expect(row("  - name: Tea")).toMatchObject({ json_pointer: "/list/0/name" });
		expect(row("      y")).toMatchObject({ json_pointer: "/list/0/body", string_line: 2 });
		expect(row("    - 2")).toMatchObject({ json_pointer: "/list/1/1" });
		expect(row("  - {}")).toMatchObject({ json_pointer: "/list/2" });
		expect(row("we/ird~key: 1")).toMatchObject({ json_pointer: "/we~1ird~0key" });
		expect(renderContentText(5).lines).toEqual([{ line: 1, start_char: 0, end_char: 1, text: "5", json_pointer: "" }]);
	});

	it("reads lines and characters of an object through the same YAML text, with coordinates", () => {
		const lines = asObject(readContent(shell, { start_line: 7, max_lines: 3 }));
		expect(lines).toMatchObject({ format: "yaml", total_lines: 10, complete: false, lines: [
			{ line: 7, json_pointer: "/stderr_preview", string_line: 1 },
			{ line: 8, text: '    File "service.py", line 12', string_line: 2 },
			{ line: 9, text: "  SyntaxError: invalid syntax", string_line: 3 },
		] });
		const nested = asObject(readContent({ result: shell }, { json_pointer: "/result", start_line: 4, max_lines: 1 }));
		expect(nested).toMatchObject({ lines: [{ text: "  ok", json_pointer: "/result/stdout_preview", string_line: 1 }] });
		const rendered = renderContentText(shell);
		const characters = asObject(readContent(shell, { start_char: rendered.lines[6]!.start_char + 2, max_chars: 9 }));
		expect(characters).toMatchObject({ format: "yaml", text: "Traceback", start_line: 7, json_pointer: "/stderr_preview", string_line: 1 });
		// A read without a range still returns the exact JSON value.
		expect(readContent(shell)).toEqual({ available: true, complete: true, selection_complete: true, format: "json", value: shell });
	});

	it("names the value of each grep hit for the model and shows indented JSON with long text apart in the plain read", () => {
		const found = buildIntrospectionResult("query", "tools", { content: readContent(shell) }, 1, { view: "tools", grep: { query: "SyntaxError" } } as never);
		expect(asObject(asObject(found.structured).data)).toMatchObject({ matches: [{ lines: [
			{ line: 9, matched: true, json_pointer: "/stderr_preview", string_line: 3, text: "  SyntaxError: invalid syntax" },
		] }] });
		expect(found.modelText).toContain("9 /stderr_preview#3:   SyntaxError: invalid syntax");
		const whole = buildIntrospectionResult("query", "tools", { content: readContent(shell) }, 1);
		// Long text leaves its JSON string and follows as its own section, unescaped.
		expect(whole.modelText).toContain('"stderr_preview": "<text stderr_preview, below>"');
		expect(whole.modelText).toContain('--- stderr_preview ---\n  Traceback (most recent call last):\n    File "service.py", line 12');
		expect(whole.modelText).not.toContain("stderr_preview: |-");
	});

	it("cuts an oversized whole value through the YAML character text, so end_char continues without a gap", () => {
		const big = { stdout_preview: Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") };
		const budgeted = budgetIntrospectionEnvelope({ kind: "introspection.result", domain: "query", view: "tools", snapshot_event_seq: 1, data: { content: readContent(big) } }, 4000);
		const content = asObject(asObject(budgeted?.data).content);
		expect(content).toMatchObject({ format: "yaml", start_char: 0, complete: false });
		expect(String(content.text)).toMatch(/^stdout_preview: \|-\n  line 0 x/);
		// Nested objects, multi-line strings and non-ASCII text: the clipped page plus a
		// character read from its end_char reproduce the full YAML text exactly once.
		const value = { rows: Array.from({ length: 120 }, (_, i) => ({ name: `row_${i}`, message: `コ_${i} 😀\nsecond_${i}` })) };
		const whole = renderContentText(value, "").text;
		const page = asObject(asObject(budgetIntrospectionEnvelope({ kind: "introspection.result", domain: "query", view: "tools", snapshot_event_seq: 1, data: { content: readContent(value) } }, 4096)?.data).content);
		expect(page).toMatchObject({ format: "yaml", start_char: 0, complete: false });
		const rest = asObject(readContent(value, { start_char: Number(page.end_char), max_chars: 256_000 }));
		expect(rest).toMatchObject({ format: "yaml", start_char: Number(page.end_char) });
		expect(`${String(page.text)}${String(rest.text)}`).toBe(whole);
		const deep = { ["a".repeat(40)]: { ["b".repeat(40)]: Array.from({ length: 300 }, (_, i) => `row ${i}`).join("\n") } };
		const read = budgetIntrospectionEnvelope({ kind: "introspection.result", domain: "query", view: "tools", snapshot_event_seq: 1,
			data: { content: readContent(deep, { start_line: 1, max_lines: 200 }) } }, 3000);
		const lines = (asObject(asObject(read?.data).content).lines as JsonValue[]).map(asObject);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines[0]).toMatchObject({ line: 1, json_pointer: `/${"a".repeat(40)}` });
		for (const line of lines.slice(2)) expect(line).toMatchObject({ json_pointer: `/${"a".repeat(40)}/${"b".repeat(40)}`, string_line: Number(line.line) - 2 });
	});

	it("keeps whole paths when grep follows a pointer selection or a character read, and they lead back to the value", () => {
		const value = { outer: { stderr: "ok\nneedle" }, "a/b": [{ x: "p\nneedle" }] };
		const grep = (read: Record<string, JsonValue>) => {
			const request = normalizeIntrospectionRequest("query", { view: "tools", invocation_id: "i", field: "result", read, grep: { query: "needle" } }) as never;
			const result = buildIntrospectionResult("query", "tools", { content: readContent(value, (request as { read?: never }).read) }, 1, request);
			const lines = (asObject(asObject(result.structured).data).matches as JsonValue[]).flatMap((match) => asObject(match).lines as JsonValue[]).map(asObject);
			return { lines: lines.filter((line) => line.matched === true), text: result.modelText };
		};
		const outer = grep({ json_pointer: "/outer" });
		expect(outer.lines).toMatchObject([{ json_pointer: "/outer/stderr", string_line: 2, text: "  needle" }]);
		expect(outer.text).toContain("/outer/stderr#2:   needle");
		expect(grep({ json_pointer: "/outer", start_line: 1, max_lines: 20 }).lines).toEqual(outer.lines.map((line) => expect.objectContaining({ json_pointer: line.json_pointer, string_line: 2 })));
		expect(grep({ json_pointer: "/a~1b" }).lines).toMatchObject([{ json_pointer: "/a~1b/0/x", string_line: 2 }]);
		// A character read spanning fields keeps each line's own source.
		const across = grep({ start_char: 0, max_chars: 10000 });
		expect(across.lines.map((line) => [line.json_pointer, line.string_line])).toEqual([["/outer/stderr", 2], ["/a~1b/0/x", 2]]);
		expect(across.text).not.toContain("line sources");
		// The returned path and string line read the same text back.
		expect(asObject(readContent(value, { json_pointer: "/outer/stderr", start_line: 2, max_lines: 1 })).lines).toMatchObject([{ text: "needle" }]);
	});

	it("greps the YAML text a read shows; a string selected by pointer is searched by its own lines", () => {
		const grep = (read: Record<string, JsonValue> | undefined, query: string) => {
			const found = buildIntrospectionResult("query", "tools", { content: readContent(shell, read as never) }, 1, { view: "tools", grep: { query, regex: true } } as never);
			return (asObject(asObject(found.structured).data).matches as JsonValue[]).flatMap((match) => asObject(match).lines as JsonValue[]).map(asObject);
		};
		// Inside the object a line of stderr starts with YAML indentation, so ^ does not reach its text.
		expect(grep(undefined, "^SyntaxError")).toEqual([]);
		const hit = grep(undefined, "SyntaxError")[0]!;
		expect(hit).toMatchObject({ line: 9, json_pointer: "/stderr_preview", string_line: 3, text: "  SyntaxError: invalid syntax" });
		expect(Array.from(renderContentText(shell).text).slice(Number(hit.match_start_char), Number(hit.match_end_char)).join("")).toBe("SyntaxError");
		// Selecting the string gives its own lines, where ^ and $ work and the line is the string line.
		expect(grep({ json_pointer: "/stderr_preview" }, "^SyntaxError.*syntax$")).toMatchObject([{ line: 3, json_pointer: "/stderr_preview", string_line: 3, text: "SyntaxError: invalid syntax" }]);
		// The model learns this once per reading tool, not in every view branch of the input schema.
		for (const domain of ["graph", "flow", "query"] as const) {
			expect(INTROSPECTION_DESCRIPTIONS[domain]).toContain("Do not rely on ^ or $");
			expect(INTROSPECTION_DESCRIPTIONS[domain]).toContain("read.json_pointer");
		}
		expect(JSON.stringify(introspectionInputSchema("query"))).not.toContain("Do not rely on");
	});

	it("re-renders only results saved with the YAML text format and shows earlier ones from their saved text", () => {
		const current = buildIntrospectionResult("flow", "results", { content: readContent({ items: [{ name: "Tea" }], filler: "x".repeat(60000) }) }, 1, { view: "results", max_output_tokens: 64000 } as never);
		expect(asObject(current.structured).text_format).toBe("yaml");
		expect(introspectionProjector({ ...current, toolId: "tool:introspection.flow", toolCallId: "c" })).toBeDefined();
		// Saved before this format: no marker and the earlier numbered list text.
		const { text_format: ignoredFormat, ...earlier } = asObject(current.structured);
		const savedText = "flow · results\ncontent:\n  items:\n    1. name: Tea\n  filler: " + "x".repeat(60000);
		const source = { ok: true, summary: "Read flow results.", structured: earlier, modelText: savedText, toolId: "tool:introspection.flow", toolCallId: "c" };
		expect(introspectionProjector(source)).toBeUndefined();
		const wire = renderBoundedToolResultFollowup(source, { maxBytes: 8192 });
		expect(wire.segment.text).toContain("1. name: Tea");
		expect(wire.segment.text).not.toContain("- name: Tea");
	});

	it("keeps a quoted fallback on one line, renders afresh outside a budget pass and labels unusual paths unambiguously", () => {
		const crlf = { crlf: `${"a".repeat(80)}\r\nneedle` };
		const rendered = renderContentText(crlf);
		expect(rendered.lines).toHaveLength(1);
		expect(rendered.lines[0]).toEqual(expect.not.objectContaining({ string_line: expect.anything() }));
		expect(parse(rendered.text)).toEqual(crlf);
		const changed: { n: number } = { n: -0 };
		expect(contentText(changed)).toBe("n: -0\n");
		changed.n = 0;
		expect(contentText(changed)).toBe("n: 0\n");
		const odd = { "a\nb": "needle", "c#d: e": "x\nneedle" };
		const found = buildIntrospectionResult("query", "tools", { content: readContent(odd) }, 1, { view: "tools", grep: { query: "needle" } } as never);
		const hits = String(found.modelText).split("\n").filter((line) => line.includes("needle"));
		// Each hit stays one line; a path with a newline, "#" or ": " is quoted.
		expect(hits).toEqual(['      1 "/a\\nb": "a\\nb": needle', '      4 "/c#d: e"#2:   needle']);
	});

	it("counts Unicode characters in YAML and numbers kept trailing lines of a string", () => {
		const value = { "オカ": "キクコ🌱\nキケコ", keep: "a\n\n" };
		const rendered = renderContentText(value);
		expect(rendered.lines.map((line) => [line.text, line.json_pointer, line.string_line ?? null, line.start_char])).toEqual([
			["オカ: |-", "/オカ", null, 0],
			["  キクコ🌱", "/オカ", 1, 7],
			["  キケコ", "/オカ", 2, 14],
			["keep: |+", "/keep", null, 20],
			["  a", "/keep", 1, 29],
			["", "/keep", 2, 33],
		]);
		const found = buildIntrospectionResult("query", "tools", { content: readContent(value) }, 1, { view: "tools", grep: { query: "🌱" } } as never);
		expect(found.modelText).toContain("2 /オカ#1:   キクコ🌱");
	});

	it("leaves a kept business value untouched when a budget pass trims around it, and estimates the text it returns", () => {
		const kept = { matches: [], lines: [], selection_complete: true };
		const source = { kind: "introspection.result", text_format: "yaml", domain: "graph", view: "variables", snapshot_event_seq: 1,
			data: { items: [{ name: "v", description: "d".repeat(20000), initial_value: readContent(kept) }] } };
		const before = JSON.stringify(source);
		const budgeted = budgetIntrospectionEnvelope(source, 2000);
		const item = asObject((asObject(budgeted?.data).items as JsonValue[])[0]);
		expect(asObject(item.initial_value).value).toEqual(kept);
		expect(JSON.stringify(source)).toBe(before);
		expect(asObject(budgeted?.output).estimated_tokens).toBe(Math.ceil(Buffer.byteLength(formatIntrospectionModelText(budgeted!)) / 4));
	});

	it("greps a character read over exactly the lines the text has", () => {
		const grepEmpty = (value: JsonValue, read: Record<string, JsonValue>) => {
			const result = buildIntrospectionResult("query", "tools", { content: readContent(value, read) }, 1, { view: "tools", grep: { query: "^$", regex: true } } as never);
			return asObject(asObject(result.structured).data).matched_lines;
		};
		// YAML's own final newline is not a line; a string's trailing empty line and a kept |+ line are.
		expect(grepEmpty({ a: 1 }, { start_char: 0, max_chars: 100 })).toBe(0);
		expect(grepEmpty("a\n", { start_char: 0, max_chars: 100 })).toBe(1);
		expect(grepEmpty({ keep: "a\n\n" }, { start_char: 0, max_chars: 100 })).toBe(1);
		expect(grepEmpty({ a: 1 }, { start_char: 2, max_chars: 100 })).toBe(0);
	});
});
