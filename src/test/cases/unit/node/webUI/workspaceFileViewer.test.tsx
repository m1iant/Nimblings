import { WorkspaceImageViewer, imageZoom, imageScroll, toggleImageZoom } from "../../../../../webUI/components/workspaceImageViewer";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	isBareWorkspaceFileReference,
	parseWorkspaceFileReference,
	shouldOpenWorkspaceFileNatively,
	workspaceFileHref,
} from "../../../../../webUI/components/markdownWorkspaceFileReferences";
import { MessageContent } from "../../../../../webUI/components/messageMarkdown";
import {
	parseWorkspaceFileViewerLocation,
	WorkspaceFileViewerPage,
} from "../../../../../webUI/components/workspaceFileViewer";

describe("hybrid workspace file links and viewer", () => {
	it("routes chat file URLs to Files location (/ui?files=1&file=...) and fullscreen formats with &fullscreen=1", () => {
		expect(shouldOpenWorkspaceFileNatively("report/index.html")).toBe(true);
		expect(shouldOpenWorkspaceFileNatively("docs/brochure.pdf")).toBe(true);
		expect(shouldOpenWorkspaceFileNatively("sample-project/assets/diagram-1.svg")).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("media/clip.mp4")).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("report/index.html", 12)).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("docs/brief.md")).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("data/results.json")).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("src/foo.ts")).toBe(false);

		expect(workspaceFileHref("sample-project/assets/diagram-1.svg")).toBe(
			"/ui?files=1&file=sample-project%2Fassets%2Fdiagram-1.svg",
		);
		expect(workspaceFileHref("media/clip.mp4")).toBe(
			"/ui?files=1&file=media%2Fclip.mp4",
		);
		expect(workspaceFileHref("report/index.html")).toBe(
			"/ui?files=1&file=report%2Findex.html&fullscreen=1",
		);
		expect(workspaceFileHref("docs/brochure.pdf")).toBe(
			"/ui?files=1&file=docs%2Fbrochure.pdf&fullscreen=1",
		);
		expect(workspaceFileHref("report/index.html", undefined, { explorer: true })).toBe(
			"/ui?files=1&file=report%2Findex.html",
		);
		expect(workspaceFileHref("sample-project/assets/diagram-1.svg", 12)).toBe(
			"/ui?files=1&file=sample-project%2Fassets%2Fdiagram-1.svg&line=12",
		);
		expect(workspaceFileHref("src/foo.ts", 13)).toBe("/ui?files=1&file=src%2Ffoo.ts&line=13");

		expect(isBareWorkspaceFileReference(".nimblings/work/case-1/brief.md")).toBe(false);
		expect(isBareWorkspaceFileReference("nested/.NIMBLINGS/project.json")).toBe(false);
		expect(isBareWorkspaceFileReference(".env.local")).toBe(false);
		expect(isBareWorkspaceFileReference(".git/config")).toBe(false);
		expect(isBareWorkspaceFileReference(".nimblings/sessions/session_1.sqlite")).toBe(false);
	});

	it("renders Captain table Markdown links pointing to Files location with hover titles", () => {
		const html = renderToStaticMarkup(
			createElement(MessageContent, {
				text: [
					"| Plan | Diagram | Report | Notes | Source |",
					"|---|---|---|---|---|",
					"| ① | [View diagram 1](sample-project/assets/diagram-1.svg) | [Report](reports/demo.html) | [Brief](reports/brief.md) | [Function](src/foo.ts#L13) |",
				].join("\n"),
			}),
		);
		expect(html).toContain('href="/ui?files=1&amp;file=sample-project%2Fassets%2Fdiagram-1.svg"');
		expect(html).toContain('title="sample-project/assets/diagram-1.svg"');
		expect(html).toContain('href="/ui?files=1&amp;file=reports%2Fdemo.html&amp;fullscreen=1"');
		expect(html).toContain('href="/ui?files=1&amp;file=reports%2Fbrief.md"');
		expect(html).toContain('href="/ui?files=1&amp;file=src%2Ffoo.ts&amp;line=13"');
		expect(html).toContain('title="src/foo.ts#L13"');
		expect(html).not.toContain("[blocked]");
	});

	it("resolves relative links and images inside Markdown files against baseDir without allowing root escape", () => {
		expect(parseWorkspaceFileReference("./sibling.md", "docs/guides")).toEqual({
			path: "docs/guides/sibling.md",
		});
		expect(parseWorkspaceFileReference("../diagram-1.svg", "examples/case-1")).toEqual({
			path: "examples/diagram-1.svg",
		});
		expect(parseWorkspaceFileReference("../../../etc/passwd.txt", "docs")).toBeUndefined();

		const html = renderToStaticMarkup(
			createElement(MessageContent, {
				text: "[View diagram 1](../diagram-1.svg) and ![Preview](chart.png)",
				baseDir: "examples/case-1",
			}),
		);
		expect(html).toContain('href="/ui?files=1&amp;file=examples%2Fdiagram-1.svg"');
		expect(html).toContain('src="/workspace/files/examples/case-1/chart.png"');
	});

	it("parses ?file= and &line= location query parameters", () => {
		expect(parseWorkspaceFileViewerLocation("?session=session_1")).toBeUndefined();
		expect(parseWorkspaceFileViewerLocation("?file=docs%2Fbrief.md")).toEqual({
			path: "docs/brief.md",
		});
		expect(parseWorkspaceFileViewerLocation("?file=src%2Ffoo.ts&line=13")).toEqual({
			path: "src/foo.ts",
			line: 13,
		});
		expect(parseWorkspaceFileViewerLocation("?file=src%2Ffoo.ts&line=0")).toEqual({
			path: "src/foo.ts",
		});
	});

	it("renders formatted Markdown by default and Source code with line highlight when line is specified", () => {
		const md = "# Plan 1\n\n| Field | Value |\n|---|---|\n| Project | Sample Project |\n";
		const renderedHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "docs/brief.md",
				initialState: {
					status: "text",
					content: md,
					sizeBytes: md.length,
					contentType: "text/markdown; charset=utf-8",
				},
			}),
		);
		expect(renderedHtml).toContain('data-streamdown="heading-1"');
		expect(renderedHtml).toContain(">Plan 1</h1>");
		expect(renderedHtml).toContain("<table");
		expect(renderedHtml).toContain("Source");
		expect(renderedHtml).toContain('href="/workspace/files/docs/brief.md"');
		expect(renderedHtml).toContain('href="/workspace/files/docs/brief.md?download=1"');

		const sourceLineHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "docs/brief.md",
				line: 3,
				initialState: {
					status: "text",
					content: md,
					sizeBytes: md.length,
					contentType: "text/markdown; charset=utf-8",
				},
			}),
		);
		expect(sourceLineHtml).toContain("Rendered");
		expect(sourceLineHtml).toContain('data-line-number="3"');
		expect(sourceLineHtml).toContain('data-highlighted="true"');
	});

	it("renders JSON as an interactive tree by default and switches to highlighted source when line is given", () => {
		const sampleJson = JSON.stringify({ suite: "Unit tests", passed: 4 }, null, 2);
		const treeHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "data/results.json",
				initialState: {
					status: "text",
					content: sampleJson,
					sizeBytes: sampleJson.length,
					contentType: "application/json; charset=utf-8",
				},
			}),
		);
		expect(treeHtml).toContain("View source");
		expect(treeHtml).toContain("Unit tests");

		const lineHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "data/results.json",
				line: 2,
				initialState: {
					status: "text",
					content: sampleJson,
					sizeBytes: sampleJson.length,
					contentType: "application/json; charset=utf-8",
				},
			}),
		);
		expect(lineHtml).toContain("View tree");
		expect(lineHtml).toContain('data-line-number="2"');
		expect(lineHtml).toContain('data-highlighted="true"');
	});

	it("renders code files with line highlighting and invalid/error states cleanly", () => {
		const tsCode = "export const a = 1;\nexport const b = 2;\nexport const c = 3;";
		const codeHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "src/foo.ts",
				line: 2,
				initialState: {
					status: "text",
					content: tsCode,
					sizeBytes: tsCode.length,
					contentType: "text/plain; charset=utf-8",
				},
			}),
		);
		expect(codeHtml).toContain('data-language="typescript"');
		expect(codeHtml).toContain('data-line-number="2"');
		expect(codeHtml).toContain('data-highlighted="true"');
		expect(codeHtml).toContain("L2");

		const invalidHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, { path: "../etc/passwd.txt" }),
		);
		expect(invalidHtml).toContain("Invalid workspace file path");
		expect(invalidHtml).not.toContain("Open raw");
	});

	it("offers Rendered/Source toggle for non-empty SVG files and falls back to Source for line links or empty SVG", () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">\n  <circle cx="32" cy="32" r="24" />\n</svg>';
		const renderedHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "assets/icon.svg",
				accessMode: "explorer",
				initialState: { status: "text", content: svg, sizeBytes: svg.length, contentType: "text/plain; charset=utf-8" },
			}),
		);
		expect(renderedHtml).toContain("<span>Source</span>");

		const lineHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "assets/icon.svg",
				line: 2,
				accessMode: "explorer",
				initialState: { status: "text", content: svg, sizeBytes: svg.length, contentType: "text/plain; charset=utf-8" },
			}),
		);
		expect(lineHtml).toContain("<span>Rendered</span>");
		expect(lineHtml).toContain('data-line-number="2"');
		expect(lineHtml).toContain('data-highlighted="true"');

		const emptyHtml = renderToStaticMarkup(
			createElement(WorkspaceFileViewerPage, {
				path: "assets/empty.svg",
				accessMode: "explorer",
				initialState: { status: "text", content: "   ", sizeBytes: 3, contentType: "text/plain; charset=utf-8" },
			}),
		);
		expect(emptyHtml).not.toContain("<span>Source</span>");
		expect(emptyHtml).not.toContain("<span>Rendered</span>");
	});

	it("keeps Markdown links inside Explorer (?files=1) and never routes HTML/SVG to /workspace/files", () => {
		const html = renderToStaticMarkup(
			createElement(MessageContent, {
				text: "[Report](../report.html) and [Code](src/foo.ts#L5)",
				baseDir: "docs",
				explorer: true,
			}),
		);
		expect(html).toContain('href="/ui?files=1&amp;file=report.html"');
		expect(html).toContain('href="/ui?files=1&amp;file=docs%2Fsrc%2Ffoo.ts&amp;line=5"');
		expect(html).not.toContain("/workspace/files/");
	});
});

it("starts at fit and bounds numeric zoom around the selected pixel", () => {
	const html = renderToStaticMarkup(<WorkspaceImageViewer src="blob:preview" alt="icon.png" />);
	expect(html).toContain('aria-label="Reset zoom" title="Reset to Fit">Fit');
	expect(html).toContain('draggable="false"');
	expect(html).toContain('aria-pressed="false">100%');
	expect(imageZoom(0.01)).toBe(0.1);
	expect(imageZoom(10)).toBe(8);
	expect(imageZoom(1.002)).toBe(1);
	expect(toggleImageZoom("fit", false)).toBe(1);
	expect(toggleImageZoom("fit", true)).toBe(2);
	expect(toggleImageZoom(2, true)).toBe("fit");
	expect(imageScroll(50, -100, 2)).toBe(250);
});

it("displays decoded image dimensions while keeping a small image at fit", () => {
	let step = 0;
	function Preview() {
		const viewer = WorkspaceImageViewer({ src: "blob:preview", alt: "icon.png" });
		const [tools, viewport] = viewer.props.children;
		const img = viewport.props.children;
		if (step++ === 0) {
			img.props.onLoad({ currentTarget: { naturalWidth: 32, naturalHeight: 24, clientWidth: 16 } });
		} else {
			expect(tools.props.children[1].props.children).toBe("50%");
			expect(img.props.style).toEqual({ maxWidth: "100%", maxHeight: "100%" });
		}
		return viewer;
	}
	expect(renderToStaticMarkup(<Preview />)).toContain("32 × 24");
});
