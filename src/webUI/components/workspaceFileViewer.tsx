import { WorkspaceImageViewer } from "./workspaceImageViewer";
import { useWorkspaceEdit, type EditProps } from "../files/useWorkspaceEdit";
import { Check, Code2, Copy, Download, ExternalLink, Eye, FileText, Info, LocateFixed, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { downloadFile } from "../files/explorerClient";
import { loadPreview, previewMode, type Preview } from "../files/filePreview";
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
const SVG_RASTER_MAX_EDGE = 4096;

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
	accessMode?: "reference" | "explorer";
	treeToggle?: ReactNode;
	chatLink?: ReactNode;
	workspaceName?: string;
	onReload?: () => void;
	onReveal?: (path: string) => void;
	onDirectory?: (path: string) => void;
};

export function WorkspaceFileViewerPage(props: ViewerProps) {
	const [revision, setRevision] = useState(0);
	return <WorkspaceFileViewer reload={() => {
		props.onReload?.();
		setRevision(value => value + 1);
	}} key={JSON.stringify([props.accessMode, props.path, props.line, revision])} {...props} />;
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

function WorkspaceFileViewer({ path, line, accessMode, initialState, treeToggle, chatLink, workspaceName, onDirectory, onReveal, reload, ...editProps }: ViewerProps & { reload(): void }) {
	const explorer = accessMode === "explorer";
	const valid = explorer
		? path.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\\"))
		: isBareWorkspaceFileReference(path);
	const parts = path.split("/");
	const filename = parts.at(-1) || "File";
	const language = workspaceFileLanguage(path);
	const extension = workspaceFileExtension(path);
	const markdown = MARKDOWN_EXTENSIONS.has(extension);
	const svg = extension === "svg";
	const [source, setSource] = useState(line !== undefined);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState("");
	const [state, setState] = useState<Preview>(initialState ?? (valid ? { status: "loading" } : {
		status: "error", title: "Invalid workspace file path", message: "Only normalized relative paths inside the current workspace can be opened.",
	}));
	const edit = useWorkspaceEdit(path, explorer && valid, state, setState, reload, editProps);
	const mode = useMemo(() => state.status === "text" ? previewMode(state.content, state.sizeBytes, state.truncated) : "normal", [state]);
	const svgContent = svg && state.status === "text" && mode === "normal" && state.content.trim().length > 0 ? state.content : undefined;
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
	const renderable = (markdown && state.status === "text" && mode === "normal") || Boolean(svgContent);

	useEffect(() => { document.title = `${filename} · ${workspaceName || "Nimblings"}`; }, [filename, workspaceName]);
	useEffect(() => {
		if (!valid || initialState) return;
		const controller = new AbortController();
		let imageUrl: string | undefined;
		setState({ status: "loading" });
		void loadPreview(path, explorer, controller.signal, line).then(result => {
			if (result.status === "binary" && result.imageUrl?.startsWith("blob:")) imageUrl = result.imageUrl;
			if (!controller.signal.aborted) setState(result);
			else if (imageUrl) URL.revokeObjectURL(imageUrl);
		}).catch((cause: unknown) => {
			if (!controller.signal.aborted) setState({ status: "error", title: "Could not load file", message: String(cause) });
		});
		return () => {
			controller.abort();
			if (imageUrl) URL.revokeObjectURL(imageUrl);
		};
	}, [valid, initialState, path, explorer, line]);

	async function action(kind: "copy" | "download") {
		setError("");
		try {
			if (kind === "download") return await downloadFile(path);
			await navigator.clipboard.writeText(path);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}

	return (
		<div className={edit.editor ? "workspace-file-page is-editing" : "workspace-file-page"}>
			<header className="workspace-file-header">
				<div className="workspace-file-identity">
					{chatLink}
					{treeToggle ?? <FileText size={16} aria-hidden="true" />}
					<span className="workspace-file-path" title={path}>
						{onDirectory && valid ? <>
							<span className="workspace-file-ancestors">
								<button type="button" onClick={() => onDirectory("")}>{workspaceName || "Workspace"}</button>
								{parts.slice(0, -1).map((name, index) => {
									const dir = parts.slice(0, index + 1).join("/");
									return <span key={dir}> / <button type="button" onClick={() => onDirectory(dir)}>{name}</button></span>;
								})}
							</span>
							<span className="workspace-file-sep" aria-hidden="true">/</span>
							<strong className="workspace-file-filename">{filename}</strong>
						</> : path || "(empty path)"}
					</span>
					{line && <span className="workspace-file-pill">L{line}</span>}
					{"sizeBytes" in state && <span className="workspace-file-pill workspace-file-pill-size">{formatByteSize(state.sizeBytes)}</span>}
					{language && <span className="workspace-file-pill workspace-file-pill-lang">{language}</span>}
				</div>
				{valid && <div className="workspace-file-actions">
					{explorer && onReveal && <button type="button" className="workspace-file-action" title="Reveal in Files"
						aria-label="Reveal in Files" onClick={() => onReveal(path)}><LocateFixed size={15} /></button>}
					{edit.controls}
					{!edit.editor && <>
						{renderable &&
							<button type="button" className="workspace-file-action" onClick={() => setSource(value => !value)}>
								{source ? <Eye size={14} /> : <Code2 size={14} />}<span>{source ? "Rendered" : "Source"}</span>
							</button>}
						<button type="button" className="workspace-file-action" title="Reload file" onClick={reload}><RefreshCw size={14} /><span>Reload</span></button>
						<button type="button" className="workspace-file-action" title="Copy workspace path" onClick={() => void action("copy")}>
							{copied ? <Check size={14} /> : <Copy size={14} />}<span>{copied ? "Copied" : "Copy path"}</span>
						</button>
						{explorer ? (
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
			{edit.banner}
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
				: mode !== "normal" ? <section className="files-plain-wrap" data-preview={mode}>
					<p className="files-notice"><Info size={15} aria-hidden="true" /><span>{state.firstLine ? `Showing an excerpt from line ${state.firstLine}. Download for the full file.` : state.truncated ? "Showing the first 2 MiB. Download for the full file." : "Plain text preview for a large file."}</span></p>
					<pre className="files-plain">{plainText(state.content, state.firstLine ? 1 : line)}</pre>
				</section>
				: markdown && !source ? (
					<article className="workspace-file-markdown"><MessageContent text={state.content} baseDir={parentDirOf(path)} explorer={explorer} /></article>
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
