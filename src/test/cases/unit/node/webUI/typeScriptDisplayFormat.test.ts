import { beforeEach, describe, expect, it } from "vitest";
import {
	AUTO_FORMAT_MAX_CHARS,
	clearTypeScriptFormatCacheForTests,
	exceedsTypeScriptFormatBudget,
	formatTypeScriptCore,
	formatTypeScriptForDisplay,
} from "../../../../../webUI/components/typeScriptDisplayFormat";

describe("typeScriptDisplayFormat", () => {
	beforeEach(() => {
		clearTypeScriptFormatCacheForTests();
	});

	it("formats one-line TypeScriptNode bodies with top-level await and return", async () => {
		const raw = 'const items=await ctx.read("a");if(items.length>0){return {ok:true,count:items.length};}return {ok:false};';
		const result = await formatTypeScriptCore(raw, "typescript-body");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.code).toBe(
			[
				'const items = await ctx.read("a");',
				"if (items.length > 0) {",
				"  return { ok: true, count: items.length };",
				"}",
				"return { ok: false };",
			].join("\n"),
		);
		// Idempotent on second pass.
		const second = await formatTypeScriptCore(result.code, "typescript-body");
		expect(second).toEqual(result);
	});

	it("preserves exact 2-space indentation inside multiline template literals", async () => {
		const raw = "const msg = `line1\n  two spaces\n    four spaces\nline4`;return msg;";
		const result = await formatTypeScriptCore(raw, "typescript-body");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.code).toContain("`line1\n  two spaces\n    four spaces\nline4`");
		expect(result.code).toContain("\nreturn msg;");
	});

	it("preserves template interpolations, comments, and regex literals", async () => {
		const raw = [
			"// leading comment",
			"const re = /^foo\\s+bar$/gi;",
			"/* block\n  comment */",
			"const text = `head ${re.test('foo bar') ? 'yes' : 'no'}\n  kept`;",
			"return text;",
		].join("\n");
		const result = await formatTypeScriptCore(raw, "typescript-body");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.code).toContain("// leading comment");
		expect(result.code).toContain("/* block\n  comment */");
		expect(result.code).toContain("const re = /^foo\\s+bar$/gi;");
		expect(result.code).toContain("\n  kept`;");
	});

	it("rejects body escape attempts with unmatched closing braces", async () => {
		const escapeAttempt = "return 1; } function injected() { return 2;";
		const result = await formatTypeScriptCore(escapeAttempt, "typescript-body");
		expect(result).toEqual({ ok: false, reason: "invalid" });
	});

	it("falls back cleanly on syntax errors", async () => {
		const broken = "const x = { a: 1,";
		const result = await formatTypeScriptCore(broken, "typescript-body");
		expect(result).toEqual({ ok: false, reason: "invalid" });
	});

	it("enforces auto and manual size budgets", async () => {
		const huge = `const s = "${"a".repeat(AUTO_FORMAT_MAX_CHARS + 10)}"; return s;`;
		expect(exceedsTypeScriptFormatBudget(huge, "auto")).toBe(true);
		expect(exceedsTypeScriptFormatBudget(huge, "manual")).toBe(false);
		expect(await formatTypeScriptForDisplay(huge, "typescript-body", "auto")).toEqual({
			ok: false,
			reason: "too_large",
		});
	});

	it("formats standalone TypeScript module sources", async () => {
		const raw = "export const add=(a:number,b:number):number=>{return a+b;};";
		const result = await formatTypeScriptCore(raw, "typescript-source");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.code).toBe("export const add = (a: number, b: number): number => {\n  return a + b;\n};");
	});

	it("preserves quoted object keys without falsely rejecting formatting", async () => {
		const result = await formatTypeScriptCore('return {"ok":true,"items":[1,2]};', "typescript-body");
		expect(result).toEqual({
			ok: true,
			code: 'return { "ok": true, "items": [1, 2] };',
		});
	});

	it("preserves escaped multiline string literal continuations (LF and CRLF)", async () => {
		const lf = 'return "a\\\n  b";';
		const lfResult = await formatTypeScriptCore(lf, "typescript-body");
		expect(lfResult.ok).toBe(true);
		if (lfResult.ok) {
			expect(lfResult.code).toBe('return "a\\\n  b";');
		}
		const crlf = 'return "a\\\r\n  b";';
		const crlfResult = await formatTypeScriptCore(crlf, "typescript-body");
		expect(crlfResult.ok).toBe(true);
		if (crlfResult.ok) {
			expect(crlfResult.code).toContain("  b");
		}
	});

	it("drains all queued requests via direct fallback if Worker construction throws", async () => {
		const originalWorker = globalThis.Worker;
		globalThis.Worker = class ThrowingWorker {
			constructor() {
				throw new Error("worker unavailable");
			}
		} as unknown as typeof Worker;
		try {
			const results = await Promise.all([
				formatTypeScriptForDisplay("return {a:1};", "typescript-body"),
				formatTypeScriptForDisplay("return {b:2};", "typescript-body"),
				formatTypeScriptForDisplay("return {c:3};", "typescript-body"),
			]);
			expect(results).toEqual([
				{ ok: true, code: "return { a: 1 };" },
				{ ok: true, code: "return { b: 2 };" },
				{ ok: true, code: "return { c: 3 };" },
			]);
		} finally {
			globalThis.Worker = originalWorker;
		}
	});
});
