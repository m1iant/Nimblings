import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import { MEDIA_PREVIEW_EXTENSION_MIMES } from "../../core";
import { createWorkspacePathPolicy, fileVersion, workspaceError, workspaceSegments, type WorkspacePathInput } from "./workspacePathPolicy";
import { pipeline } from "node:stream/promises";
import { jsonResponse } from "./jsonResponse";
import type { AppHttpJsonResponse } from "./types";

const WORKSPACE_FILES_PREFIX = "/workspace/files";
const BLOCKED_SEGMENTS = new Set([".nimblings", ".git", ".ssh", ".aws", ".gnupg"]);

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
	...MEDIA_PREVIEW_EXTENSION_MIMES,
	".svg": "image/svg+xml; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".wasm": "application/wasm",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".json": "application/json; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".mdx": "text/markdown; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".log": "text/plain; charset=utf-8",
	".yaml": "text/plain; charset=utf-8",
	".yml": "text/plain; charset=utf-8",
	".toml": "text/plain; charset=utf-8",
	".ini": "text/plain; charset=utf-8",
	".conf": "text/plain; charset=utf-8",
	".ts": "text/plain; charset=utf-8",
	".tsx": "text/plain; charset=utf-8",
	".jsx": "text/plain; charset=utf-8",
	".py": "text/plain; charset=utf-8",
	".go": "text/plain; charset=utf-8",
	".rs": "text/plain; charset=utf-8",
	".java": "text/plain; charset=utf-8",
	".c": "text/plain; charset=utf-8",
	".cpp": "text/plain; charset=utf-8",
	".h": "text/plain; charset=utf-8",
	".hpp": "text/plain; charset=utf-8",
	".sh": "text/plain; charset=utf-8",
	".bash": "text/plain; charset=utf-8",
	".zsh": "text/plain; charset=utf-8",
	".sql": "text/plain; charset=utf-8",
	".graphql": "text/plain; charset=utf-8",
	".rb": "text/plain; charset=utf-8",
	".php": "text/plain; charset=utf-8",
	".swift": "text/plain; charset=utf-8",
	".kt": "text/plain; charset=utf-8",
	".vue": "text/plain; charset=utf-8",
	".svelte": "text/plain; charset=utf-8",
	".scss": "text/plain; charset=utf-8",
	".less": "text/plain; charset=utf-8",
	".diff": "text/plain; charset=utf-8",
	".patch": "text/plain; charset=utf-8",
};

const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const HTML_CSP = "sandbox allow-scripts allow-forms allow-popups";
export const PDF_INLINE_CSP = "frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
export const PASSIVE_MEDIA_CSP = "default-src 'none'; sandbox";

export type WorkspaceDeliveryMode = "legacy" | "explorer" | "download" | "media";

export function createWorkspaceFileRouteHandler(input: Partial<WorkspacePathInput>): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
	const policy = input.projectRoot ? createWorkspacePathPolicy({ ...input, projectRoot: input.projectRoot }) : undefined;
	return async (request, response) => {
		const rawUrl = request.url ?? "/";
		if (!matchesWorkspaceFilesPrefix(rawUrl)) return false;

		const method = (request.method ?? "GET").trim().toUpperCase();
		if (method !== "GET" && method !== "HEAD") {
			writeJson(response, {
				...jsonResponse(405, {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["GET", "HEAD"],
					message: `Method ${method} is not supported for workspace files.`,
				}),
				headers: { "content-type": "application/json", allow: "GET, HEAD" },
			});
			return true;
		}
		const [path, query] = rawUrl.split("#", 1)[0].split("?", 2);
		try {
			const segments = workspaceSegments(path.slice(WORKSPACE_FILES_PREFIX.length + 1), true);
			if (isBlockedWorkspacePath(segments)) {
				writeJson(response, forbiddenResponse("Access to this workspace path is not permitted."));
			} else if (!policy) {
				writeJson(response, notFoundResponse());
			} else {
				const { file, stat } = await (await policy()).regularFile(segments, isBlockedWorkspacePath);
				await sendWorkspaceFile(
					request,
					response,
					file,
					stat,
					segments[segments.length - 1],
					new URLSearchParams(query).get("download") === "1" ? "download" : "legacy",
				);
			}
		} catch (error) {
			if (response.headersSent) throw error;
			const failure = workspaceError(error);
			writeJson(response, failure.status === 403 ? forbiddenResponse(failure.message)
				: failure.status === 400 ? invalidResponse(failure.message) : notFoundResponse());
		}
		return true;
	};
}

const ACTIVE_TYPES = new Set([".html", ".htm", ".js", ".mjs", ".cjs", ".svg", ".xml", ".css"]);

export async function sendWorkspaceFile(
	request: IncomingMessage, response: ServerResponse, file: FileHandle, stat: Stats,
	filename: string, mode: WorkspaceDeliveryMode, overrideMime?: string,
) {
	try {
		const ext = extname(filename).toLowerCase();
		const explorer = mode === "explorer" || mode === "download";
		const download = mode === "download";
		const media = mode === "media";
		const contentType = media && overrideMime
			? overrideMime
			: explorer && ACTIVE_TYPES.has(ext)
				? "text/plain; charset=utf-8"
				: Object.hasOwn(EXTENSION_MIME_TYPES, ext)
					? EXTENSION_MIME_TYPES[ext]!
					: "application/octet-stream";
		const headers: Record<string, string> = {
			"content-type": contentType,
			"x-content-type-options": "nosniff",
			"cache-control": media ? "private, no-store" : "no-store",
			"accept-ranges": "bytes",
		};
		if (explorer || media) {
			headers["x-file-size"] = String(stat.size);
			headers["x-file-version"] = fileVersion(stat);
			headers["x-file-mtime-ms"] = String(stat.mtimeMs);
		}
		if (media) {
			headers["content-disposition"] = contentDispositionInline(filename);
			headers["cross-origin-resource-policy"] = "same-origin";
			headers["referrer-policy"] = "no-referrer";
			headers["content-security-policy"] = contentType === "application/pdf" ? PDF_INLINE_CSP : PASSIVE_MEDIA_CSP;
		} else if (explorer) {
			headers["content-security-policy"] = "default-src 'none'; sandbox";
		} else if (ext === ".svg") headers["content-security-policy"] = SVG_CSP;
		else if (ext === ".html" || ext === ".htm") headers["content-security-policy"] = HTML_CSP;
		if (download) headers["content-disposition"] = contentDispositionAttachment(filename);

		const isHead = request.method === "HEAD";
		const rangeHeader =
			isHead || ((explorer || media) && request.headers["if-range"] !== undefined)
				? undefined
				: request.headers.range;
		const previewLimitHeader = mode === "explorer" && rangeHeader === undefined ? request.headers["x-nimblings-preview-limit"] : undefined;
		const previewLimit = typeof previewLimitHeader === "string" && /^\d+$/.test(previewLimitHeader)
			? Math.min(Number(previewLimitHeader), 16 * 1024 * 1024) : undefined;
		const rangeParsed = rangeHeader === undefined ? { kind: "ignored" as const } : parseByteRangeResult(rangeHeader, stat.size);
		if (rangeParsed.kind === "unsatisfiable") {
			response.writeHead(416, { ...headers, "content-range": `bytes */${stat.size}`, "content-length": "0" });
			response.end();
			return;
		}
		const range = rangeParsed.kind === "range" ? rangeParsed : undefined;
		const previewEnd = previewLimit !== undefined && stat.size > 0 ? Math.min(stat.size - 1, previewLimit) : undefined;
		if (range) headers["content-range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
		headers["content-length"] = String(range ? range.end - range.start + 1 : previewEnd !== undefined ? previewEnd + 1 : stat.size);
		response.writeHead(range ? 206 : 200, headers);
		if (isHead || stat.size === 0) {
			response.end();
			return;
		}
		const stream = file.createReadStream({ autoClose: false, start: range?.start ?? 0, end: range?.end ?? previewEnd ?? stat.size - 1 });
		const abort = () => stream.destroy();
		request.once("aborted", abort);
		try {
			await pipeline(stream, response);
		} finally {
			request.off("aborted", abort);
		}
	} finally {
		await file.close();
	}
}

function matchesWorkspaceFilesPrefix(rawUrl: string): boolean {
	const pathname = rawUrl.split(/[?#]/, 1)[0] ?? "";
	return pathname === WORKSPACE_FILES_PREFIX || pathname.startsWith(`${WORKSPACE_FILES_PREFIX}/`);
}

function isBlockedWorkspacePath(segments: readonly string[]): boolean {
	for (const segment of segments) {
		const lower = segment.toLowerCase();
		if (BLOCKED_SEGMENTS.has(lower)) return true;
		if (lower === ".env" || lower.startsWith(".env.")) return true;
	}
	return false;
}

export type ParsedByteRangeResult =
	| { kind: "ignored" }
	| { kind: "unsatisfiable" }
	| { kind: "range"; start: number; end: number };

/**
 * RFC 9110 §14.2 single byte-range parser:
 * - Unknown range units (anything not starting with `bytes=`) are ignored (serve full 200).
 * - Multi-range or out-of-bounds `bytes=` headers are unsatisfiable (416).
 */
export function parseByteRangeResult(
	header: string,
	size: number,
): ParsedByteRangeResult {
	const trimmed = header.trim();
	const eq = trimmed.indexOf("=");
	if (eq <= 0) return { kind: "ignored" };
	const unit = trimmed.slice(0, eq).trim().toLowerCase();
	if (unit !== "bytes") return { kind: "ignored" };
	if (size <= 0) return { kind: "unsatisfiable" };
	const spec = trimmed.slice(eq + 1).trim();
	if (!spec || spec.includes(",")) return { kind: "unsatisfiable" };
	const match = /^(\d*)-(\d*)$/.exec(spec);
	if (!match) return { kind: "unsatisfiable" };
	const [, rawStart = "", rawEnd = ""] = match;
	if (!rawStart && !rawEnd) return { kind: "unsatisfiable" };
	if (!rawStart) {
		const suffix = Number.parseInt(rawEnd, 10);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
		return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number.parseInt(rawStart, 10);
	const end = rawEnd ? Number.parseInt(rawEnd, 10) : size - 1;
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		start >= size ||
		end < start
	) {
		return { kind: "unsatisfiable" };
	}
	return { kind: "range", start, end: Math.min(end, size - 1) };
}

export function parseByteRange(
	header: string,
	size: number,
): { start: number; end: number } | undefined {
	const result = parseByteRangeResult(header, size);
	return result.kind === "range" ? { start: result.start, end: result.end } : undefined;
}

function contentDispositionAttachment(filename: string): string {
	const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
	return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function contentDispositionInline(filename: string): string {
	const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
	return `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function writeJson(response: ServerResponse, payload: AppHttpJsonResponse): void {
	response.writeHead(payload.statusCode, payload.headers);
	response.end(payload.body);
}

function invalidResponse(message: string): AppHttpJsonResponse {
	return jsonResponse(400, {
		status: "invalid_request",
		code: "workspace_file_path_invalid",
		message,
	});
}

function forbiddenResponse(message: string): AppHttpJsonResponse {
	return jsonResponse(403, {
		status: "forbidden",
		code: "workspace_file_forbidden",
		message,
	});
}

function notFoundResponse(): AppHttpJsonResponse {
	return jsonResponse(404, {
		status: "not_found",
		code: "workspace_file_not_found",
		message: "Workspace file was not found.",
	});
}
