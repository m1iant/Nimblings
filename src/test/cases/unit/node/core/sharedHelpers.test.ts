import { readFileSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import {
	asJsonObject,
	boundedIdSchema,
	compareJsonObjectKeys,
	firstLineWithin,
	idSchema,
	isId,
	isJsonObject,
	isPlainObject,
	isTerminalFlowRunStatus,
	nowIso,
	stableJson,
} from "../../../../../core";
import {
	isTerminalFlowRunStatus as storageIsTerminalFlowStatus,
	isTerminalNodeStatus as storageIsTerminalNodeStatus,
} from "../../../../../storage/utils";

describe("core shared helper boundary contracts", () => {
	it("distinguishes broad object shape from ordinary record prototypes", () => {
		class Fixture { value = 1; }
		for (const value of [null, undefined, false, 0, 1n, "text", Symbol("value"), () => 1, []]) {
			expect(isJsonObject(value)).toBe(false);
			expect(isPlainObject(value)).toBe(false);
		}
		for (const value of [{}, Object.create(null), Object.freeze({ value: 1 })]) {
			expect(isJsonObject(value)).toBe(true);
			expect(isPlainObject(value)).toBe(true);
		}
		for (const value of [new Date(0), new Fixture(), new Map(), Object.create({ inherited: true })]) {
			expect(isJsonObject(value)).toBe(true);
			expect(isPlainObject(value)).toBe(false);
		}
	});

	it("leaves property getters and symbol keys untouched during object shape checks", () => {
		let reads = 0;
		const value = {
			get data() { reads += 1; throw new Error("Do not read properties"); },
			[Symbol("non-JSON key")]: () => 1,
			nested: { invalid: undefined, infinite: Infinity },
		};
		expect(isJsonObject(value)).toBe(true);
		expect(isPlainObject(value)).toBe(true);
		expect(asJsonObject(value)).toBe(value);
		expect(reads).toBe(0);
	});

	it("returns broad JSON-shaped objects by identity without inspecting their prototypes or values", () => {
		class Fixture { value = 1; }
		for (const value of [
			{ nested: { value: undefined } }, Object.create(null), { value: () => 1 },
			new Date(0), new Fixture(), new Map(), Object.create({ custom: true }),
		]) {
			expect(asJsonObject(value)).toBe(value);
		}
		for (const value of [null, undefined, 0, "text", [], () => 1]) {
			expect(asJsonObject(value)).toBeUndefined();
		}
	});

	it("propagates prototype trap errors only from the prototype-checking predicate", () => {
		const failure = new Error("prototype trap");
		const value = new Proxy({}, { getPrototypeOf() { throw failure; } });
		expect(isJsonObject(value)).toBe(true);
		expect(() => isPlainObject(value)).toThrow(failure);
		expect(asJsonObject(value)).toBe(value);
	});

	it.each([
		{ label: "empty", text: "", limit: 10, expected: "" },
		{ label: "only whitespace", text: " \n\r\t ", limit: 10, expected: "" },
		{ label: "leading empty lines", text: "\n\n  a\nb  ", limit: 10, expected: "a" },
		{ label: "internal CRLF", text: "a\r\nb", limit: 10, expected: "a\r" },
		{ label: "trailing CRLF", text: "a\r\n", limit: 10, expected: "a" },
		{ label: "first-line trailing space", text: "\na \nb", limit: 10, expected: "a " },
		{ label: "exact length", text: "abc", limit: 3, expected: "abc" },
		{ label: "ellipsis beyond limit", text: "abc", limit: 2, expected: "ab…" },
		{ label: "zero", text: "abc", limit: 0, expected: "…" },
		{ label: "empty at zero", text: "", limit: 0, expected: "" },
		{ label: "negative slice", text: "abc", limit: -1, expected: "ab…" },
		{ label: "empty at negative limit", text: "", limit: -1, expected: "…" },
		{ label: "very negative slice", text: "abc", limit: -99, expected: "…" },
		{ label: "fractional slice", text: "abc", limit: 1.9, expected: "a…" },
		{ label: "NaN", text: "abc", limit: NaN, expected: "abc" },
		{ label: "infinity", text: "abc", limit: Infinity, expected: "abc" },
		{ label: "negative infinity", text: "abc", limit: -Infinity, expected: "…" },
		{ label: "split surrogate", text: "😀a", limit: 1, expected: "\ud83d…" },
		{ label: "complete surrogate pair", text: "😀a", limit: 2, expected: "😀…" },
	])("keeps copied first-line behavior for boundary $label", ({ text, limit, expected }) => {
		expect(firstLineWithin(text, limit)).toBe(expected);
	});

	it.each([
		"execution/agents/agentSpawnNotices.ts",
		"execution/agents/captainRuntimeNotices.ts",
		"storage/sessions/sessionStopBackgroundTurns.ts",
	])("uses the shared firstLineWithin in %s", (file) => {
		const path = join(import.meta.dirname, "../../../../..", file);
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
		const importsSharedHelper = source.statements.some(statement => {
			if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return false;
			const bindings = statement.importClause?.namedBindings;
			return statement.moduleSpecifier.text === "../../core" && bindings && ts.isNamedImports(bindings) &&
				bindings.elements.some(element => !element.isTypeOnly && !element.propertyName && element.name.text === "firstLineWithin");
		});
		expect(importsSharedHelper).toBe(true);
	});

	it("returns the current clock instant as ISO text without caching", () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2026-11-13T01:02:03.004Z"));
			expect(nowIso()).toBe("2026-11-13T01:02:03.004Z");
			vi.setSystemTime(new Date("2026-11-13T01:02:04.005Z"));
			expect(nowIso()).toBe("2026-11-13T01:02:04.005Z");
		} finally {
			vi.useRealTimers();
		}
	});


	it("keeps shared ID predicates aligned with the existing ASCII rule and the 256-unit bound", () => {
		let conversions = 0;
		const object = { toString() { conversions += 1; return "valid"; } };
		for (const value of [
			undefined, null, 1, false, object, new String("valid"), "", " ", " valid", "valid ",
			"-first", ".first", "_first", ":first", "a/b", "あい", "😀", "a\0b", "a b", "a\tb", "a\nb",
			"a\n", "a\r", "a\r\n", "a\u2028", "a\u2029", "A", "0", "a-Z_0.9:tag", "x".repeat(256), "x".repeat(257),
		]) {
			const matches = idSchema.safeParse(value).success;
			const bounded = matches && typeof value === "string" && value.length <= 256;
			expect(isId(value), String(typeof value === "string" ? value : typeof value)).toBe(matches);
			expect(boundedIdSchema.safeParse(value).success).toBe(bounded);
		}
		expect(conversions).toBe(0);
		expect(boundedIdSchema.safeParse("x".repeat(256)).success).toBe(true);
		expect(boundedIdSchema.safeParse("x".repeat(257)).success).toBe(false);
		expect(isId("x".repeat(257))).toBe(true);
	});

	it("keeps flow status aligned with storage and checks actual storage node terminal states", () => {
		const terminal = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
		for (const status of [
			...terminal, "pending", "ready", "queued", "starting", "running", "waiting_input", "waiting_interaction",
			"waiting_tool", "waiting_agent", "waiting_graph", "paused", "recovery", "completed", "SUCCEEDED", "succeeded ", "", "unknown",
		]) {
			expect(isTerminalFlowRunStatus(status)).toBe(storageIsTerminalFlowStatus(status));
			expect(isTerminalFlowRunStatus(status)).toBe(terminal.has(status));
			expect(storageIsTerminalNodeStatus(status)).toBe(terminal.has(status));
		}
	});

	it("orders JSON object keys with normalized array indexes first, as stableJson does", () => {
		const keys = ["b", "10", "a", "2", "01", "-1", "4294967294", "4294967295", "", "B", "0"];
		expect([...keys].sort(compareJsonObjectKeys)).toEqual([
			"0", "2", "10", "4294967294", "", "-1", "01", "4294967295", "B", "a", "b",
		]);
		expect(compareJsonObjectKeys("2", "2")).toBe(0);
		expect(compareJsonObjectKeys("x", "x")).toBe(0);
		const record = Object.fromEntries(keys.map((key) => [key, key]));
		expect(stableJson(record)).toBe(
			`{${[...keys].sort(compareJsonObjectKeys).map((key) => `${JSON.stringify(key)}:${JSON.stringify(key)}`).join(",")}}`,
		);
	});
});

describe("withoutClosingPeriod", () => {
	it("drops closing periods so a joined reason does not end in '..' or '.;'", async () => {
		const { withoutClosingPeriod } = await import("../../../../../core");
		const { UNSETTLED_TOOL_CALL_OTHER_TEXT } = await import("../../../../../prompts/toolPrompts");
		expect(withoutClosingPeriod("Context compaction returned no checkpoint text.")).toBe("Context compaction returned no checkpoint text");
		expect(withoutClosingPeriod("no period")).toBe("no period");
		expect(withoutClosingPeriod("ends.. ")).toBe("ends");
		expect(UNSETTLED_TOOL_CALL_OTHER_TEXT("Tool execution failed.")).toBe(
			"This call ended without a stored result: Tool execution failed. Its outcome is unknown. Check what it did before running it again.",
		);
	});
});
