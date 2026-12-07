import { describe, expect, it } from "vitest";
import { isEmptySearchResult } from "../../../../../core/contracts/searchResult";

describe("Empty search result presentation", () => {
	it("requires an actual successful, complete zero result and preserves error/unknown distinction", () => {
		const zero = {ok: true, structured: {match_count: 0, truncated: false}};
		for (const tool of ["tool:search.grep", "tool:search.glob"]) {
			expect(isEmptySearchResult(tool, "success", zero)).toBe(true);
			expect(isEmptySearchResult(tool, "failure", zero)).toBe(false);
			expect(isEmptySearchResult(tool, "success", {...zero, ok: false})).toBe(false);
			expect(isEmptySearchResult(tool, "success", {ok: true, structured: {match_count: 0, truncated: true}})).toBe(false);
			expect(isEmptySearchResult(tool, "success", {ok: true, structured: {match_count: 2, returned_matches: []}})).toBe(false);
			expect(isEmptySearchResult(tool, "success", {ok: true})).toBe(false);
			expect(isEmptySearchResult(tool, undefined, zero)).toBe(false);
		}
		expect(isEmptySearchResult("tool:file.read", "success", zero)).toBe(false);
		expect(isEmptySearchResult("tool:web.search", "success", zero)).toBe(false);
	});
	it("requires Shell's explicit classification and accepts the durable ToolResult envelope", () => {
		const result = {ok: true, structured: {match_count: 0, exit_code: 1}};
		expect(isEmptySearchResult("tool:shell.exec", "success", result)).toBe(false);
		const classified = {...result, structured: {...result.structured, search_outcome: "empty"}};
		expect(isEmptySearchResult("tool:shell.exec", "success", classified)).toBe(true);
		expect(isEmptySearchResult("tool:shell.exec", "success", {ok: true, payload_kind: "tool_result", payload: classified})).toBe(true);
	});
});
