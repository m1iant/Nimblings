import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseMarkdownIntoBlocks } from "streamdown";
import { describe, expect, it } from "vitest";
import { MessageContent } from "../../../../../webUI/components/messageMarkdown";
import { blockHeadingLevels, createHeadingTracker, openHeading } from "../../../../../webUI/components/markdownHeadingDepth";

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

type HtmlNode = { name: string; attributes: string; children: HtmlNode[] };

function parseHtml(html: string): HtmlNode {
	const root: HtmlNode = { name: "#root", attributes: "", children: [] };
	const open = [root];
	const tag = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/g;
	for (let match = tag.exec(html); match; match = tag.exec(html)) {
		const [, closing, name = "", attributes = ""] = match;
		if (closing) {
			open.pop();
			continue;
		}
		const node: HtmlNode = { name, attributes, children: [] };
		open.at(-1)?.children.push(node);
		if (!VOID_TAGS.has(name)) open.push(node);
	}
	return root;
}

function find(node: HtmlNode, test: (node: HtmlNode) => boolean): HtmlNode | undefined {
	if (test(node)) return node;
	for (const child of node.children) {
		const found = find(child, test);
		if (found) return found;
	}
	return undefined;
}

/** The rendered markdown's top-level blocks with their section depth, in order. */
function depths(html: string): string[] {
	const markdown = find(parseHtml(html), (node) => node.attributes.includes("message-markdown"));
	const blocks = (markdown?.children ?? []).flatMap((node) =>
		// A streaming block with its own direction is a display:contents wrapper.
		node.attributes.includes("display:contents") ? node.children : [node]);
	return blocks.map((node) => {
		const depthOf = (attributes: string) => /data-heading-depth="(\d)"/.exec(attributes)?.[1]
			?? /message-heading-depth-(\d)/.exec(attributes)?.[1] ?? "0";
		if (node.attributes.includes("source-code-viewer")) return `code:${depthOf(node.attributes)}`;
		const table = node.attributes.includes("table-wrapper") ? find(node, (child) => child.name === "table") : undefined;
		if (table) return `table:${depthOf(table.attributes)}`;
		return `${node.name}:${depthOf(node.attributes)}`;
	});
}

function render(text: string, streaming = false): string {
	return renderToStaticMarkup(createElement(MessageContent, { text, streaming }));
}

describe("markdown heading depth", () => {
	it("nests sections and lets every block follow its heading", () => {
		const html = render([
			"Intro",
			"# Title",
			"Under title",
			"## Section",
			"- one\n- two",
			"```ts\n# not a heading\nconst x = 1;\n```",
			"| a | b |\n| - | - |\n| 1 | 2 |",
			"### Sub",
			"> quoted",
			"## Next",
			"After",
		].join("\n\n"));
		expect(depths(html)).toEqual([
			"p:0", "h1:0", "p:1", "h2:1", "ul:2", "code:2", "table:2",
			"h3:2", "blockquote:3", "h2:1", "p:2",
		]);
	});

	it("nests a skipped level one step and caps deep sections at three", () => {
		expect(depths(render("# A\n\n### C\n\ntext\n\n#### D\n\n##### E\n\nx\n\n## B\n\ny"))).toEqual([
			"h1:0", "h3:1", "p:2", "h4:2", "h5:3", "p:3", "h2:1", "p:2",
		]);
		expect(depths(render("### Only\n\ntext"))).toEqual(["h3:0", "p:1"]);
		expect(openHeading([1, 3], 2)).toEqual([1, 2]);
	});

	it("keeps the depth across streaming blocks and through unfinished input", () => {
		const text = "## Plan\n\nFirst paragraph.\n\n### Step\n\n```py\n# comment\nprint(1)";
		const tracker = createHeadingTracker();
		const blocks = tracker.parse(text);
		expect(blocks).toEqual(parseMarkdownIntoBlocks(text));
		expect(tracker.startOf(blocks.length - 1)).toEqual([2, 3]);
		expect(tracker.startOf(blocks.findIndex((block) => block.startsWith("First")))).toEqual([2]);
		const streamed = depths(render(text, true));
		expect(streamed).toEqual(["h2:0", "p:1", "h3:1", "code:2"]);
		expect(depths(render("## Plan\n\nSome text\n\n### Ste", true))).toEqual(["h2:0", "p:1", "h3:1"]);
		expect(depths(render("Plain reply without headings.", true))).toEqual(["p:0"]);
	});

	it("leaves markdown without headings unmarked", () => {
		const html = render("One\n\n- a\n- b\n\n```\ncode\n```");
		expect(html).not.toContain("data-heading-depth");
		expect(html).not.toContain("message-heading-depth-");
	});

	it("keeps the same indentation when a streamed reply turns static", () => {
		for (const text of [
			"<h2>A</h2>\n\nB",
			"<div>\n\n## Inside\n\n</div>\n\nAfter",
			"# T\n\n<section><h3>raw</h3></section>\n\nbody\n\nSetext\n------\n\nunder setext",
			"## Plan\n\n- a\n- b\n\n```sh\n# c\n```\n\n| x |\n| - |\n| 1 |\n\n### More\n\n> q",
		]) {
			expect(depths(render(text, true)), text).toEqual(depths(render(text)));
		}
		// Raw HTML headings do not open sections in either mode.
		expect(depths(render("<h2>A</h2>\n\nB"))).toEqual(["h2:0", "p:0"]);
		expect(depths(render("<h2>A</h2>\n\nB", true))).toEqual(["h2:0", "p:0"]);
	});

	it("keeps only real depth values from raw HTML", () => {
		const html = render('<p data-heading-depth="9">x</p>\n\n<p data-heading-depth="2">y</p>');
		expect(html).not.toContain('data-heading-depth="9"');
	});

	it("lexes only the changed tail while a reply streams", () => {
		let lexed = 0;
		const tracker = createHeadingTracker((block) => {
			lexed += 1;
			return blockHeadingLevels(block);
		});
		const parts = Array.from({ length: 120 }, (_, index) => index % 40 === 0 ? `## Part ${index}` : `Paragraph ${index}.`);
		let text = "";
		for (const part of parts) {
			text += `${part}\n\n`;
			tracker.parse(text);
		}
		const firstPass = lexed;
		// Each step re-lexes the growing tail only, not every earlier block.
		expect(firstPass).toBeLessThan(parts.length * 4);
		for (let repeat = 0; repeat < 20; repeat += 1) tracker.parse(text);
		expect(lexed).toBe(firstPass);
		const blocks = tracker.parse(text);
		expect(tracker.startOf(blocks.length - 1)).toEqual([2]);
	});
});
