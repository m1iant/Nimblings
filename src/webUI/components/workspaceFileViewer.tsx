import { DeleteAttachmentButton } from "../files/deleteAttachmentButton";
import type { SessionAttachmentItemDTO } from "../../server";
import { WorkspaceImageViewer } from "./workspaceImageViewer";
import { useWorkspaceEdit, type EditProps } from "../files/useWorkspaceEdit";
import { Check, Code2, Copy, Download, ExternalLink, Eye, FileText, Info, LocateFixed, Maximize2, Minimize2, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { downloadFile, requestExplorerMediaToken } from "../files/explorerClient";
import { loadAttachmentPreview, loadPreview, previewMode, revokePreviewUrl, type Preview } from "../files/filePreview";
import {
	isBareWorkspaceFileReference,
	workspaceFileExtension,
	workspaceFileLanguage,
	workspaceFileRawUrl,
} from "./markdownWorkspaceFileReferences";
import { MessageContent } from "./messageMarkdown";
import { SourceCodeViewer } from "./sourceCodeViewer";
import "./workspace-file-viewer.css";

const MARKDOWN_EXTENSIONS = new Set(["md", "mdx"]);
const HTML_EXTENSIONS = new Set(["html", "htm"]);
const SVG_RASTER_MAX_EDGE = 4096;
const SANDBOXED_HTML_CSP =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'";

export function canAttemptMediaTicketRecovery(input: {
	explorer: boolean;
	hasExpiresAt: boolean;
	alreadyAttempted: boolean;
	mediaErrorCode?: number;
}): boolean {
	// MediaError.MEDIA_ERR_DECODE === 3: pure decoding failure will not be fixed by renewing a ticket.
	if (input.mediaErrorCode === 3) return false;
	return input.explorer && input.hasExpiresAt && !input.alreadyAttempted;
}

export function buildSandboxedHtmlPreview(rawHtml: string): string {
	const meta = `<meta http-equiv="Content-Security-Policy" content="${SANDBOXED_HTML_CSP}">`;
	const withoutBom = rawHtml.startsWith("\uFEFF") ? rawHtml.slice(1) : rawHtml;
	// Strip only an ASCII-whitespace-prefixed DOCTYPE and always prepend a fixed
	// trusted prefix so ZERO untrusted bytes ever precede the CSP meta element.
	const content = withoutBom.replace(/^[\t\n\f\r ]*<!doctype\b[^>]*>/i, "");
	return `<!doctype html><head>${meta}</head>${content}`;
}

type SvgPreviewState =
	| { status: "idle" }
	| { status: "ready"; url: string; width: number; height: number }
	| { status: "error"; message: string };

export type WorkspaceFileViewerTarget = {
	path: string;
	line?: number;
};
export type WorkspaceFileViewerState = Preview;
export function parseWorkspaceFileViewerLocation(
	search: string,
): WorkspaceFileViewerTarget | undefined {
	const params = new URLSearchParams(search);
	const rawFile = params.get("file");
	if (rawFile === null) return undefined;
	const path = params.get("files") === "1" ? rawFile : rawFile.trim();
	const rawLine = params.get("line");
	let line: number | undefined;
	if (rawLine !== null && rawLine.trim().length > 0) {
		if (/^[1-9][0-9]*$/.test(rawLine.trim())) {
			const parsed = Number.parseInt(rawLine.trim(), 10);
			if (Number.isSafeInteger(parsed) && parsed >= 1) line = parsed;
		}
	}
	return { path, ...(line !== undefined ? { line } : {}) };
}

type ViewerProps = WorkspaceFileViewerTarget & EditProps & {
	initialState?: Preview;
	initialFullscreen?: boolean;
	onExitInitialFullscreen?: () => void;
	accessMode?: "reference" | "explorer" | "attachment";
	attachment?: SessionAttachmentItemDTO;
	attachmentSessionId?: string;
	onAttachmentDeleted?: (id: string) => void;
	onAttachmentUnavailable?: (artifactId: string) => void;
	treeToggle?: ReactNode;
	chatLink?: ReactNode;
	workspaceName?: string;
	onReload?: () => void;
	onReveal?: (path: string) => void;
	onDirectory?: (path: string) => void;
};

export function WorkspaceFileViewerPage(props: ViewerProps) {
	const [revision, setRevision] = useState(0);
	const identityKey = props.accessMode === "attachment"
		? JSON.stringify(["attachment", props.attachment?.artifact_id, props.attachment?.content_url, revision])
		: JSON.stringify([props.accessMode, props.path, props.line, revision]);
	return <WorkspaceFileViewer reload={() => {
		props.onReload?.();
		setRevision(value => value + 1);
	}} key={identityKey} {...props} />;
}

function plainText(content: string, line?: number) {
	if (!line) return content;
	let start = 0;
	for (let n = 1; n < line; n++) {
		start = content.indexOf("\n", start) + 1;
		if (!start) return content;
	}
	const next = content.indexOf("\n", start);
	const end = next < 0 ? content.length : next;
	return <>{content.slice(0, start)}<mark ref={node => node?.scrollIntoView?.({ block: "center" })}>{content.slice(start, end)}</mark>{content.slice(end)}</>;
}

function WorkspaceFileViewer({
	path,
	line,
	accessMode,
	attachment,
	attachmentSessionId,
	onAttachmentDeleted,
	onAttachmentUnavailable,
	initialState,
	initialFullscreen,
	onExitInitialFullscreen,
	treeToggle,
	chatLink,
	workspaceName,
	onDirectory,
	onReveal,
	reload,
	...editProps
}: ViewerProps & { reload(): void }) {
	const isAttachment = accessMode === "attachment";
	const explorer = accessMode === "explorer";
	const displayPath = isAttachment ? (attachment?.filename ?? path) : path;
	const valid = isAttachment
		? Boolean(attachment)
		: explorer
			? path.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\\"))
			: isBareWorkspaceFileReference(path);
	const parts = displayPath.split("/");
	const filename = isAttachment ? (attachment?.filename || "Attachment") : (parts.at(-1) || "File");
	const language = workspaceFileLanguage(filename);
	const extension = workspaceFileExtension(filename);
	const markdown = MARKDOWN_EXTENSIONS.has(extension);
	const html = HTML_EXTENSIONS.has(extension);
	const svg = extension === "svg";
	const [source, setSource] = useState(line !== undefined);
	const [fullscreen, setFullscreen] = useState(false);
	const [mediaError, setMediaError] = useState("");
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState("");
	const pageRef = useRef<HTMLDivElement>(null);
	const fullscreenButtonRef = useRef<HTMLButtonElement>(null);
	const initialFullscreenApplied = useRef(false);
	const onExitInitialFullscreenRef = useRef(onExitInitialFullscreen);
	onExitInitialFullscreenRef.current = onExitInitialFullscreen;
	const mediaRecoveryAttempted = useRef(false);
	const mediaRefreshController = useRef<AbortController | null>(null);
	const pendingMediaRestore = useRef<{ currentTime: number; paused: boolean; volume: number; playbackRate: number; version?: string } | null>(null);
	const onUnavailableRef = useRef(onAttachmentUnavailable);
	onUnavailableRef.current = onAttachmentUnavailable;
	const [state, setState] = useState<Preview>(initialState ?? (valid ? { status: "loading" } : {
		status: "error",
		title: isAttachment ? "Attachment not found" : "Invalid workspace file path",
		message: isAttachment
			? "This attachment could not be found in the current session."
			: "Only normalized relative paths inside the current workspace can be opened.",
	}));
	const edit = useWorkspaceEdit(path, explorer && valid, state, setState, reload, editProps);
	const mode = useMemo(() => state.status === "text" ? previewMode(state.content, state.sizeBytes, state.truncated) : "normal", [state]);
	const svgContent = svg && state.status === "text" && mode === "normal" && state.content.trim().length > 0 ? state.content : undefined;
	const htmlContent = html && state.status === "text" && !state.truncated && !line && state.content.trim().length > 0 ? state.content : undefined;
	const sandboxedHtml = useMemo(() => htmlContent ? buildSandboxedHtmlPreview(htmlContent) : undefined, [htmlContent]);
	const [svgPreview, setSvgPreview] = useState<SvgPreviewState>({ status: "idle" });

	useEffect(() => {
		if (!svgContent) {
			setSvgPreview({ status: "idle" });
			return;
		}
		setSvgPreview({ status: "idle" });
		let cancelled = false;
		let pngUrl: string | undefined;
		// Load the raw SVG strictly through a detached Image, revoke the SVG blob
		// immediately, and expose only a rasterized image/png blob URL to the DOM.
		const rawSvgUrl = URL.createObjectURL(new Blob([svgContent], { type: "image/svg+xml" }));
		let rawRevoked = false;
		const revokeRaw = () => {
			if (!rawRevoked) {
				rawRevoked = true;
				URL.revokeObjectURL(rawSvgUrl);
			}
		};
		const img = new Image();
		img.onload = () => {
			revokeRaw();
			if (cancelled) return;
			try {
				const width = img.naturalWidth || 300;
				const height = img.naturalHeight || 150;
				const dpr = Math.min(3, Math.max(2, window.devicePixelRatio || 1));
				const scale = Math.min(dpr, SVG_RASTER_MAX_EDGE / Math.max(1, width), SVG_RASTER_MAX_EDGE / Math.max(1, height));
				const canvas = document.createElement("canvas");
				canvas.width = Math.max(1, Math.round(width * scale));
				canvas.height = Math.max(1, Math.round(height * scale));
				const ctx = canvas.getContext("2d");
				if (!ctx) {
					setSvgPreview({ status: "error", message: "SVG raster preview is unavailable in this browser." });
					return;
				}
				ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
				canvas.toBlob(blob => {
					if (cancelled) return;
					if (!blob) {
						setSvgPreview({ status: "error", message: "Could not render this SVG as an image." });
						return;
					}
					try {
						pngUrl = URL.createObjectURL(blob);
						setSvgPreview({ status: "ready", url: pngUrl, width, height });
					} catch {
						setSvgPreview({ status: "error", message: "Could not render this SVG as an image." });
					}
				}, "image/png");
			} catch {
				if (!cancelled) {
					setSvgPreview({ status: "error", message: "Could not render this SVG as an image." });
				}
			}
		};
		img.onerror = () => {
			revokeRaw();
			if (!cancelled) {
				setSvgPreview({ status: "error", message: "This SVG could not be rendered as an image. Switch to Source to inspect the markup." });
			}
		};
		img.src = rawSvgUrl;
		return () => {
			cancelled = true;
			img.onload = null;
			img.onerror = null;
			revokeRaw();
			if (pngUrl) URL.revokeObjectURL(pngUrl);
		};
	}, [svgContent]);

	const renderable = (markdown && state.status === "text" && mode === "normal")
		|| Boolean(svgContent)
		|| Boolean(htmlContent);
	const isPdfMedia = state.status === "media" && state.kind === "pdf";
	const canFullscreen = !edit.editor && ((Boolean(htmlContent) && !source) || isPdfMedia);

	useEffect(() => {
		if (initialFullscreen && canFullscreen && !initialFullscreenApplied.current) {
			initialFullscreenApplied.current = true;
			setFullscreen(true);
		}
	}, [initialFullscreen, canFullscreen]);

	useEffect(() => {
		if (!canFullscreen && fullscreen) {
			setFullscreen(false);
			if (typeof document !== "undefined" && document.fullscreenElement === pageRef.current) {
				void document.exitFullscreen?.().catch(() => {});
			}
			onExitInitialFullscreenRef.current?.();
		}
	}, [canFullscreen, fullscreen]);

	useEffect(() => {
		if (typeof document === "undefined") return;
		function onFullscreenChange() {
			if (document.fullscreenElement !== pageRef.current) {
				setFullscreen((current) => {
					if (current) {
						onExitInitialFullscreenRef.current?.();
						window.requestAnimationFrame(() => fullscreenButtonRef.current?.focus());
					}
					return false;
				});
			}
		}
		document.addEventListener("fullscreenchange", onFullscreenChange);
		return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
	}, []);

	function exitFullscreen() {
		setFullscreen(false);
		if (typeof document !== "undefined" && document.fullscreenElement === pageRef.current) {
			void document.exitFullscreen?.().catch(() => {});
		}
		onExitInitialFullscreenRef.current?.();
		window.requestAnimationFrame(() => fullscreenButtonRef.current?.focus());
	}

	function toggleFullscreen() {
		if (fullscreen) {
			exitFullscreen();
			return;
		}
		setFullscreen(true);
		const element = pageRef.current;
		if (element && typeof element.requestFullscreen === "function") {
			void element.requestFullscreen().catch(() => {
				// Fallback to CSS fixed overlay when native Fullscreen API is unavailable.
			});
		}
	}

	useEffect(() => {
		if (!fullscreen) return;
		function onKeyDown(event: KeyboardEvent) {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			exitFullscreen();
		}
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [fullscreen]);

	const attachmentId = attachment?.artifact_id;
	const attachmentFilename = attachment?.filename;
	const attachmentMime = attachment?.mime;
	const attachmentSizeBytes = attachment?.size_bytes;
	const attachmentContentUrl = attachment?.content_url;
	const attachmentAvailable = attachment?.available;
	const deleted = attachment?.unavailable_reason === "deleted";

	useEffect(() => { document.title = `${filename} · ${workspaceName || "Nimblings"}`; }, [filename, workspaceName]);
	useEffect(() => {
		if (!valid || initialState) return;
		if (deleted) {
			setState({ status: "error", title: "Deleted", message: "This attachment was permanently deleted." });
			return;
		}
		const controller = new AbortController();
		let ownedPreview: Preview | undefined;
		mediaRefreshController.current?.abort();
		mediaRefreshController.current = null;
		mediaRecoveryAttempted.current = false;
		pendingMediaRestore.current = null;
		setMediaError("");
		setState({ status: "loading" });
		const request =
			isAttachment && attachmentId && attachmentFilename && attachmentMime !== undefined && attachmentSizeBytes !== undefined && attachmentContentUrl && attachmentAvailable !== undefined
				? loadAttachmentPreview(
						{
							filename: attachmentFilename,
							mime: attachmentMime,
							size_bytes: attachmentSizeBytes,
							content_url: attachmentContentUrl,
							available: attachmentAvailable,
						},
						controller.signal,
					)
				: loadPreview(path, explorer, controller.signal, line);
		void request.then(result => {
			if (controller.signal.aborted) {
				revokePreviewUrl(result);
				return;
			}
			ownedPreview = result;
			if (isAttachment && attachmentId && result.status === "error" && result.title === "Attachment unavailable") {
				onUnavailableRef.current?.(attachmentId);
			}
			setState(result);
		}).catch((cause: unknown) => {
			if (!controller.signal.aborted) setState({ status: "error", title: "Could not load file", message: String(cause) });
		});
		return () => {
			controller.abort();
			mediaRefreshController.current?.abort();
			mediaRefreshController.current = null;
			revokePreviewUrl(ownedPreview);
		};
	}, [
		valid,
		initialState,
		path,
		explorer,
		line,
		isAttachment,
		attachmentId,
		attachmentFilename,
		attachmentMime,
		attachmentSizeBytes,
		attachmentContentUrl,
		attachmentAvailable,
		deleted,
	]);

	async function action(kind: "copy" | "download") {
		setError("");
		try {
			if (kind === "download") {
				if (isAttachment && attachment) {
					const link = document.createElement("a");
					link.href = attachment.content_url;
					link.download = attachment.filename;
					link.referrerPolicy = "no-referrer";
					document.body.append(link);
					try { link.click(); } finally { link.remove(); }
					return;
				}
				return await downloadFile(path);
			}
			await navigator.clipboard.writeText(path);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}

	function handleMediaPlaybackError(
		element: HTMLMediaElement,
		fallbackMessage: string,
	) {
		if (
			canAttemptMediaTicketRecovery({
				explorer,
				hasExpiresAt: state.status === "media" && Boolean(state.expiresAt),
				alreadyAttempted: mediaRecoveryAttempted.current,
				mediaErrorCode: element.error?.code,
			}) &&
			state.status === "media"
		) {
			mediaRecoveryAttempted.current = true;
			const previousVersion = state.version;
			pendingMediaRestore.current = {
				currentTime: Number.isFinite(element.currentTime) ? element.currentTime : 0,
				paused: element.paused,
				volume: element.volume,
				playbackRate: element.playbackRate,
				version: previousVersion,
			};
			mediaRefreshController.current?.abort();
			const controller = new AbortController();
			mediaRefreshController.current = controller;
			void requestExplorerMediaToken(path, controller.signal).then((refreshed) => {
				if (controller.signal.aborted) return;
				if (refreshed.ok && refreshed.data.kind !== "image" && refreshed.data.url !== state.url) {
					if (previousVersion && refreshed.data.version !== previousVersion) {
						pendingMediaRestore.current = null;
					}
					setState({
						status: "media",
						kind: refreshed.data.kind,
						url: refreshed.data.url,
						sizeBytes: refreshed.data.size_bytes,
						contentType: refreshed.data.mime,
						version: refreshed.data.version,
						expiresAt: refreshed.data.expires_at,
					});
					return;
				}
				pendingMediaRestore.current = null;
				setMediaError(fallbackMessage);
			}).catch(() => {
				if (controller.signal.aborted) return;
				pendingMediaRestore.current = null;
				setMediaError(fallbackMessage);
			});
			return;
		}
		setMediaError(fallbackMessage);
	}

	function restoreRefreshedMedia(element: HTMLMediaElement) {
		const saved = pendingMediaRestore.current;
		if (!saved) return;
		pendingMediaRestore.current = null;
		try {
			element.volume = saved.volume;
			element.playbackRate = saved.playbackRate;
			if (saved.currentTime > 0 && Number.isFinite(element.duration)) {
				element.currentTime = Math.min(saved.currentTime, element.duration);
			}
			if (!saved.paused) {
				void element.play().catch(() => {});
			}
		} catch {
			// Best-effort state restore after ticket refresh.
		}
	}

	function handleMediaPlaying() {
		// Reset recovery budget only after actual playback succeeds.
		mediaRecoveryAttempted.current = false;
	}

	const pageClass = [
		"workspace-file-page",
		edit.editor ? "is-editing" : "",
		fullscreen ? "is-fullscreen" : "",
		((Boolean(htmlContent) && !source) || isPdfMedia) && !edit.editor ? "is-embedded-frame" : "",
	].filter(Boolean).join(" ");

	return (
		<div ref={pageRef} className={pageClass} data-fullscreen={fullscreen ? "true" : undefined}>
			<header className="workspace-file-header">
				<div className="workspace-file-identity">
					{!fullscreen && chatLink}
					{!fullscreen && (treeToggle ?? <FileText size={16} aria-hidden="true" />)}
					<span className="workspace-file-path" title={displayPath}>
						{!isAttachment && onDirectory && valid ? <>
							<span className="workspace-file-ancestors">
								<button type="button" onClick={() => onDirectory("")}>{workspaceName || "Workspace"}</button>
								{parts.slice(0, -1).map((name, index) => {
									const dir = parts.slice(0, index + 1).join("/");
									return <span key={dir}> / <button type="button" onClick={() => onDirectory(dir)}>{name}</button></span>;
								})}
							</span>
							<span className="workspace-file-sep" aria-hidden="true">/</span>
							<strong className="workspace-file-filename">{filename}</strong>
						</> : isAttachment ? <strong className="workspace-file-filename">{filename}</strong> : displayPath || "(empty path)"}
					</span>
					{isAttachment && <span className="workspace-file-pill workspace-file-pill-attachment">{deleted ? "Deleted" : "Chat attachment"}</span>}
					{!isAttachment && line && <span className="workspace-file-pill">L{line}</span>}
					{"sizeBytes" in state && Number.isFinite(state.sizeBytes) && state.sizeBytes >= 0 && (
						<span className="workspace-file-pill workspace-file-pill-size">{formatByteSize(state.sizeBytes)}</span>
					)}
					{language && <span className="workspace-file-pill workspace-file-pill-lang">{language}</span>}
				</div>
				{valid && <div className="workspace-file-actions">
					{!fullscreen && explorer && onReveal && <button type="button" className="workspace-file-action" title="Reveal in Files"
						aria-label="Reveal in Files" onClick={() => onReveal(path)}><LocateFixed size={15} /></button>}
					{!isAttachment && !fullscreen && edit.controls}
					{!edit.editor && <>
						{canFullscreen && (
							<button
								ref={fullscreenButtonRef}
								type="button"
								className="workspace-file-action workspace-file-action-primary"
								title={fullscreen ? "Exit fullscreen (Esc)" : "Fullscreen preview"}
								aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen preview"}
								onClick={toggleFullscreen}
							>
								{fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
								<span>{fullscreen ? "Exit fullscreen" : "Fullscreen"}</span>
							</button>
						)}
						{renderable &&
							<button type="button" className="workspace-file-action" onClick={() => {
								if (fullscreen) toggleFullscreen();
								setSource(value => !value);
							}}>
								{source ? <Eye size={14} /> : <Code2 size={14} />}<span>{source ? "Rendered" : "Source"}</span>
							</button>}
						{!fullscreen && <button type="button" className="workspace-file-action" title="Reload file" onClick={reload}><RefreshCw size={14} /><span>Reload</span></button>}
						{!isAttachment && !fullscreen && <button type="button" className="workspace-file-action" title="Copy workspace path" onClick={() => void action("copy")}>
							{copied ? <Check size={14} /> : <Copy size={14} />}<span>{copied ? "Copied" : "Copy path"}</span>
						</button>}
						{isAttachment && attachment?.available && attachmentSessionId &&
							<DeleteAttachmentButton item={attachment} sessionId={attachmentSessionId} onDeleted={onAttachmentDeleted} />}
						{isAttachment ? (
							attachment?.available && state.status !== "error" ? (
								<button type="button" className={`workspace-file-action${state.status === "binary" && !state.isImage ? " workspace-file-action-primary" : ""}`}
									title="Download attachment" onClick={() => void action("download")}><Download size={14} /><span>Download</span></button>
							) : null
						) : explorer ? (
							<button type="button" className={`workspace-file-action${state.status === "binary" && !state.isImage ? " workspace-file-action-primary" : ""}`}
								title="Download file" onClick={() => void action("download")}><Download size={14} /><span>Download</span></button>
						) : <>
							<a className="workspace-file-action" href={workspaceFileRawUrl(path)} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} /><span>Open raw</span></a>
							<a className="workspace-file-action" href={workspaceFileRawUrl(path, { download: true })} download={filename}><Download size={14} /><span>Download</span></a>
						</>}
					</>}
				</div>}
				{error && <span role="alert">{error}</span>}
			</header>
			{!isAttachment && edit.banner}
			<main className="workspace-file-body">
				{edit.editor || (state.status === "loading" ? <section className="workspace-file-state" role="status">Loading {filename}…</section>
				: state.status === "error" ? <section className="workspace-file-state" role="alert"><h2>{state.title}</h2><p>{state.message}</p></section>
				: state.status === "binary" ? state.isImage && state.imageUrl
					? <WorkspaceImageViewer key={state.imageUrl} src={state.imageUrl} alt={filename} />
					: <section className="workspace-file-state">
						<FileText size={22} className="workspace-file-state-icon" aria-hidden="true" />
						<h2>{filename}</h2>
						<p>{state.reason}</p>
					</section>
				: state.status === "media" ? (
					state.kind === "pdf" ? (
						<iframe
							className="workspace-file-pdf"
							data-testid="workspace-file-pdf"
							src={state.url}
							title={filename}
						/>
					) : mediaError ? (
						<section className="workspace-file-state" role="alert">
							<FileText size={22} className="workspace-file-state-icon" aria-hidden="true" />
							<h2>{filename}</h2>
							<p>{mediaError}</p>
						</section>
					) : state.kind === "video" ? (
						<div className="workspace-file-player" data-testid="workspace-file-video">
							<video
								className="workspace-file-video"
								controls
								preload="metadata"
								src={state.url}
								onLoadedMetadata={(event) => restoreRefreshedMedia(event.currentTarget)}
								onPlaying={handleMediaPlaying}
								onError={(event) =>
									handleMediaPlaybackError(
										event.currentTarget,
										"This video format cannot be played in this browser. Download this file to open it.",
									)
								}
							/>
						</div>
					) : (
						<div className="workspace-file-player workspace-file-audio-wrap" data-testid="workspace-file-audio">
							<FileText size={22} className="workspace-file-state-icon" aria-hidden="true" />
							<strong>{filename}</strong>
							<audio
								className="workspace-file-audio"
								controls
								preload="metadata"
								src={state.url}
								onLoadedMetadata={(event) => restoreRefreshedMedia(event.currentTarget)}
								onPlaying={handleMediaPlaying}
								onError={(event) =>
									handleMediaPlaybackError(
										event.currentTarget,
										"This audio format cannot be played in this browser. Download this file to open it.",
									)
								}
							/>
						</div>
					)
				)
				: htmlContent && sandboxedHtml && !source ? (
					<iframe
						className="workspace-file-html"
						data-testid="workspace-file-html"
						sandbox="allow-scripts"
						referrerPolicy="no-referrer"
						title={filename}
						srcDoc={sandboxedHtml}
					/>
				) : mode !== "normal" ? <section className="files-plain-wrap" data-preview={mode}>
					<p className="files-notice"><Info size={15} aria-hidden="true" /><span>{state.firstLine ? `Showing an excerpt from line ${state.firstLine}. Download for the full file.` : state.truncated ? "Showing the first 2 MiB. Download for the full file." : "Plain text preview for a large file."}</span></p>
					<pre className="files-plain">{plainText(state.content, state.firstLine ? 1 : line)}</pre>
				</section>
				: markdown && !source ? (
					<article className="workspace-file-markdown">
						<MessageContent
							text={state.content}
							baseDir={isAttachment ? undefined : parentDirOf(path)}
							explorer={explorer}
							resolveWorkspaceReferences={!isAttachment}
						/>
					</article>
				) : svgContent && !source ? (
					svgPreview.status === "ready" ? (
						<WorkspaceImageViewer key={svgPreview.url} src={svgPreview.url} alt={filename}
							displaySize={{ width: svgPreview.width, height: svgPreview.height }}
							onDecodeError={() => setSvgPreview({ status: "error", message: "This SVG could not be rendered as an image. Switch to Source to inspect the markup." })} />
					) : svgPreview.status === "error" ? (
						<div className="workspace-file-state" role="alert">
							<h2>SVG preview unavailable</h2>
							<p>{svgPreview.message}</p>
							<button type="button" className="workspace-file-action" onClick={() => setSource(true)}>
								<Code2 size={14} /><span>View source</span>
							</button>
						</div>
					) : <div className="workspace-file-state" role="status">Rendering SVG preview…</div>
				) : <div className="workspace-file-code"><SourceCodeViewer code={state.content} language={language} highlightLine={line} /></div>)}
			</main>
		</div>
	);
}

function parentDirOf(path: string): string | undefined {
	const slash = path.lastIndexOf("/");
	return slash > 0 ? path.slice(0, slash) : undefined;
}
function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
