import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionAttachmentItemDTO } from "../../../../../server";
import { MessageContent } from "../../../../../webUI/components/messageMarkdown";
import {
	buildSandboxedHtmlPreview,
	canAttemptMediaTicketRecovery,
	WorkspaceFileViewerPage,
} from "../../../../../webUI/components/workspaceFileViewer";
import { OrderedInputContent } from "../../../../../webUI/conversations/input/orderedInputContent";
import {
	imageLimit,
	loadAttachmentPreview,
	loadPreview,
	revokePreviewUrl,
} from "../../../../../webUI/files/filePreview";
import {
	attachmentHref,
	attachmentInlineUrl,
	parseAttachmentUrl,
	parseAttachmentLocation,
} from "../../../../../webUI/files/sessionAttachmentClient";
import { filesLocation } from "../../../../../webUI/files/workspaceFilesPage";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const SAMPLE_ATTACHMENT: SessionAttachmentItemDTO = {
	artifact_id: "artifact_html_1",
	artifact_kind: "user_input_file",
	filename: "report.html",
	mime: "text/html",
	size_bytes: 34,
	created_at: "2026-04-01T00:00:00.000Z",
	available: true,
	content_url: "/sessions/session_1/artifacts/artifact_html_1/content",
};

describe("buildSandboxedHtmlPreview", () => {
	it("always places strict no-network CSP before any untrusted HTML tokens including comments", () => {
		const withCommentHead = buildSandboxedHtmlPreview("<!doctype html><!-- <head> --><script>fetch('https://example.com')</script><html><head><title>Hi</title></head><body>ok</body></html>");
		const metaIndex = withCommentHead.indexOf('<meta http-equiv="Content-Security-Policy"');
		const commentIndex = withCommentHead.indexOf("<!-- <head> -->");
		expect(metaIndex).toBeGreaterThan(0);
		expect(metaIndex).toBeLessThan(commentIndex);
		expect(withCommentHead).toContain("connect-src 'none'");
		expect(withCommentHead).toContain("default-src 'none'");

		const withUnicodeSpace = buildSandboxedHtmlPreview("\u00A0<!doctype html><script>fetch('https://example.com')</script>");
		expect(withUnicodeSpace.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
		expect(withUnicodeSpace.indexOf('<meta http-equiv="Content-Security-Policy"')).toBeLessThan(withUnicodeSpace.indexOf("\u00A0"));

		const withBom = buildSandboxedHtmlPreview("\uFEFF<!doctype html><html><body>hi</body></html>");
		expect(withBom.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);

		const fragment = buildSandboxedHtmlPreview("<h1>Hello</h1>");
		expect(fragment.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
	});
});

describe("loadPreview & loadAttachmentPreview streaming media URLs", () => {
	it("issues streaming media-token URLs for explorer PDF, audio, video, and raster images without 25/50 MiB Blob caps", async () => {
		const fetchSpy = vi.fn(async () =>
			new Response(
				JSON.stringify({
					token: "tok-pdf",
					url: "/workspace/explorer/files/docs/huge.pdf?preview=1&token=tok-pdf",
					kind: "pdf",
					mime: "application/pdf",
					size_bytes: 120 * 1024 * 1024,
					version: "v-1",
					expires_at: "2026-04-01T02:00:00.000Z",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		vi.stubGlobal("fetch", fetchSpy);

		const pdf = await loadPreview("docs/huge.pdf", true, new AbortController().signal);
		expect(fetchSpy).toHaveBeenCalledWith(
			"/workspace/explorer/media-token",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ path: "docs/huge.pdf" }),
			}),
		);
		expect(pdf).toMatchObject({
			status: "media",
			kind: "pdf",
			url: "/workspace/explorer/files/docs/huge.pdf?preview=1&token=tok-pdf",
			sizeBytes: 120 * 1024 * 1024,
			contentType: "application/pdf",
			version: "v-1",
		});

		// Expanded audio format (.flac) and huge video (.mkv > 50 MiB) stream directly via media-token
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response(
					JSON.stringify({
						token: "tok-flac",
						url: "/workspace/explorer/files/audio/master.flac?preview=1&token=tok-flac",
						kind: "audio",
						mime: "audio/flac",
						size_bytes: 85 * 1024 * 1024,
						version: "v-flac",
						expires_at: "2026-04-01T02:00:00.000Z",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			),
		);
		const flac = await loadPreview("audio/master.flac", true, new AbortController().signal);
		expect(flac).toMatchObject({
			status: "media",
			kind: "audio",
			url: "/workspace/explorer/files/audio/master.flac?preview=1&token=tok-flac",
			contentType: "audio/flac",
		});

		// Raster image returns streaming imageUrl and preserves version
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response(
					JSON.stringify({
						token: "tok-img",
						url: "/workspace/explorer/files/img/photo.png?preview=1&token=tok-img",
						kind: "image",
						mime: "image/png",
						size_bytes: 32 * 1024 * 1024,
						version: "v-img",
						expires_at: "2026-04-01T02:00:00.000Z",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			),
		);
		const png = await loadPreview("img/photo.png", true, new AbortController().signal);
		expect(png).toMatchObject({
			status: "binary",
			isImage: true,
			imageUrl: "/workspace/explorer/files/img/photo.png?preview=1&token=tok-img",
			sizeBytes: 32 * 1024 * 1024,
			version: "v-img",
		});

		// 415 from media-token falls back cleanly to download UI
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response(JSON.stringify({ code: "unsupported_media_preview", message: "Bad magic" }), {
					status: 415,
					headers: { "content-type": "application/json" },
				}),
			),
		);
		const corruptPdf = await loadPreview("docs/corrupt.pdf", true, new AbortController().signal);
		expect(corruptPdf).toMatchObject({
			status: "binary",
			isImage: false,
			reason: "PDF preview unavailable. Download this file to open it.",
		});

		// 413 from media-token reports 50 MiB image limit
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response(JSON.stringify({ code: "media_preview_too_large", message: "Too big" }), {
					status: 413,
					headers: { "content-type": "application/json" },
				}),
			),
		);
		const hugeImg = await loadPreview("img/raw.png", true, new AbortController().signal);
		expect(hugeImg).toMatchObject({
			status: "binary",
			isImage: false,
			reason: "Image exceeds the 50 MiB preview limit.",
		});
	});

	it("streams large video/audio/PDF attachments via HEAD ?inline=1 while keeping 50 MiB cap for images", async () => {
		const fetchSpy = vi.fn(async () =>
			new Response(null, {
				status: 200,
				headers: { "content-type": "video/mp4", "accept-ranges": "bytes" },
			}),
		);
		vi.stubGlobal("fetch", fetchSpy);

		const hugeVideo = await loadAttachmentPreview(
			{
				...SAMPLE_ATTACHMENT,
				filename: "recording.mp4",
				mime: "video/mp4",
				size_bytes: 250 * 1024 * 1024,
			},
			new AbortController().signal,
		);
		expect(fetchSpy).toHaveBeenCalledWith(
			"/sessions/session_1/artifacts/artifact_html_1/content?inline=1",
			expect.objectContaining({ method: "HEAD", cache: "no-store" }),
		);
		expect(hugeVideo).toMatchObject({
			status: "media",
			kind: "video",
			url: "/sessions/session_1/artifacts/artifact_html_1/content?inline=1",
			contentType: "video/mp4",
			sizeBytes: 250 * 1024 * 1024,
		});

		// 415 on HEAD ?inline=1 falls back to download
		vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 415 })));
		const badAudio = await loadAttachmentPreview(
			{ ...SAMPLE_ATTACHMENT, filename: "spoof.flac", mime: "audio/flac", size_bytes: 1024 },
			new AbortController().signal,
		);
		expect(badAudio).toMatchObject({ status: "binary", reason: "Download this file to open it." });

		// Image > 50 MiB skips fetch
		const noFetch = vi.fn();
		vi.stubGlobal("fetch", noFetch);
		const hugeImage = await loadAttachmentPreview(
			{ ...SAMPLE_ATTACHMENT, filename: "scan.png", mime: "image/png", size_bytes: imageLimit + 1 },
			new AbortController().signal,
		);
		expect(noFetch).not.toHaveBeenCalled();
		expect(hugeImage).toMatchObject({ status: "binary", reason: "Image exceeds the 50 MiB preview limit." });

		// Unavailable attachment skips fetch
		const missing = await loadAttachmentPreview(
			{ ...SAMPLE_ATTACHMENT, available: false },
			new AbortController().signal,
		);
		expect(noFetch).not.toHaveBeenCalled();
		expect(missing).toMatchObject({ status: "error", title: "Attachment unavailable" });

		// Unknown large binary (> 2 MiB) skips fetch
		const largeBin = await loadAttachmentPreview(
			{ ...SAMPLE_ATTACHMENT, filename: "dump.bin", mime: "application/octet-stream", size_bytes: 5 * 1024 * 1024 },
			new AbortController().signal,
		);
		expect(noFetch).not.toHaveBeenCalled();
		expect(largeBin).toMatchObject({ status: "binary", reason: "Download this file to open it." });

		// revokePreviewUrl safely ignores non-blob streaming URLs
		const revokeObjectURL = vi.fn();
		vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL }));
		revokePreviewUrl(hugeVideo);
		expect(revokeObjectURL).not.toHaveBeenCalled();
	});
});

describe("WorkspaceFileViewerPage HTML/PDF/Audio/Video & attachment rendering", () => {
	it("renders sandboxed HTML iframe without allow-same-origin and offers Fullscreen + Source", () => {
		const html = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="demo/index.html"
				accessMode="explorer"
				initialState={{
					status: "text",
					content: "<html><body><h1>Preview</h1></body></html>",
					sizeBytes: 42,
					contentType: "text/plain",
				}}
			/>,
		);
		expect(html).toContain('data-testid="workspace-file-html"');
		expect(html).toContain('sandbox="allow-scripts"');
		expect(html).not.toContain("allow-same-origin");
		expect(html).toContain("Fullscreen");
		expect(html).toContain("Source");
	});

	it("renders large non-truncated HTML (>300 KiB lightweight mode) instead of falling back to plain text", () => {
		const body = "a".repeat(350 * 1024);
		const html = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="demo/large.html"
				accessMode="explorer"
				initialState={{
					status: "text",
					content: `<html><body><p>${body}</p></body></html>`,
					sizeBytes: body.length + 32,
					contentType: "text/html",
				}}
			/>,
		);
		expect(html).toContain('data-testid="workspace-file-html"');
	});

	it("does not execute truncated HTML and falls back to plain text preview", () => {
		const html = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="demo/huge.html"
				accessMode="explorer"
				initialState={{
					status: "text",
					content: "<html><script>alert(1)</script></html>",
					sizeBytes: 3 * 1024 * 1024,
					contentType: "text/plain",
					truncated: true,
				}}
			/>,
		);
		expect(html).not.toContain('data-testid="workspace-file-html"');
		expect(html).toContain("Showing the first 2 MiB");
	});

	it("renders PDF with Fullscreen button and audio/video inline without Fullscreen", () => {
		const pdfHtml = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="docs/book.pdf"
				accessMode="explorer"
				initialState={{
					status: "media",
					kind: "pdf",
					url: "/workspace/explorer/files/docs/book.pdf?preview=1&token=t1",
					sizeBytes: 1200,
					contentType: "application/pdf",
				}}
			/>,
		);
		expect(pdfHtml).toContain('data-testid="workspace-file-pdf"');
		expect(pdfHtml).toContain("Fullscreen");

		const audioHtml = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="media/voice.flac"
				accessMode="explorer"
				initialState={{
					status: "media",
					kind: "audio",
					url: "/workspace/explorer/files/media/voice.flac?preview=1&token=t2",
					sizeBytes: 4096,
					contentType: "audio/flac",
				}}
			/>,
		);
		expect(audioHtml).toContain("<audio");
		expect(audioHtml).not.toContain("Fullscreen");

		const videoHtml = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="media/demo.webm"
				accessMode="explorer"
				initialState={{
					status: "media",
					kind: "video",
					url: "/workspace/explorer/files/media/demo.webm?preview=1&token=t3",
					sizeBytes: 8192,
					contentType: "video/webm",
				}}
			/>,
		);
		expect(videoHtml).toContain("<video");
		expect(videoHtml).not.toContain("Fullscreen");
	});

	it("renders read-only attachment viewer without workspace edit/copy/open-raw controls and hides Download when unavailable", () => {
		const html = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path={SAMPLE_ATTACHMENT.filename}
				accessMode="attachment"
				attachment={SAMPLE_ATTACHMENT}
				initialState={{
					status: "text",
					content: "<html><body><h1>Attachment</h1></body></html>",
					sizeBytes: 45,
					contentType: "text/html",
				}}
			/>,
		);
		expect(html).toContain("Chat attachment");
		expect(html).toContain('data-testid="workspace-file-html"');
		expect(html).toContain("Fullscreen");
		expect(html).toContain("Download");
		expect(html).not.toContain("Copy path");
		expect(html).not.toContain("Open raw");
		expect(html).not.toContain("Reveal in Files");

		const expiredHtml = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path={SAMPLE_ATTACHMENT.filename}
				accessMode="attachment"
				attachment={{ ...SAMPLE_ATTACHMENT, available: false }}
				initialState={{
					status: "error",
					title: "Attachment unavailable",
					message: "report.html has expired or is no longer available.",
				}}
			/>,
		);
		expect(expiredHtml).toContain("Attachment unavailable");
		expect(expiredHtml).not.toContain("Download attachment");

		// Markdown attachment must NOT resolve workspace relative paths
		const mdAttachmentHtml = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="notes.md"
				accessMode="attachment"
				attachment={{ ...SAMPLE_ATTACHMENT, filename: "notes.md", mime: "text/markdown" }}
				initialState={{
					status: "text",
					content: "See `src/index.ts` and [doc](README.md)",
					sizeBytes: 38,
					contentType: "text/markdown",
				}}
			/>,
		);
		expect(mdAttachmentHtml).not.toContain("/workspace/files/");
		expect(mdAttachmentHtml).not.toContain("?file=src");
	});
});

describe("attachment URL helpers & chat card navigation", () => {
	it("round-trips attachment & fullscreen deep links cleanly through filesLocation", () => {
		const href = attachmentHref("session_abc", "artifact_123");
		expect(href).toBe("/ui?files=1&session=session_abc&attachment=artifact_123");
		const search = new URL(href, "http://localhost").search;
		expect(parseAttachmentLocation(search)).toEqual({ sessionId: "session_abc", artifactId: "artifact_123" });
		expect(filesLocation(search)).toEqual({
			explorer: true,
			activeFile: undefined,
			activeAttachment: { sessionId: "session_abc", artifactId: "artifact_123" },
		});
		expect(filesLocation("?files=1&file=report%2Findex.html&fullscreen=1")).toEqual({
			explorer: true,
			activeFile: { path: "report/index.html" },
			fullscreen: true,
		});
		expect(attachmentInlineUrl("/sessions/s1/artifacts/a1/content?snapshot_event_seq=5")).toBe(
			"/sessions/s1/artifacts/a1/content?snapshot_event_seq=5&inline=1",
		);
		expect(parseAttachmentUrl("/sessions/session_abc/artifacts/artifact_123/content")).toEqual({
			sessionId: "session_abc",
			artifactId: "artifact_123",
		});
	});

	it("links chat attachment filename & inline image to Files while preserving explicit Download action", () => {
		const html = renderToStaticMarkup(
			<OrderedInputContent
				parts={[
					{
						type: "file",
						artifact_id: "artifact_pdf_1",
						filename: "guide.pdf",
						mime: "application/pdf",
						size_bytes: 2048,
						content_url: "/sessions/session_42/artifacts/artifact_pdf_1/content",
					},
					{
						type: "image",
						artifact_id: "artifact_img_1",
						filename: "shot.png",
						mime: "image/png",
						size_bytes: 512,
						width: 100,
						height: 100,
						detail: "auto",
						content_url: "/sessions/session_42/artifacts/artifact_img_1/content",
					},
				]}
			/>,
		);
		expect(html).toContain('href="/ui?files=1&amp;session=session_42&amp;attachment=artifact_pdf_1&amp;fullscreen=1"');
		expect(html).toContain('aria-label="Download guide.pdf"');
		expect(html).toContain('download="guide.pdf"');
		expect(html).toContain('href="/ui?files=1&amp;session=session_42&amp;attachment=artifact_img_1"');

		// Non-fullscreen file attachments keep standard Files jump without fullscreen=1
		const videoCardHtml = renderToStaticMarkup(
			<OrderedInputContent
				parts={[
					{
						type: "file",
						artifact_id: "artifact_vid_1",
						filename: "demo.webm",
						mime: "video/webm",
						size_bytes: 4096,
						content_url: "/sessions/session_42/artifacts/artifact_vid_1/content",
					},
				]}
			/>,
		);
		expect(videoCardHtml).toContain('href="/ui?files=1&amp;session=session_42&amp;attachment=artifact_vid_1"');
		expect(videoCardHtml).not.toContain("fullscreen=1");
	});

	it("preserves arbitrary Artifact URLs in Markdown instead of rewriting non-attachment artifacts", () => {
		const html = renderToStaticMarkup(
			<MessageContent
				text={[
					"Tool output: [generated.png](/sessions/session_42/artifacts/artifact_tool_img/content)",
					"Workspace video: [clip.webm](media/clip.webm)",
					"Workspace HTML: [report.html](reports/report.html)",
					"Workspace PDF: [spec.pdf](docs/spec.pdf)",
				].join("\n")}
			/>,
		);
		expect(html).toContain('href="/sessions/session_42/artifacts/artifact_tool_img/content"');
		expect(html).not.toContain("attachment=artifact_tool_img");
		expect(html).toContain('href="/ui?files=1&amp;file=media%2Fclip.webm"');
		expect(html).toContain('href="/ui?files=1&amp;file=reports%2Freport.html&amp;fullscreen=1"');
		expect(html).toContain('href="/ui?files=1&amp;file=docs%2Fspec.pdf&amp;fullscreen=1"');
	});

	it("bounds automatic media ticket recovery to a single attempt per failure episode and skips decode errors", () => {
		expect(
			canAttemptMediaTicketRecovery({
				explorer: true,
				hasExpiresAt: true,
				alreadyAttempted: false,
				mediaErrorCode: 4, // MEDIA_ERR_SRC_NOT_SUPPORTED (e.g. 403 expired ticket)
			}),
		).toBe(true);
		// Second consecutive error (even with a newly issued URL) must NOT retry again
		expect(
			canAttemptMediaTicketRecovery({
				explorer: true,
				hasExpiresAt: true,
				alreadyAttempted: true,
				mediaErrorCode: 4,
			}),
		).toBe(false);
		// Pure codec/decode errors (MEDIA_ERR_DECODE === 3) never trigger ticket renewal
		expect(
			canAttemptMediaTicketRecovery({
				explorer: true,
				hasExpiresAt: true,
				alreadyAttempted: false,
				mediaErrorCode: 3,
			}),
		).toBe(false);
		// Non-explorer (e.g. attachment) never triggers explorer media-token renewal
		expect(
			canAttemptMediaTicketRecovery({
				explorer: false,
				hasExpiresAt: true,
				alreadyAttempted: false,
				mediaErrorCode: 4,
			}),
		).toBe(false);
	});

	it("omits the size pill instead of rendering NaN MB when rejected media metadata lacks a finite size", () => {
		const html = renderToStaticMarkup(
			<WorkspaceFileViewerPage
				path="media/spoof.pdf"
				accessMode="explorer"
				initialState={{
					status: "binary",
					contentType: "application/pdf",
					sizeBytes: Number.NaN,
					reason: "This file does not appear to be a valid PDF document. Download this file to open it.",
					isImage: false,
				}}
			/>,
		);
		expect(html).not.toContain("NaN");
		expect(html).not.toContain("workspace-file-pill-size");
	});
});
