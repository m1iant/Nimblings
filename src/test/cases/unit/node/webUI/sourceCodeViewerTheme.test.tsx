import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../../../webUI/components/messageCodeHighlighter", () => ({
	highlightMessageCode: () => null,
	plainMessageCode: () => ({
		bg: "#ffffff;--shiki-dark-bg:#0d1117",
		fg: "#24292f;--shiki-dark:#e6edf3",
		tokens: [
			[
				{
					content: "const",
					htmlAttrs: {},
					htmlStyle: {
						color: "#cf222e",
						"--shiki-dark": "#ff7b72",
						fontStyle: "italic",
					},
					offset: 0,
				},
				{
					content: ' answer = "light";',
					htmlAttrs: {},
					htmlStyle: {
						color: "#24292f",
						"--shiki-dark": "#e6edf3",
					},
					offset: 5,
				},
			],
			[
				{
					content: "return answer;",
					htmlAttrs: {},
					htmlStyle: {
						color: "#8250df",
						"--shiki-dark": "#d2a8ff",
						backgroundColor: "#fff8c5",
						"--shiki-dark-bg": "#4d2d00",
					},
					offset: 24,
				},
			],
		],
	}),
}));

import { SourceCodeViewer } from "../../../../../webUI/components/sourceCodeViewer";

describe("SourceCodeViewer themes", () => {
	it("defaults deterministic source surfaces to light Shiki variables", () => {
		const source = 'const answer = "light";\nreturn answer;';
		const html = renderToStaticMarkup(
			createElement(SourceCodeViewer, {
				code: source,
				language: "typescript",
			}),
		);

		expect(html).toContain("source-code-viewer-light");
		expect(html).toContain('data-source-code-theme="light"');
		expect(html).toContain('style="--sdm-bg:#ffffff;--sdm-fg:#24292f"');
		expect(html).toContain("--sdm-c:#cf222e");
		expect(html).toContain("--sdm-tbg:#fff8c5");
		expect(html).not.toContain("--shiki-dark");
		expect(html).toContain("font-style:italic");
		expect(html).toContain("const");
		expect(html).toContain("return answer;");
		expect(html).toContain('aria-label="Wrap code lines"');
		expect(html).toContain('aria-label="Open code fullscreen"');
		expect(html).toContain('data-streamdown="code-block-copy-button"');
	});

	it("does not expose a dark source-surface path", () => {
		const html = renderToStaticMarkup(
			createElement(SourceCodeViewer, {
				code: "return answer;",
				language: "typescript",
			}),
		);

		expect(html).not.toContain("source-code-viewer-dark");
		expect(html).not.toContain('data-source-code-theme="dark"');
		expect(html).toContain("source-code-viewer-light");
	});

	it("selects light foreground, background, header, and control colors only for light viewers", () => {
		const styles = readFileSync(
			new URL("../../../../../webUI/styles/base/09-markdown.css", import.meta.url),
			"utf8",
		);

		expect(styles).toMatch(
			/\.source-code-viewer-light \[data-streamdown="code-block-body"\] \{\s*background: #fff;\s*color: #24292f;/,
		);
		expect(styles).toContain(
			'.source-code-viewer-light [data-streamdown="code-block-header"]',
		);
		expect(styles).toContain(
			'.source-code-viewer-light [data-streamdown="code-block-copy-button"]',
		);
		expect(styles).toContain("color: var(--sdm-c, inherit);");
		expect(styles).not.toContain("color: var(--shiki-dark");
		expect(styles).toContain(
			".code-fullscreen-dialog.message-content.source-code-viewer-light",
		);
	});

	it("gives immutable source metadata a scoped responsive and bounded layout", () => {
		// The desktop rules (15-graph-page) and the 760px breakpoint (18-responsive) sit in different slices of the old styles.css; read the slices between them in order.
		const styles = ["15-graph-page.css", "16-graph-node.css", "17-teammates.css", "18-responsive.css"]
			.map((file) => readFileSync(new URL(`../../../../../webUI/styles/base/${file}`, import.meta.url), "utf8"))
			.join("");

		expect(styles).toMatch(
			/\.typescript-source-page \.operation-meta-grid \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);\s*gap: 10px;/,
		);
		expect(styles).toMatch(
			/\.typescript-source-page \.operation-meta-grid > div \{[^}]*grid-template-columns: minmax\(108px, max-content\) minmax\(0, 1fr\);[^}]*gap: 8px;/,
		);
		expect(styles).toMatch(
			/\.typescript-source-page \.operation-meta-grid strong \{[^}]*max-height: 7\.5em;[^}]*overflow: auto;[^}]*overflow-wrap: anywhere;[^}]*white-space: pre-wrap;/,
		);
		expect(styles).toMatch(
			/@media \(max-width: 760px\) \{[\s\S]*\.typescript-source-page \.operation-meta-grid,[\s\S]*\.typescript-source-page \.operation-meta-grid > div \{\s*grid-template-columns: minmax\(0, 1fr\);/,
		);
	});
});
