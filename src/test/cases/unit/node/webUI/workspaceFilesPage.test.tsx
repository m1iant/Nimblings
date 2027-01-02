import { topLevelPaths } from "../../../../../core/util/workspacePaths";
import { pasteEntries, readClipboard, visibleRange, withoutDescendants } from "../../../../../webUI/files/workspaceBatch";
import { WorkspaceActionDialog, WorkspaceContextMenu } from "../../../../../webUI/files/workspaceContextMenu";
import { SearchResults, WorkspaceSearch } from "../../../../../webUI/files/workspaceSearch";
import { readFileSync } from "node:fs";
import { useWorkspaceEdit } from "../../../../../webUI/files/useWorkspaceEdit";
import { createElement, useEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { workspaceFileLanguage } from "../../../../../webUI/components/markdownWorkspaceFileReferences";
import { highlightMessageCode, type HighlightResult } from "../../../../../webUI/components/messageCodeHighlighter";
import { OpenWorkspaceFilesLink } from "../../../../../webUI/components/openWorkspaceFilesLink";
import { WorkspaceFileViewerPage } from "../../../../../webUI/components/workspaceFileViewer";
import { copyExplorerPath, deleteExplorerPath, moveExplorerPath, createFolder, downloadFile, fileHref, headFileVersion, saveExplorerFile, listDirectory, searchFiles, searchText } from "../../../../../webUI/files/explorerClient";
import { loadPreview, previewMode, textLimit } from "../../../../../webUI/files/filePreview";
import { DRAFT_STORAGE_LIMIT_BYTES, readDraft, writeDraft } from "../../../../../webUI/files/textFormat";
import { internalMove, treeShortcut, WorkspaceRoot, WorkspaceTree, WorkspaceTreeRow } from "../../../../../webUI/files/workspaceTree";
import type { UploadTask } from "../../../../../webUI/files/uploadQueue";
import WorkspaceFilesPage, { ChatLink, filesLocation, PreviewBoundary } from "../../../../../webUI/files/workspaceFilesPage";

// Capture browser effects for the SSR event-handler tests.
vi.mock("react", async importOriginal => {
	const react = await importOriginal<typeof import("react")>();
	return { ...react, useEffect: vi.fn(react.useEffect), useEffectEvent: (fn: unknown) => fn };
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("maps special names before extensions", () => {
	expect(workspaceFileLanguage("foo.constructor")).toBe("");
	expect(workspaceFileLanguage("foo.toString")).toBe("");
	expect(workspaceFileLanguage("foo.__proto__")).toBe("");
	for (const [path, language] of Object.entries({
		"src/Makefile": "makefile", Dockerfile: "dockerfile", "Dockerfile.test.js": "dockerfile",
		".env": "dotenv", ".env.local": "dotenv", ".bashrc": "bash", ".zshrc": "bash",
		"CMakeLists.txt": "cmake", "Cargo.lock": "toml", "bun.lock": "jsonc", ".git/config": "ini",
		"src/index.ts": "typescript", LICENSE: "", "bun.lockb": "",
	})) expect(workspaceFileLanguage(path)).toBe(language);
});

it("round-trips literal Explorer names without changing reference links", () => {
	const path = " docs/café #?%+ ";
	expect(filesLocation("?files=1")).toEqual({ explorer: true, activeFile: undefined });
	expect(filesLocation(new URL(fileHref(path, 7), "http://localhost").search)).toEqual({ explorer: true, activeFile: { path, line: 7 } });
	expect(filesLocation("?file=index.ts&line=4")).toEqual({ explorer: false, activeFile: { path: "index.ts", line: 4 } });
});

it("enforces all three budgets before mounting Markdown, JSON or token rows", () => {
	expect(previewMode("x".repeat(10000), 300 * 1024)).toBe("normal");
	expect(previewMode("x".repeat(10001), 10001)).toBe("lightweight");
	expect(previewMode("x", 300 * 1024 + 1)).toBe("lightweight");
	expect(previewMode("\n".repeat(4999), 4999)).toBe("normal");
	expect(previewMode("\n".repeat(19999), 19999)).toBe("lightweight");
	expect(previewMode("x", textLimit + 1)).toBe("large-text");
	for (const [path, content, mode] of [
		["a.md", "# Header\n".repeat(5001), "lightweight"],
		["a.json", JSON.stringify({ name: "x".repeat(20001) }), "large-text"],
		["a.ts", "a\n".repeat(200000), "large-text"],
	]) {
		const html = renderToStaticMarkup(createElement(WorkspaceFileViewerPage, {
			path, accessMode: "explorer", initialState: { status: "text", content, sizeBytes: content.length, contentType: "text/plain" },
		}));
		expect(html).toContain(`data-preview="${mode}"`);
		expect(html.match(/<pre\b/g)).toHaveLength(1);
		expect(html).not.toMatch(/data-line-number|View source|data-streamdown|Open raw/);
	}
});

it("delivers all callbacks for oversized sources without caching the result", async () => {
	const code = Array(1000).fill(JSON.stringify("€".repeat(70))).join("\n");
	function highlight() {
		return new Promise<HighlightResult>(resolve => {
			expect(highlightMessageCode(code, "json", resolve)).toBeNull();
		});
	}
	const [a, b] = await Promise.all([highlight(), highlight()]);
	expect(a).toBe(b);
	expect((await highlight()).tokens).toHaveLength(1000);
});

it("recognizes empty responses cleanly for text, image and binary files via bounded Explorer preview header", async () => {
	const fetcher = vi.fn(async () => new Response(null, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "x-file-size": "0" } }));
	vi.stubGlobal("fetch", fetcher);
	const signal = new AbortController().signal;
	expect(await loadPreview("a#?.txt", true, signal)).toMatchObject({ status: "text", content: "", sizeBytes: 0 });
	expect(fetcher).toHaveBeenCalledWith("/workspace/explorer/files/a%23%3F.txt", {
		headers: { "X-Nimblings-Explorer": "1", "X-Nimblings-Preview-Limit": "2097152" }, signal,
	});
	vi.stubGlobal("fetch", async () => Response.json({ size_bytes: 0 }, { status: 415 }));
	expect(await loadPreview("empty.png", true, signal)).toMatchObject({ status: "binary", isImage: false, sizeBytes: 0 });
	vi.stubGlobal("fetch", async () => new Response(null, { status: 416, headers: { "content-type": "application/pdf", "content-range": "bytes */0" } }));
	expect(await loadPreview("empty.pdf", false, signal)).toMatchObject({ status: "binary", isImage: false, sizeBytes: 0 });
});

it("uses total size, bounds ignored ranges and treats bun.lockb as binary", async () => {
	vi.stubGlobal("fetch", async () => new Response("abc", { status: 206, headers: { "content-range": "bytes 0-2/5000000" } }));
	expect(await loadPreview("data.ts", true, new AbortController().signal)).toMatchObject({ sizeBytes: 5000000, truncated: true });
	vi.stubGlobal("fetch", async () => new Response("a".repeat(textLimit + 100)));
	const result = await loadPreview("data.ts", true, new AbortController().signal);
	expect(result.status === "text" && result.content.length).toBe(textLimit);
	expect(await loadPreview("bun.lockb", true, new AbortController().signal)).toMatchObject({ status: "binary" });
});

it("previews only bounded raster images with media tickets and treats SVG as source", async () => {
	const signal = new AbortController().signal;
	const url = "/workspace/explorer/files/a.png?preview=1&token=test";
	vi.stubGlobal("fetch", async () => Response.json({ kind: "image", mime: "image/png", size_bytes: 5, url }));
	expect(await loadPreview("a.png", true, signal)).toMatchObject({ isImage: true, imageUrl: url });
	vi.stubGlobal("fetch", async () => Response.json({ size_bytes: 52428801 }, { status: 413 }));
	expect(await loadPreview("big.png", true, signal)).toMatchObject({ isImage: false });
	vi.stubGlobal("fetch", async () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }));
	expect(await loadPreview("a.svg", true, signal)).toMatchObject({ status: "text", content: "<svg/>" });
});

it("reports listing and mkdir conflicts and downloads via the issued ticket URL", async () => {
	const link = { click: vi.fn(), href: "", download: "" };
	vi.stubGlobal("document", { createElement: () => link });
	const fetcher = vi.fn()
		.mockResolvedValueOnce(Response.json({ code: "directory_changed" }, { status: 409 }))
		.mockResolvedValueOnce(Response.json({ message: "Already exists" }, { status: 409 }))
		.mockResolvedValueOnce(Response.json({ url: "/workspace/explorer/files/a?download=1&token=test" }));
	vi.stubGlobal("fetch", fetcher);
	await expect(listDirectory("", "", new AbortController().signal, "cursor")).rejects.toThrow("Refresh");
	await expect(createFolder("", "dir")).rejects.toThrow("Already exists");
	await downloadFile("a");
	expect(fetcher).toHaveBeenLastCalledWith("/workspace/explorer/download-token", expect.objectContaining({
		method: "POST", body: JSON.stringify({ path: "a" }), headers: expect.objectContaining({ "X-Nimblings-Explorer": "1" }),
	}));
	expect(link.href).toBe("/workspace/explorer/files/a?download=1&token=test");
	expect(link.click).toHaveBeenCalledOnce();
});

it("keeps navigation available in the preview error fallback", () => {
	const boundary = new PreviewBoundary({ children: "file", toggle: "Toggle files" });
	boundary.state = PreviewBoundary.getDerivedStateFromError();
	const html = renderToStaticMarkup(boundary.render());
	expect(html).toContain("Toggle files");
	expect(html).toContain("Preview unavailable");
	expect(html).toContain("Retry");
});

it("opens Files independently of the active Chat", () => {
	const html = renderToStaticMarkup(createElement(OpenWorkspaceFilesLink));
	expect(html).toContain('href="/ui?files=1"');
	expect(html).toContain('target="_blank"');
	expect(html).toContain('rel="noopener noreferrer"');
});

it("keeps Chat next to the file toggle in reference mode and uses the workspace breadcrumb when known", () => {
	vi.stubGlobal("location", { search: "?file=src/app.ts" });
	const html = renderToStaticMarkup(<WorkspaceFilesPage />);
	expect(html).toContain('href="/ui"');
	expect(html).toContain('aria-label="Toggle files"');
	expect(html).not.toContain('class="files-sidebar"');
	const viewer = renderToStaticMarkup(<WorkspaceFileViewerPage path="src/app.ts" workspaceName="demo" onDirectory={vi.fn()} />);
	expect(viewer).toContain(">demo</button>");
	expect(viewer).toContain(">src</button>");
});

it("keeps the Chat session across Files navigation", () => {
	const html = renderToStaticMarkup(<OpenWorkspaceFilesLink sessionId="a+b" />);
	expect(html).toContain('href="/ui?files=1&amp;session=a%2Bb"');
	vi.stubGlobal("location", { search: "?files=1&session=a%2Bb" });
	expect(fileHref("notes.md")).toBe("/ui?files=1&file=notes.md&session=a%2Bb");
	expect(renderToStaticMarkup(<ChatLink tasks={[]} />)).toContain('href="/ui?session=a%2Bb"');
});

it("shows the workspace and clickable target ancestors with an abbreviated path", () => {
	const workspaceMeta = { name: "demo", root: "/Users/test-user/code/demo" };
	const html = renderToStaticMarkup(<WorkspaceTree workspaceMeta={workspaceMeta} onWorkspace={vi.fn()}
		directories={new Map()} upload={vi.fn()} selected="src/ui" expanded={new Set()}
		onFile={vi.fn()} onDirectory={vi.fn()} close={null} chatLink={<ChatLink tasks={[]} />} />);
	expect(html).toContain('title="/Users/test-user/code/demo"');
	expect(html).toContain("<strong>demo</strong>");
	expect(html).toContain("<span>~/code/demo</span>");
	expect(html).toContain('aria-label="Copy workspace absolute path"');
	expect(html).toContain('data-workspace-root="true">demo</button>');
	expect(html).toContain(">src</button>");
	expect(html).toContain(">ui</button>");
	expect(html).toContain('href="/ui"');
	expect(html).toContain(" Chat</a>");
});

it("copies the absolute workspace path even when the displayed home is abbreviated", async () => {
	const writeText = vi.fn();
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	vi.stubGlobal("window", { setTimeout: vi.fn() });
	const root = "/home/test-user/demo";
	let copy!: () => Promise<void>;
	function Capture() {
		const row = WorkspaceRoot({ root, name: "demo", onError: vi.fn() });
		copy = row.props.children[2].props.onClick;
		return row;
	}
	expect(renderToStaticMarkup(<Capture />)).toContain("~/demo");
	await copy();
	expect(writeText).toHaveBeenCalledWith(root);
	expect(window.setTimeout).toHaveBeenCalledWith(expect.any(Function), 1500);
});

it("guards only unmodified Chat clicks during active uploads", () => {
	function click(state: UploadTask["state"], modifiers = {}) {
		const preventDefault = vi.fn();
		function Click() {
			const link = ChatLink({ tasks: [{ state }] });
			if (!preventDefault.mock.calls.length) link.props.children[0].props.onClick({ button: 0, preventDefault, ...modifiers });
			return link;
		}
		const html = renderToStaticMarkup(<Click />);
		expect(html.includes("Leave anyway")).toBe(preventDefault.mock.calls.length === 1);
		return html;
	}
	for (const state of ["queued", "waiting", "checking", "uploading", "saving", "cancelling"] as const) {
		const html = click(state);
		expect(html).toContain('target="_blank" rel="noopener noreferrer">Open Chat in new tab');
		expect(html).toContain('href="/ui">Leave anyway');
		expect(html).toContain(">Stay</button>");
	}
	for (const state of ["completed", "paused", "error", "conflict", "choose", "cancel-error"] as const) {
		expect(click(state)).not.toContain("Leave anyway");
	}
	for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
		expect(click("uploading", modifiers)).not.toContain("Leave anyway");
	}
});

it("switches the sidebar to Search and opens text hits at the matching line", () => {
	vi.stubGlobal("location", { search: "?files=1" });
	const pushState = vi.fn();
	vi.stubGlobal("history", { pushState });
	function Capture() {
		const page = WorkspaceFilesPage();
		const tree = page.props.children[1].props.children[0].props;
		const rows = SearchResults({
			result: { query: "hit", truncated: false, matches: [
				{ path: "src/a.ts", line: 42, column: 2, preview: " hit!", match_start: 1, match_end: 4 },
			] },
			onReveal: vi.fn(), onOpenFile: tree.search?.props.onOpenFile,
		});
		if (!tree.search) tree.onSearch(true);
		else if (tree.search.props.mode === "Files") tree.search.props.setMode("Text");
		else if (!pushState.mock.calls.length) rows.props.children[1][0].props.children[1][0].props.onClick();
		return <>{page}{rows}</>;
	}
	const html = renderToStaticMarkup(<Capture />);
	expect(html).toContain("<mark>hit</mark>");
	expect(html).toContain('aria-pressed="true">Search</button>');
	for (const label of ["Match Case", "Match Whole Word", "Use Regular Expression", "Toggle Search Details"]) {
		expect(html).toContain('aria-label="' + label + '"');
	}
	expect(html).toContain("files to include<input");
	expect(html).toContain("files to exclude<input");
	expect(html).toContain(">L42</span>");
	expect(pushState).toHaveBeenCalledWith(null, "", "/ui?files=1&file=src%2Fa.ts&line=42");
});

it("opens flat file results and reveals files and folders separately", () => {
	const onOpenFile = vi.fn();
	const onReveal = vi.fn();
	function Capture() {
		const rows = SearchResults({ result: { query: "app", matches: [
			{ path: "src/app.ts", name: "app.ts", kind: "file" }, { path: "src/app", name: "app", kind: "dir" },
		], truncated: true }, onOpenFile, onReveal });
		const [file, folder] = rows.props.children[0];
		file.props.children[0].props.onClick();
		file.props.children[1].props.onClick();
		folder.props.children[0].props.onClick();
		return rows;
	}
	const html = renderToStaticMarkup(<Capture />);
	expect(html).toContain("<strong>app.ts</strong><small>src/</small>");
	expect(html).toContain("refine query");
	expect(html).toContain("Reveal src/app.ts in Files");
	expect(onOpenFile).toHaveBeenCalledWith("src/app.ts");
	expect(onReveal.mock.calls).toEqual([["src/app.ts", "file"], ["src/app", "dir"]]);
});

it("groups in server order, shows only confirmed extra hits and toggles all groups", () => {
	const matches = ["z/app.ts", "a/app.ts"].flatMap(path => Array.from({ length: 20 }, (_, line) =>
		({ path, line: line + 1, column: 1, preview: "hit", match_start: 0, match_end: 3 })));
	let step = 0;
	function Capture() {
		const rows = SearchResults({ result: { query: "hit", matches, truncated: true, truncated_files: ["z/app.ts"] },
			onOpenFile: vi.fn(), onReveal: vi.fn() });
		const toggle = rows.props.children[0].props.children[1];
		expect(toggle.props.title).toBe(step === 1 ? "Expand all" : "Collapse all");
		if (step === 1) expect(rows.props.children[1][0].props.children[1]).toBe(false);
		if (step++ < 2) toggle.props.onClick();
		return rows;
	}
	const html = renderToStaticMarkup(<Capture />);
	expect(html).toContain("Showing 40 matches in 2 files · More matches omitted");
	expect(html.indexOf("z/app.ts")).toBeLessThan(html.indexOf("a/app.ts"));
	expect(html.match(/>20\+</g)).toHaveLength(1);
	expect(html.match(/<mark>/g)).toHaveLength(40);
});

it("keeps the filter indicator on when ignore files are disabled", () => {
	function Capture() {
		const search = WorkspaceSearch({ mode: "Files", setMode: vi.fn(), input: { current: null }, onOpenFile: vi.fn(), onReveal: vi.fn() });
		const toggle = search.props.children[2].props.children[1].props.children[1];
		if (toggle.props["aria-pressed"]) toggle.props.onClick();
		return search;
	}
	const html = renderToStaticMarkup(<Capture />);
	expect(html).toContain('aria-label="Use Ignore Files" aria-pressed="false"');
	expect(html).toContain('aria-expanded="false" data-filtered="true"');
});

it("highlights the selected line without tokenizing a large file", () => {
	const content = "x".repeat(300 * 1024) + "\nneedle\nend";
	const html = renderToStaticMarkup(<WorkspaceFileViewerPage path="big.md" accessMode="explorer" line={2}
		initialState={{ status: "text", content, sizeBytes: content.length, contentType: "text/plain" }} />);
	expect(html).toContain("<mark>needle</mark>");
});

it("seeks to hits beyond the first preview without rendering the skipped text", async () => {
	const fetcher = vi.fn()
		.mockResolvedValueOnce(new Response("x".repeat(textLimit), { headers: { "x-file-size": String(textLimit + 15) } }))
		.mockResolvedValueOnce(new Response("\nmiss\nhit\nnext\n", { status: 206 }));
	vi.stubGlobal("fetch", fetcher);
	const preview = await loadPreview("large.txt", true, new AbortController().signal, 3);
	expect(preview).toMatchObject({ firstLine: 3, content: "hit\nnext\n", truncated: true });
	expect(fetcher.mock.calls[1][1].headers.Range).toBe(`bytes=${textLimit}-`);
});

it("encodes literal queries and forwards cancellation and Explorer headers", async () => {
	const fetcher = vi.fn(async () => Response.json({ query: "", matches: [], truncated: false }));
	vi.stubGlobal("fetch", fetcher);
	const { signal } = new AbortController();
	await searchFiles("#?+", signal);
	await searchFiles("app", signal, { useIgnore: false, caseSensitive: true, regex: true, include: "src/**", exclude: "*.test.ts" });
	await searchText("a&b", signal, { useIgnore: false, caseSensitive: true, wholeWord: true, regex: true, include: "*.ts", exclude: "dist" });
	const options = expect.objectContaining({ signal, method: "GET", headers: { "X-Nimblings-Explorer": "1" } });
	expect(fetcher).toHaveBeenCalledWith("/workspace/explorer/search-files?q=%23%3F%2B", options);
	expect(fetcher).toHaveBeenCalledWith("/workspace/explorer/search-files?q=app&ignore=0&case=1&regex=1&include=src%2F**&exclude=*.test.ts", options);
	expect(fetcher).toHaveBeenCalledWith("/workspace/explorer/search-text?q=a%26b&ignore=0&case=1&word=1&regex=1&include=*.ts&exclude=dist", options);
});

it("preserves BOM, original line endings and trailing newlines through preview and save", async () => {
	const { decodeEditableText, encodeEditableText } = await import("../../../../../webUI/files/textFormat");
	for (const content of ["", "\uFEFF", "\uFEFFone\r\ntwo\r\n", "one\ntwo", "one\r\ntwo", "\uFEFFone\rtwo\r"]) {
		vi.stubGlobal("fetch", async () => new Response(content, { headers: { "x-file-version": "base" } }));
		const preview = await loadPreview("a.txt", true, new AbortController().signal);
		expect(preview).toMatchObject({ status: "text", content, version: "base" });
		const format = decodeEditableText(content);
		expect(format.text).not.toMatch(/[\r\uFEFF]/);
		expect(encodeEditableText(format.text, format)).toBe(content);
	}
});

it("allows many short lines but excludes excerpts, oversized files and long lines from Edit", async () => {
	const { editable } = await import("../../../../../webUI/files/useWorkspaceEdit");
	const text = { status: "text", content: "a\n".repeat(21000), sizeBytes: 42000, contentType: "text/plain" } as const;
	expect(editable(text)).toBe(true);
	expect(editable({ ...text, content: "\uFEFF" + "x".repeat(20000) + "\r\n" })).toBe(true);
	for (const props of [{ truncated: true }, { firstLine: 1 }, { sizeBytes: textLimit + 1 }, { content: "x".repeat(20001) }]) {
		expect(editable({ ...text, ...props })).toBe(false);
	}
});

it("round trips session drafts and tolerates disabled storage and quota errors", async () => {
	const { readDraft, writeDraft } = await import("../../../../../webUI/files/textFormat");
	const key = "nimblings.files.draft:/root:a";
	const draft = { content: "mine", baseVersion: "v1", savedAt: 1 };
	const data = new Map();
	vi.stubGlobal("sessionStorage", { getItem: data.get.bind(data), setItem: data.set.bind(data), removeItem: data.delete.bind(data) });
	try {
		expect(writeDraft(key, draft)).toEqual({ ok: true, persisted: "session" });
		expect(readDraft(key)).toEqual(draft);
		expect(writeDraft(key)).toEqual({ ok: true, persisted: "cleared" });
		expect(readDraft(key)).toBeUndefined();
		// 540 KiB UTF-8 text is within the 2 MiB editable limit and persists to sessionStorage.
		const medium = { ...draft, content: "€".repeat(180000) };
		expect(writeDraft(key, medium)).toEqual({ ok: true, persisted: "session" });
		expect(readDraft(key)).toEqual(medium);
		// > 2 MiB UTF-8 text falls back to memory without erasing the last valid sessionStorage draft.
		const oversized = { ...draft, content: "€".repeat(750000) };
		expect(writeDraft(key, oversized)).toEqual({ ok: false, persisted: "memory" });
		expect(readDraft(key)).toEqual(oversized);
		expect(data.has(key)).toBe(true);
		// Quota error tolerates failure gracefully and preserves the draft in memory.
		vi.stubGlobal("sessionStorage", { setItem() { throw new Error("QuotaExceededError"); } });
		expect(writeDraft(key, draft)).toEqual({ ok: false, persisted: "memory" });
		expect(readDraft(key)).toEqual(draft);
	} finally {
		writeDraft(key);
	}
});

it("uses HEAD and retries with the compared version, preserving structured 409s", async () => {
	const conflict = { code: "target_changed", current_version: "v2", disk_size: 4, disk_content: "disk" };
	const saved = { version: "v3", path: "a#", size: 4, mtime_ms: 3 };
	const fetcher = vi.fn()
		.mockResolvedValueOnce(new Response(null, { headers: { "x-file-version": "v1", "x-file-size": "4", "x-file-mtime-ms": "2" } }))
		.mockResolvedValueOnce(Response.json(conflict, { status: 409 }))
		.mockResolvedValueOnce(Response.json(saved))
		.mockResolvedValueOnce(new Response(null, { status: 404 }))
		.mockResolvedValueOnce(Response.json({ code: "target_deleted" }, { status: 409 }))
		.mockResolvedValueOnce(Response.json(saved, { status: 201 }))
		.mockRejectedValueOnce(new Error("offline"));
	vi.stubGlobal("fetch", fetcher);
	expect(await headFileVersion("a#")).toEqual({ status: "ok", version: "v1", size: 4, mtimeMs: 2 });
	expect(fetcher.mock.calls[0]).toMatchObject(["/workspace/explorer/files/a%23", { method: "HEAD" }]);
	expect(await saveExplorerFile("a#", { content: "mine", expectedVersion: "v1" })).toEqual(conflict);
	expect(await saveExplorerFile("a#", { content: "mine", expectedVersion: conflict.current_version })).toEqual(saved);
	expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ content: "mine", expected_version: "v2" });
	expect(await headFileVersion("a#")).toEqual({ status: "deleted" });
	expect(await saveExplorerFile("a#", { content: "mine", expectedVersion: "v3" })).toEqual({ code: "target_deleted" });
	expect(await saveExplorerFile("a#", { content: "mine", mode: "recreate" })).toEqual(saved);
	expect(await headFileVersion("a#")).toEqual({ status: "error" });
});

const item = { kind: "file", name: "a.ts", path: "src/a.ts" } as const;

it("opens the same row menu by right click or More actions and preserves Shift+right-click", () => {
	const onMenu = vi.fn();
	const row = WorkspaceTreeRow({
		entry: item, selected: "", expanded: new Set(), directories: new Map(), upload: vi.fn(),
		onMenu, onWorkspace: vi.fn(), onDirectory: vi.fn(), onFile: vi.fn(), close: null, chatLink: null,
		clipboard: { version: 2, entries: [item], mode: "cut" },
	});
	const html = renderToStaticMarkup(row);
	expect(html).toContain('data-cut="true"');
	expect(html).toContain('aria-haspopup="menu"');
	const wrap = row.props.children[0].props;
	const itemRow = wrap.children[1].props;
	const anchor = { getBoundingClientRect: () => ({ left: 14, bottom: 21 }) };
	const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), clientX: 3, clientY: 5, currentTarget: anchor };
	itemRow.onContextMenu({ ...event, shiftKey: true });
	expect(event.preventDefault).not.toHaveBeenCalled();
	expect(onMenu).not.toHaveBeenCalled();
	itemRow.onContextMenu(event);
	wrap.children[2].props.onClick({ currentTarget: anchor });
	expect(onMenu.mock.calls).toEqual([[{ anchor, entry: item, x: 3, y: 5 }], [{ anchor, entry: item, x: 14, y: 24 }]]);
});

it("separates internal moves from file drops and excludes the same parent and descendants", () => {
	const type = "application/x-nimblings-path";
	const data = { types: [type], getData: () => JSON.stringify({ path: "src/ui", kind: "dir" }) };
	expect(internalMove(data, "")).toEqual({ path: "src/ui", kind: "dir", name: "ui" });
	for (const dir of [undefined, "src", "src/ui", "src/ui/nested"]) expect(internalMove(data, dir)).toBeUndefined();
	expect(internalMove({ ...data, types: ["Files", type] }, "")).toBeUndefined();
	expect(internalMove({ ...data, getData: () => "bad" }, "")).toBeUndefined();
});

it("leaves text selection and input shortcuts alone inside the tree", () => {
	vi.stubGlobal("window", { getSelection: () => ({ isCollapsed: true }) });
	const shortcut = (key: string, extras = {}) => treeShortcut({ key, target: { closest: () => null }, ...extras } as unknown as React.KeyboardEvent);
	expect(shortcut("c", { metaKey: true })).toBe("Copy");
	expect(shortcut("x", { ctrlKey: true })).toBe("Cut");
	expect(shortcut("v", { ctrlKey: true })).toBe("Paste");
	expect(shortcut("F2")).toBe("Rename");
	expect(shortcut("Backspace")).toBe("Delete");
	expect(shortcut("Escape")).toBe("Clear");
	expect(shortcut("Delete", { target: { closest: () => true } })).toBeUndefined();
	expect(shortcut("Delete", { target: { isContentEditable: true } })).toBeUndefined();
	vi.stubGlobal("window", { getSelection: () => ({ isCollapsed: false }) });
	expect(shortcut("c", { ctrlKey: true })).toBeUndefined();
});

it.each(["Copy", "Cut"])("keeps %s and paste workspace-local", async action => {
	const setItem = vi.fn();
	const removeItem = vi.fn();
	const writeText = vi.fn();
	const fetcher = vi.fn(async () => Response.json({ path: "dst/a.ts", moved: true }));
	vi.stubGlobal("location", { search: "?files=1" });
	vi.stubGlobal("sessionStorage", { setItem, removeItem });
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	vi.stubGlobal("fetch", fetcher);
	let paste!: () => void;
	function Capture() {
		const page = WorkspaceFilesPage();
		const tree = page.props.children[1].props.children[0].props;
		if (!tree.workspaceMeta) tree.onWorkspace({ root: "/demo", name: "demo" });
		else if (!tree.clipboard) tree.onAction(action, item);
		else paste = () => tree.onAction("Paste", undefined, "dst");
		return page;
	}
	expect(renderToStaticMarkup(<Capture />)).toContain(action === "Copy" ? "Copied: a.ts" : "Cut: a.ts");
	expect(setItem).toHaveBeenCalledWith("nimblings.files.clipboard:/demo", JSON.stringify({ version: 2, mode: action.toLowerCase(), entries: [{ path: item.path, name: item.name, kind: item.kind }] }));
	paste();
	await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith("/workspace/explorer/" + (action === "Copy" ? "copy" : "move"),
		expect.objectContaining({ body: JSON.stringify({ from: item.path, to_dir: "dst", mode: action === "Copy" ? "auto-rename" : "create" }) })));
	if (action === "Cut") await vi.waitFor(() => expect(removeItem).toHaveBeenCalledWith("nimblings.files.clipboard:/demo"));
	expect(writeText).not.toHaveBeenCalled();
});

it("updates the active URL on ancestor rename and clears it only on confirmed permanent deletion", async () => {
	const replaceState = vi.fn();
	vi.stubGlobal("history", { replaceState });
	vi.stubGlobal("location", { search: "?files=1&file=src%2Fa.ts&line=2" });
	const fetcher = vi.fn()
		.mockResolvedValueOnce(Response.json({ path: "lib", moved: true }))
		.mockResolvedValueOnce(Response.json({ path: "src" }));
	vi.stubGlobal("fetch", fetcher);
	function capture(action: string) {
		let submit!: (name: string) => Promise<void>;
		function Capture() {
			const page = WorkspaceFilesPage();
			const tree = page.props.children[1].props.children[0].props;
			const dialog = page.props.children.find((child: React.ReactElement<{ dialog?: unknown }>) => child?.props?.dialog);
			if (!dialog) tree.onAction(action, { path: "src", name: "src", kind: "dir" });
			else submit = dialog.props.submit;
			return page;
		}
		expect(renderToStaticMarkup(<Capture />)).toContain(action === "Rename" ? "New name" : "Permanently delete <code>src</code>? This cannot be undone.");
		return submit;
	}
	await capture("Rename")("lib");
	expect(replaceState).toHaveBeenCalledWith(null, "", "/ui?files=1&file=lib%2Fa.ts&line=2");
	const remove = capture("Delete");
	expect(replaceState).toHaveBeenCalledTimes(1);
	await remove("");
	expect(replaceState).toHaveBeenLastCalledWith(null, "", "/ui?files=1");
	expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ path: "src" });
});

it("preserves structured transfer and deletion errors", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: "target_exists", path: "b.ts", message: "Already exists" }, { status: 409 })));
	for (const transfer of [copyExplorerPath, moveExplorerPath]) {
		await expect(transfer({ from: "a.ts", new_name: "b.ts", mode: "create" })).rejects.toMatchObject({ code: "target_exists", path: "b.ts" });
	}
	vi.stubGlobal("fetch", async () => Response.json({ code: "forbidden" }, { status: 403 }));
	await expect(deleteExplorerPath("a.ts")).rejects.toMatchObject({ code: "forbidden" });
});

it("recognizes each mixed EOL combination and saves LF", async () => {
	const { decodeEditableText, encodeEditableText } = await import("../../../../../webUI/files/textFormat");
	for (const raw of ["a\r\nb\n", "a\r\nb\r", "a\rb\n"]) {
		const format = decodeEditableText(raw);
		expect(format.eol).toBe("mixed");
		expect(encodeEditableText(format.text, format)).toBe("a\nb\n");
	}
});

it("keeps the large preview notice inline and fixes only the operation toast", () => {
	const css = readFileSync(new URL("../../../../../webUI/files/files.css", import.meta.url), "utf8");
	expect(css).toMatch(/\.files-toast\s*\{[^}]*position:\s*fixed/);
	expect(css).not.toMatch(/\.files-notice[^{]*\{[^}]*position:\s*fixed/);
	const preview = renderToStaticMarkup(<WorkspaceFileViewerPage path="a.txt" accessMode="explorer"
		initialState={{ status: "text", content: "a", sizeBytes: textLimit + 1, truncated: true, contentType: "text/plain" }} />);
	expect(preview).toContain('class="files-notice"');
});

it("pastes into the focused folder instead of the selected directory", () => {
	vi.stubGlobal("window", { getSelection: () => null });
	const onAction = vi.fn();
	const row = WorkspaceTreeRow({
		entry: { kind: "dir", name: "dst", path: "dst" }, selected: "src", expanded: new Set(),
		directories: new Map(), upload: vi.fn(), onAction, onWorkspace: vi.fn(), onFile: vi.fn(), onDirectory: vi.fn(),
		close: null, chatLink: null, clipboard: { version: 2, entries: [item], mode: "copy" },
	});
	const event = { key: "v", metaKey: true, target: { closest: () => null }, preventDefault: vi.fn(), stopPropagation: vi.fn() };
	row.props.children[0].props.children[1].props.onKeyDown(event);
	expect(event.stopPropagation).toHaveBeenCalled();
	expect(onAction).toHaveBeenCalledWith("Paste", undefined, "dst");
});

function runEffects() {
	const cleanups = vi.mocked(useEffect).mock.calls.map(([effect]) => effect());
	return () => { for (const cleanup of cleanups) cleanup?.(); };
}

it("restores the latest URL on cancelled Back and ignores both search shortcuts inside dialogs", () => {
	const browser = Object.assign(new EventTarget(), { confirm: () => false });
	const location = new URL("http://localhost/ui?files=1&file=a");
	const pushState = vi.fn((_, __, url) => { location.href = new URL(url, location).href; });
	const querySelector = vi.fn(() => ({}));
	vi.stubGlobal("window", browser);
	vi.stubGlobal("document", { querySelector });
	vi.stubGlobal("HTMLElement", class {});
	vi.stubGlobal("history", { pushState });
	vi.stubGlobal("location", location);
	let page!: ReturnType<typeof WorkspaceFilesPage>;
	function Capture() { page = WorkspaceFilesPage(); return null; }
	vi.mocked(useEffect).mockClear();
	renderToStaticMarkup(<Capture />);
	const cleanup = runEffects();
	for (const key of ["p", "f"]) {
		const event = Object.assign(new Event("keydown", { cancelable: true }), { key, ctrlKey: true, shiftKey: key === "f" });
		expect(browser.dispatchEvent(event)).toBe(true);
	}
	expect(querySelector).toHaveBeenCalledWith("dialog[open]");
	page.props.children[1].props.children[0].props.onFile("b");
	const committed = location.href;
	expect(location.searchParams.get("file")).toBe("b");
	page.props.children[2].props.children.props.children.props.onDirtyChange(true);
	location.search = "?files=1&file=a";
	browser.dispatchEvent(new Event("popstate"));
	expect(location.href).toBe(committed);
	cleanup();
});

it.each([false, true])("releases freshness preview blobs even when aborted=%s", async aborted => {
	vi.useFakeTimers();
	vi.stubGlobal("window", Object.assign(new EventTarget(), { clearTimeout }));
	vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
	const revoked = vi.spyOn(URL, "revokeObjectURL");
	const pending = Promise.withResolvers<Response>();
	vi.stubGlobal("fetch", vi.fn()
		.mockResolvedValueOnce(new Response(null, { headers: { "x-file-version": "new", "x-file-size": "4", "x-file-mtime-ms": "2" } }))
		.mockReturnValueOnce(pending.promise));
	function Capture() {
		const { controls, editor, banner } = useWorkspaceEdit("a.png", true,
			{ status: "text", version: "old", content: "a\r\nb\n", sizeBytes: 5, contentType: "text/plain" }, vi.fn(), vi.fn(), { workspaceRoot: "/workspace" });
		if (editor) expect(banner.props.children[0].props.children).toBe("Mixed line endings will save as LF");
		if (!editor && controls) {
			vi.mocked(useEffect).mockClear();
			controls.props.onClick();
		}
		return null;
	}
	vi.mocked(useEffect).mockClear();
	renderToStaticMarkup(<Capture />);
	const cleanup = runEffects();
	await vi.advanceTimersByTimeAsync(12000);
	if (aborted) cleanup();
	pending.resolve(Response.json({ kind: "image", mime: "image/png", size_bytes: 4, url: "blob:preview" }));
	await vi.advanceTimersByTimeAsync(1);
	expect(revoked).toHaveBeenCalledWith(expect.stringMatching(/^blob:/));
	if (!aborted) cleanup();
});

it("uses exact ancestors and ranges in visible tree order", () => {
	const rows = ["foo", "foo/a", "foo/a/b", "foobar"];
	expect(topLevelPaths([...rows.slice(1), "foo", "foo"])).toEqual(["foobar", "foo"]);
	expect(visibleRange(rows, "foobar", "foo/a")).toEqual(rows.slice(1));
	expect(visibleRange(rows, "hidden", "foo")).toEqual(["foo"]);
	expect(visibleRange(rows, null, "foobar")).toEqual(["foobar"]);
	expect([...withoutDescendants(new Set(rows), "foo")]).toEqual(["foo", "foobar"]);
});

it("migrates legacy clipboard entries and rejects malformed batches", () => {
	const current = { version: 2, mode: "copy", entries: [item] };
	expect(readClipboard(JSON.stringify({ ...item, mode: "copy" }))).toEqual(current);
	expect(readClipboard(JSON.stringify(current))).toEqual(current);
	for (const raw of ["{", null, JSON.stringify({ ...current, entries: [] }), JSON.stringify({ ...current, entries: [item, null] })]) {
		expect(readClipboard(raw)).toBeNull();
	}
});

it("preflights all folders, confirms cut once and retains only failed sources", async () => {
	const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ path: "dst/src", moved: true }))
		.mockResolvedValueOnce(Response.json({ message: "Conflict" }, { status: 409 }));
	vi.stubGlobal("fetch", fetcher);
	const other = { ...item, path: "a.ts" };
	const clipboard = { version: 2 as const, mode: "cut" as const, entries: [item, { path: "src", name: "src", kind: "dir" as const }, other] };
	const confirm = vi.fn(() => true);
	await expect(pasteEntries(clipboard, "src/nested", confirm)).rejects.toThrow("descendants");
	expect(fetcher).not.toHaveBeenCalled();
	const result = await pasteEntries(clipboard, "dst", confirm);
	expect(confirm).toHaveBeenCalledTimes(1);
	expect(fetcher).toHaveBeenCalledTimes(2);
	expect(result?.moved.get("src")).toBe("dst/src");
	expect(result?.failed).toEqual([other]);
});

it("renders selection controls outside the row and a batch-only menu", () => {
	const props = {
		selected: "", expanded: new Set<string>(), directories: new Map(), upload: vi.fn(), onWorkspace: vi.fn(),
		onDirectory: vi.fn(), onFile: vi.fn(), close: null, chatLink: null, selectMode: true, selectedPaths: new Set([item.path, "b"]),
	};
	const tree = renderToStaticMarkup(<WorkspaceTree {...props} />);
	expect(tree).toContain("2 selected");
	for (const action of ["Copy", "Cut", "Delete", "Clear"]) expect(tree).toContain('aria-label="' + action + '"');
	const row = renderToStaticMarkup(<WorkspaceTreeRow {...props} entry={item} />);
	expect(row).toMatch(/<input type="checkbox"[^>]*checked=""[^>]*><a /);
	expect(row).toContain('draggable="false"');
	const menu = renderToStaticMarkup(<WorkspaceContextMenu target={{ entry: item, x: 0, y: 0, anchor: {} as HTMLElement }}
		count={2} paste choose={vi.fn()} close={vi.fn()} />);
	for (const action of ["Download selected as ZIP", "Copy 2 items", "Cut 2 items", "Delete 2 items…", "Clear selection"]) expect(menu).toContain(action);
	expect(menu).not.toContain("Rename");
	const dialog = renderToStaticMarkup(<WorkspaceActionDialog dialog={{ action: "Batch delete", paths: Array.from({ length: 10 }, (_, i) => "file" + i) }}
		close={vi.fn()} submit={vi.fn()} />);
	expect(dialog).toContain("…and 2 more");
	expect(dialog).not.toContain("file8");
});

it("dispatches nimblings:auth-required on 401 from HEAD version check, PUT save, and Range line seek", async () => {
	const dispatchEvent = vi.fn();
	vi.stubGlobal("window", { dispatchEvent });
	vi.stubGlobal("CustomEvent", class MockCustomEvent { constructor(public type: string) {} });

	vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 })));
	expect(await headFileVersion("notes.md")).toEqual({ status: "error" });
	expect(dispatchEvent).toHaveBeenCalledTimes(1);
	expect(dispatchEvent.mock.calls[0]?.[0]?.type).toBe("nimblings:auth-required");

	vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 })));
	await expect(saveExplorerFile("notes.md", { content: "x" })).rejects.toThrow("Unauthorized");
	expect(dispatchEvent).toHaveBeenCalledTimes(2);

	const firstChunk = "a\n".repeat(10);
	const totalBytes = textLimit + 50;
	vi.stubGlobal("fetch", vi.fn()
		.mockResolvedValueOnce(new Response(firstChunk, {
			status: 200,
			headers: { "content-type": "text/plain", "x-file-size": String(totalBytes) },
		}))
		.mockResolvedValueOnce(new Response(null, { status: 401 })));
	await loadPreview("big.log", true, new AbortController().signal, 50);
	expect(dispatchEvent).toHaveBeenCalledTimes(3);
});

it("persists 600 KiB editable drafts in sessionStorage and keeps prior valid drafts intact on overflow or quota errors", () => {
	const store = new Map<string, string>();
	let failWrites = false;
	vi.stubGlobal("sessionStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => {
			if (failWrites) throw new Error("QuotaExceededError");
			store.set(k, v);
		},
		removeItem: (k: string) => { store.delete(k); },
	});
	const key = "nimblings.files.draft:/repo:large.txt";
	try {
		// 600 KiB editable file persists directly to sessionStorage (matches 2 MiB textLimit).
		const large600k = "x".repeat(600 * 1024);
		expect(DRAFT_STORAGE_LIMIT_BYTES).toBe(textLimit);
		const res600k = writeDraft(key, { content: large600k, baseVersion: "v1", savedAt: 100 });
		expect(res600k).toEqual({ ok: true, persisted: "session" });
		expect(store.has(key)).toBe(true);
		expect(readDraft(key)?.content.length).toBe(600 * 1024);

		// Oversized draft (> 2 MiB) falls back to memory WITHOUT deleting the last valid sessionStorage draft.
		const oversized = "y".repeat(DRAFT_STORAGE_LIMIT_BYTES + 128);
		const resOver = writeDraft(key, { content: oversized, baseVersion: "v1", savedAt: 200 });
		expect(resOver).toEqual({ ok: false, persisted: "memory" });
		expect(readDraft(key)?.content.length).toBe(DRAFT_STORAGE_LIMIT_BYTES + 128);
		expect(JSON.parse(store.get(key)!).content.length).toBe(600 * 1024);

		// Quota error also preserves last valid sessionStorage draft while keeping latest buffer in memory.
		failWrites = true;
		const resQuota = writeDraft(key, { content: "after-quota", baseVersion: "v1", savedAt: 300 });
		expect(resQuota).toEqual({ ok: false, persisted: "memory" });
		expect(readDraft(key)?.content).toBe("after-quota");
		expect(JSON.parse(store.get(key)!).content.length).toBe(600 * 1024);

		// Explicit clear removes both memory and sessionStorage drafts.
		failWrites = false;
		expect(writeDraft(key)).toEqual({ ok: true, persisted: "cleared" });
		expect(readDraft(key)).toBeUndefined();
		expect(store.has(key)).toBe(false);
	} finally {
		writeDraft(key);
	}
});

it("offers an independent directory picker in Explorer", () => {
	vi.stubGlobal("location", { search: "?files=1" });
	const html = renderToStaticMarkup(<WorkspaceFilesPage />);
	expect(html).toContain('aria-label="Upload folder"');
	expect(html).toContain("webkitdirectory");
});

it("confirms permanent batch deletion before submitting", () => {
	const html = renderToStaticMarkup(<WorkspaceActionDialog dialog={{ action: "Batch delete", paths: ["a", "b"] }}
		close={vi.fn()} submit={vi.fn()} />);
	expect(html).toContain("Delete permanently?");
	expect(html).toContain("Permanently delete 2 items? This cannot be undone.");
	expect(html).toContain(">Delete permanently</button>");
});
