import { describe, expect, it } from "vitest";
import {
	hostedSearchActivitySchema,
	mergeHostedSearchActivity,
	normalizeHostedSearchActivity,
} from "../../../../../core";

describe("hosted search provider facts", () => {
	it("keeps missing sources distinct from a supplied empty array and merges partial updates", () => {
		const first = normalizeHostedSearchActivity({
			provider_tool_call_id: "ws_1",
			tool_id: "tool:web.search",
			status: "searching",
			action: { query: "real query" },
		});
		const last = normalizeHostedSearchActivity({
			provider_tool_call_id: "ws_1",
			tool_id: "tool:web.search",
			status: "completed",
			action: { sources: [] },
		});
		if (!first || !last) throw new Error("Expected valid provider facts");
		expect(first.action).not.toHaveProperty("sources");
		expect(mergeHostedSearchActivity(first, last)).toMatchObject({
			status: "completed",
			action: { query: "real query", sources: [] },
		});
		expect(() =>
			mergeHostedSearchActivity(first, {
				...last,
				provider_tool_call_id: "another",
			}),
		).toThrow("identity mismatch");
	});
	it("bounds provider strings and lists with explicit omissions and rejects unsafe source URLs", () => {
		const activity = normalizeHostedSearchActivity({
			provider_tool_call_id: "ws_1",
			tool_id: "tool:web.search",
			action: {
				query: "q".repeat(2050),
				queries: Array.from({ length: 22 }, (_, index) => `query ${index}`),
				sources: [
					{ url: "javascript:alert(1)" },
					{ url: "https://user:password@example.com/" },
					...Array.from({ length: 102 }, (_, index) => ({
						url: `https://example.com/${index}`,
					})),
				],
				private_payload: "not a public field",
			},
		});
		expect(activity?.action?.query).toHaveLength(2048);
		expect(activity?.action?.queries).toHaveLength(20);
		expect(activity?.action?.sources).toHaveLength(100);
		expect(activity?.omitted).toEqual({
			text_chars: 2,
			queries: 2,
			sources: 4,
		});
		expect(activity?.action).not.toHaveProperty("private_payload");
		expect(hostedSearchActivitySchema.parse(activity)).toEqual(activity);
		expect(normalizeHostedSearchActivity(activity)).toEqual(activity);
	});
	it("does not invent or truncate identities or reinterpret another hosted tool", () => {
		for (const value of [
			{ tool_id: "tool:web.search" },
			{ tool_id: "another", provider_tool_call_id: "ws_1" },
			{ tool_id: "tool:web.search", provider_tool_call_id: "a".repeat(2049) },
		])
			expect(normalizeHostedSearchActivity(value)).toBeUndefined();
	});
});
