import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SearchMatchedText, SearchResultList } from "../../../../../webUI/components/searchResultList";
import { ToolDropdownBudget } from "../../../../../webUI/operations/toolDropdownBudget";

describe("SearchResultList", () => {
	it("renders every exact multi-match span and escapes surrounding text", () => {
		const html = renderToStaticMarkup(
			createElement(SearchMatchedText, {
				text: "α needle <tag> needle ω",
				spans: [
					{ start: 2, end: 8, text: "needle" },
					{ start: 15, end: 21, text: "needle" },
				],
			}),
		);
		expect(html.match(/<mark/g)).toHaveLength(2);
		expect(html).toContain("α ");
		expect(html).toContain("&lt;tag&gt;");
	});

	it("retains an early match whose span remains inside the visible prefix", () => {
		const sourceText = `needle ${"x".repeat(2_100)} later`;
		const html = renderToStaticMarkup(
			createElement(SearchResultList, {
				budget: new ToolDropdownBudget(),
				records: [
					{
						ordinal: 0,
						path: "unicode.ts",
						line: 7,
						column: 1,
						text: sourceText,
						text_truncated: false,
						match_spans: [
							{ start: 0, end: 6, text: "needle" },
							{
								start: sourceText.length - 5,
								end: sourceText.length,
								text: "later",
							},
						],
					},
				],
			}),
		);
		expect(html.match(/<mark/g)).toHaveLength(1);
		expect(html).toContain("needle</mark>");
		expect(html).toContain("Dropdown preview bounded");
	});

	it("falls back to unmarked text when any source span is malformed", () => {
		const html = renderToStaticMarkup(
			createElement(SearchMatchedText, {
				text: "needle",
				spans: [{ start: 0, end: 6, text: "wrong" }],
			}),
		);
		expect(html).toBe("needle");
	});

	it("renders Glob paths without match highlighting and emits one omission authority", () => {
		const html = renderToStaticMarkup(
			createElement(SearchResultList, {
				budget: new ToolDropdownBudget(),
				records: [
					{ ordinal: 0, path: "src/one.ts" },
					{ ordinal: 1, path: "src/two.ts" },
				],
				toolTruncated: true,
			}),
		);
		expect(html).toContain(
			'<code class="search-result-location">src/one.ts</code>',
		);
		expect(html).not.toContain("<mark");
		expect(html.match(/data-testid="dropdown-omission-note"/g)).toHaveLength(1);
	});

	const groupedRecords = [
		{ ordinal: 0, path: "src/a.ts", line: 3, column: 5, text: "let needle = 1;", match_spans: [{ start: 4, end: 10, text: "needle" }] },
		{ ordinal: 1, path: "src/a.ts", line: 9, text: "needle()", match_spans: [{ start: 0, end: 6, text: "needle" }] },
		{ ordinal: 2, path: "src/b.ts", line: 1, text: "no span here" },
		{ ordinal: 3, path: "src/a.ts", line: 20, text: "needle again", match_spans: [{ start: 0, end: 6, text: "needle" }] },
	];

	it("keeps the Classic \"path:line — text\" list unchanged", () => {
		const html = renderToStaticMarkup(
			createElement(SearchResultList, {
				budget: new ToolDropdownBudget(),
				records: groupedRecords.slice(0, 1),
			}),
		);
		expect(html).toBe(
			'<ul class="search-result-list"><li data-testid="search-result-record"><code class="search-result-location">src/a.ts:3:5</code><span class="search-result-separator" aria-hidden="true">— </span><code class="search-result-text">let <mark class="search-match">needle</mark> = 1;</code></li></ul>',
		);
	});

	it("groups consecutive Grep rows by file with a line-number column in Notebook", () => {
		const html = renderToStaticMarkup(
			createElement(SearchResultList, {
				budget: new ToolDropdownBudget(),
				records: groupedRecords,
				theme: "notebook",
			}),
		);
		expect(html.match(/data-testid="search-result-group"/g)).toHaveLength(3);
		expect(html.match(/data-testid="search-result-record"/g)).toHaveLength(4);
		expect(html.match(/<code class="search-result-file">src\/a.ts<\/code>/g)).toHaveLength(2);
		expect(html).toContain('<code class="search-result-line-number" title="src/a.ts:3:5">3</code>');
		expect(html).toContain('<code class="search-result-text">let <mark class="search-match">needle</mark> = 1;</code>');
		expect(html).toContain('<code class="search-result-text">no span here</code>');
		expect(html.match(/<mark/g)).toHaveLength(3);
		expect(html).not.toContain("search-result-location");
		expect(html).not.toContain("search-result-separator");
		expect(html.indexOf("src/b.ts")).toBeLessThan(html.lastIndexOf("</mark> again"));
	});

	it("keeps Glob paths one per line in Notebook", () => {
		const html = renderToStaticMarkup(
			createElement(SearchResultList, {
				records: [
					{ ordinal: 0, path: "src/one.ts" },
					{ ordinal: 1, path: "src/two.ts" },
				],
				theme: "notebook",
			}),
		);
		expect(html).toBe(
			'<div class="search-result-groups"><ul class="search-result-list search-result-paths"><li data-testid="search-result-record"><code class="search-result-location">src/one.ts</code></li><li data-testid="search-result-record"><code class="search-result-location">src/two.ts</code></li></ul></div>',
		);
	});
});
