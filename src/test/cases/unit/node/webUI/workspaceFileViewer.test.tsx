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
	it("routes browser-native formats to /workspace/files and text/code/line refs to /ui?file=", () => {
		expect(shouldOpenWorkspaceFileNatively("sample-project/assets/diagram-1.svg")).toBe(true);
		expect(shouldOpenWorkspaceFileNatively("report/index.html")).toBe(true);
		expect(shouldOpenWorkspaceFileNatively("docs/brochure.pdf")).toBe(true);
		expect(shouldOpenWorkspaceFileNatively("media/clip.mp4")).toBe(true);
		expect(shouldOpenWorkspaceFileNatively("sample-project/assets/diagram-1.svg", 12)).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("docs/brief.md")).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("data/results.json")).toBe(false);
		expect(shouldOpenWorkspaceFileNatively("src/foo.ts")).toBe(false);

		expect(workspaceFileHref("sample-project/assets/diagram-1.svg")).toBe(
			"/workspace/files/sample-project/assets/diagram-1.svg",
		);
		expect(workspaceFileHref("sample-project/assets/diagram-1.svg", 12)).toBe(
			"/ui?file=sample-project%2Fassets%2Fdiagram-1.svg&line=12",
		);
		expect(workspaceFileHref("src/foo.ts", 13)).toBe("/ui?file=src%2Ffoo.ts&line=13");

		expect(isBareWorkspaceFileReference(".nimblings/work/case-1/brief.md")).toBe(false);
		expect(isBareWorkspaceFileReference("nested/.NIMBLINGS/project.json")).toBe(false);
		expect(isBareWorkspaceFileReference(".env.local")).toBe(false);
		expect(isBareWorkspaceFileReference(".git/config")).toBe(false);
		expect(isBareWorkspaceFileReference(".nimblings/sessions/session_1.sqlite")).toBe(false);
	});

	it("renders Captain table Markdown links with hybrid routing and preserves hover titles", () => {
		const html = renderToStaticMarkup(
			createElement(MessageContent, {
				text: [
					"| Plan | Diagram | Notes | Source |",
					"|---|---|---|---|",
					"| ① | [View diagram 1](sample-project/assets/diagram-1.svg) | [Brief](reports/brief.md) | [Function](src/foo.ts#L13) |",
				].join("\n"),
			}),
		);
		expect(html).toContain('href="/workspace/files/sample-project/assets/diagram-1.svg"');
		expect(html).toContain('title="sample-project/assets/diagram-1.svg"');
		expect(html).toContain('href="/ui?file=reports%2Fbrief.md"');
		expect(html).toContain('href="/ui?file=src%2Ffoo.ts&amp;line=13"');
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
		expect(html).toContain('href="/workspace/files/examples/diagram-1.svg"');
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
});
