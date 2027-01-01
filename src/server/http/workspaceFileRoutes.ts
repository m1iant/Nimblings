import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import { createWorkspacePathPolicy, fileVersion, workspaceError, workspaceSegments, type WorkspacePathInput } from "./workspacePathPolicy";
import { pipeline } from "node:stream/promises";
import { jsonResponse } from "./jsonResponse";
import type { AppHttpJsonResponse } from "./types";

const WORKSPACE_FILES_PREFIX = "/workspace/files";
const BLOCKED_SEGMENTS = new Set([".nimblings", ".git", ".ssh", ".aws", ".gnupg"]);

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
	".svg": "image/svg+xml; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".ico": "image/x-icon",
	".bmp": "image/bmp",
	".pdf": "application/pdf",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".wasm": "application/wasm",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".m4a": "audio/mp4",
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
				await sendWorkspaceFile(request, response, file, stat, segments[segments.length - 1], new URLSearchParams(query).get("download") === "1", false);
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
	filename: string, download: boolean, explorer: boolean,
) {
	try {
		const ext = extname(filename).toLowerCase();
		const headers: Record<string, string> = {
			"content-type": explorer && ACTIVE_TYPES.has(ext) ? "text/plain; charset=utf-8"
				: Object.hasOwn(EXTENSION_MIME_TYPES, ext) ? EXTENSION_MIME_TYPES[ext] : "application/octet-stream",
			"x-content-type-options": "nosniff",
			"cache-control": "no-store",
			"accept-ranges": "bytes",
		};
		if (explorer) {
			headers["x-file-size"] = String(stat.size);
			headers["x-file-version"] = fileVersion(stat);
			headers["x-file-mtime-ms"] = String(stat.mtimeMs);
			headers["content-security-policy"] = "default-src 'none'; sandbox";
		} else if (ext === ".svg") headers["content-security-policy"] = SVG_CSP;
		else if (ext === ".html" || ext === ".htm") headers["content-security-policy"] = HTML_CSP;
		if (download) headers["content-disposition"] = contentDispositionAttachment(filename);

		const rangeHeader = explorer && request.headers["if-range"] !== undefined ? undefined : request.headers.range;
		const previewLimitHeader = explorer && !download && rangeHeader === undefined ? request.headers["x-nimblings-preview-limit"] : undefined;
		const previewLimit = typeof previewLimitHeader === "string" && /^\d+$/.test(previewLimitHeader)
			? Math.min(Number(previewLimitHeader), 16 * 1024 * 1024) : undefined;
		const range = rangeHeader === undefined ? undefined : parseByteRange(rangeHeader, stat.size);
		if (rangeHeader !== undefined && !range) {
			response.writeHead(416, { ...headers, "content-range": `bytes */${stat.size}`, "content-length": "0" });
			response.end();
			return;
		}
		const previewEnd = previewLimit !== undefined && stat.size > 0 ? Math.min(stat.size - 1, previewLimit) : undefined;
		if (range) headers["content-range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
		headers["content-length"] = String(range ? range.end - range.start + 1 : previewEnd !== undefined ? previewEnd + 1 : stat.size);
		response.writeHead(range ? 206 : 200, headers);
		if (request.method === "HEAD" || stat.size === 0) {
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

function parseByteRange(
	header: string,
	size: number,
): { start: number; end: number } | undefined {
	if (size <= 0) return undefined;
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (!match) return undefined;
	const [, rawStart = "", rawEnd = ""] = match;
	if (!rawStart && !rawEnd) return undefined;
	if (!rawStart) {
		const suffix = Number.parseInt(rawEnd, 10);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return undefined;
		return { start: Math.max(0, size - suffix), end: size - 1 };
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
		return undefined;
	}
	return { start, end: Math.min(end, size - 1) };
}

function contentDispositionAttachment(filename: string): string {
	const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
	return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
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
