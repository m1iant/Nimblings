import { Check, Code2, Copy, Download, ExternalLink, Eye, FileText } from "lucide-react";
import { useEffect, useState } from "react";
import {
	isBareWorkspaceFileReference,
	workspaceFileExtension,
	workspaceFileLanguage,
	workspaceFileRawUrl,
} from "./markdownWorkspaceFileReferences";
import { MessageContent } from "./messageMarkdown";
import { SourceCodeViewer } from "./sourceCodeViewer";
import "./workspace-file-viewer.css";

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(["svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp"]);
const MARKDOWN_EXTENSIONS = new Set(["md", "mdx"]);

export type WorkspaceFileViewerTarget = {
	path: string;
	line?: number;
};

export type WorkspaceFileViewerState =
	| { status: "loading" }
	| { status: "error"; title: string; message: string }
	| { status: "binary"; sizeBytes: number; contentType: string; reason: string; isImage: boolean }
	| { status: "text"; content: string; sizeBytes: number; contentType: string };

export function parseWorkspaceFileViewerLocation(
	search: string,
): WorkspaceFileViewerTarget | undefined {
	const params = new URLSearchParams(search);
	const rawFile = params.get("file");
	if (rawFile === null) return undefined;
	const trimmed = rawFile.trim();
	const rawLine = params.get("line");
	let line: number | undefined;
	if (rawLine !== null && rawLine.trim().length > 0) {
		if (/^[1-9][0-9]*$/.test(rawLine.trim())) {
			const parsed = Number.parseInt(rawLine.trim(), 10);
			if (Number.isSafeInteger(parsed) && parsed >= 1) line = parsed;
		}
	}
	return { path: trimmed, ...(line !== undefined ? { line } : {}) };
}

export function WorkspaceFileViewerPage(props: {
	path: string;
	line?: number;
	initialState?: WorkspaceFileViewerState;
}) {
	const validPath = isBareWorkspaceFileReference(props.path);
	const ext = validPath ? workspaceFileExtension(props.path) : "";
	const isMarkdown = MARKDOWN_EXTENSIONS.has(ext);
	const isImage = IMAGE_EXTENSIONS.has(ext);
	const [showMarkdownSource, setShowMarkdownSource] = useState(
		() => props.line !== undefined,
	);
	const [copied, setCopied] = useState(false);
	const [state, setState] = useState<WorkspaceFileViewerState>(() =>
		props.initialState
			? props.initialState
			: validPath
				? { status: "loading" }
				: {
						status: "error",
						title: "Invalid workspace file path",
						message: "Only normalized relative paths inside the current workspace can be opened.",
					},
	);

	const rawUrl = validPath ? workspaceFileRawUrl(props.path) : undefined;
	const downloadUrl = validPath
		? workspaceFileRawUrl(props.path, { download: true })
		: undefined;
	const filename = props.path.split("/").at(-1) || "File";

	useEffect(() => {
		if (typeof document !== "undefined") {
			document.title = `${filename} · Nimblings`;
		}
	}, [filename]);

	useEffect(() => {
		if (props.initialState || !validPath || !rawUrl) return;
		const controller = new AbortController();
		setState({ status: "loading" });

		void (async () => {
			try {
				const response = await fetch(rawUrl, { signal: controller.signal });
				if (!response.ok) {
					const title =
						response.status === 404
							? "File not found"
							: response.status === 403
								? "Access restricted"
								: `Could not open file (HTTP ${response.status})`;
					const message =
						response.status === 404
							? `${props.path} does not exist in the current workspace.`
							: response.status === 403
								? "This workspace path is protected and cannot be served."
								: `The server returned HTTP ${response.status}.`;
					setState({ status: "error", title, message });
					return;
				}

				const contentType = response.headers.get("content-type") ?? "application/octet-stream";
				const contentLengthHeader = response.headers.get("content-length");
				const declaredSize =
					contentLengthHeader && /^\d+$/.test(contentLengthHeader)
						? Number.parseInt(contentLengthHeader, 10)
						: undefined;

				if (isImage && props.line === undefined) {
					setState({
						status: "binary",
						sizeBytes: declaredSize ?? 0,
						contentType,
						reason: "Image preview",
						isImage: true,
					});
					return;
				}

				if (declaredSize !== undefined && declaredSize > MAX_TEXT_PREVIEW_BYTES) {
					setState({
						status: "binary",
						sizeBytes: declaredSize,
						contentType,
						reason: `This file is ${formatByteSize(declaredSize)}, which exceeds the ${formatByteSize(MAX_TEXT_PREVIEW_BYTES)} formatted preview limit.`,
						isImage: false,
					});
					return;
				}

				const buffer = new Uint8Array(await response.arrayBuffer());
				if (buffer.byteLength > MAX_TEXT_PREVIEW_BYTES) {
					setState({
						status: "binary",
						sizeBytes: buffer.byteLength,
						contentType,
						reason: `This file is ${formatByteSize(buffer.byteLength)}, which exceeds the ${formatByteSize(MAX_TEXT_PREVIEW_BYTES)} formatted preview limit.`,
						isImage: false,
					});
					return;
				}

				if (looksBinary(buffer, contentType)) {
					setState({
						status: "binary",
						sizeBytes: buffer.byteLength,
						contentType,
						reason: "Binary file cannot be rendered as formatted text.",
						isImage,
					});
					return;
				}

				const content = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
				setState({
					status: "text",
					content,
					sizeBytes: buffer.byteLength,
					contentType,
				});
			} catch (error) {
				if (controller.signal.aborted) return;
				setState({
					status: "error",
					title: "Could not load file",
					message: error instanceof Error ? error.message : String(error),
				});
			}
		})();

		return () => controller.abort();
	}, [isImage, props.line, props.path, rawUrl, validPath]);

	const copyPath = () => {
		if (!validPath || typeof navigator === "undefined" || !navigator.clipboard) return;
		void navigator.clipboard.writeText(props.path).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		});
	};

	const sizeBytes =
		state.status === "text" || state.status === "binary" ? state.sizeBytes : undefined;

	return (
		<div className="workspace-file-page">
			<header className="workspace-file-header">
				<div className="workspace-file-identity">
					<FileText size={16} className="workspace-file-icon" aria-hidden="true" />
					<span className="workspace-file-path" title={props.path}>
						{props.path || "(empty path)"}
					</span>
					{props.line !== undefined ? (
						<span className="workspace-file-pill">L{props.line}</span>
					) : null}
					{sizeBytes !== undefined && sizeBytes > 0 ? (
						<span className="workspace-file-pill">{formatByteSize(sizeBytes)}</span>
					) : null}
				</div>
				{validPath && rawUrl && downloadUrl ? (
					<div className="workspace-file-actions">
						{isMarkdown && state.status === "text" ? (
							<button
								type="button"
								className="workspace-file-action"
								onClick={() => setShowMarkdownSource((value) => !value)}
							>
								{showMarkdownSource ? <Eye size={14} /> : <Code2 size={14} />}
								{showMarkdownSource ? "Rendered" : "Source"}
							</button>
						) : null}
						<button
							type="button"
							className="workspace-file-action"
							onClick={copyPath}
						>
							{copied ? <Check size={14} /> : <Copy size={14} />}
							{copied ? "Copied" : "Copy path"}
						</button>
						<a
							className="workspace-file-action"
							href={rawUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							<ExternalLink size={14} />
							Open raw
						</a>
						<a className="workspace-file-action" href={downloadUrl} download={filename}>
							<Download size={14} />
							Download
						</a>
					</div>
				) : null}
			</header>
			<main className="workspace-file-body">
				{state.status === "loading" ? (
					<section className="workspace-file-state">
						<h2>Loading {filename}…</h2>
					</section>
				) : state.status === "error" ? (
					<section className="workspace-file-state" role="alert">
						<h2>{state.title}</h2>
						<p>{state.message}</p>
					</section>
				) : state.status === "binary" ? (
					state.isImage && rawUrl ? (
						<div className="workspace-file-media">
							<img src={rawUrl} alt={filename} />
							<a
								className="workspace-file-action"
								href={rawUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								<ExternalLink size={14} />
								Open native in browser
							</a>
						</div>
					) : (
						<section className="workspace-file-state">
							<h2>{filename}</h2>
							<p>{state.reason}</p>
							{rawUrl && downloadUrl ? (
								<div className="workspace-file-actions">
									<a
										className="workspace-file-action"
										href={rawUrl}
										target="_blank"
										rel="noopener noreferrer"
									>
										<ExternalLink size={14} />
										Open raw
									</a>
									<a
										className="workspace-file-action"
										href={downloadUrl}
										download={filename}
									>
										<Download size={14} />
										Download
									</a>
								</div>
							) : null}
						</section>
					)
				) : isMarkdown && !showMarkdownSource ? (
					<article className="workspace-file-markdown">
						<MessageContent text={state.content} baseDir={parentDirOf(props.path)} />
					</article>
				) : (
					<div className="workspace-file-code">
						<SourceCodeViewer
							code={state.content}
							language={workspaceFileLanguage(props.path)}
							highlightLine={props.line}
						/>
					</div>
				)}
			</main>
		</div>
	);
}

function parentDirOf(path: string): string | undefined {
	const slash = path.lastIndexOf("/");
	return slash > 0 ? path.slice(0, slash) : undefined;
}

function looksBinary(bytes: Uint8Array, contentType: string): boolean {
	const lower = contentType.toLowerCase();
	if (
		lower.startsWith("image/") &&
		!lower.includes("svg")
	) {
		return true;
	}
	if (
		lower.startsWith("audio/") ||
		lower.startsWith("video/") ||
		lower.startsWith("font/") ||
		lower.startsWith("application/pdf") ||
		lower.startsWith("application/wasm")
	) {
		return true;
	}
	const sampleLength = Math.min(bytes.byteLength, 8_192);
	for (let index = 0; index < sampleLength; index += 1) {
		if (bytes[index] === 0) return true;
	}
	return false;
}

function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
