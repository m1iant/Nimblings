import { closeSync, constants, createReadStream, fstatSync, openSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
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

export function createWorkspaceFileRouteHandler(input: {
	projectRoot?: string;
}): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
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

		const parsed = parseWorkspaceFileRequest(rawUrl);
		if ("error" in parsed) {
			writeJson(response, parsed.error);
			return true;
		}

		if (!input.projectRoot) {
			writeJson(response, notFoundResponse());
			return true;
		}

		let rootReal: string;
		try {
			rootReal = realpathSync(input.projectRoot);
		} catch {
			writeJson(response, notFoundResponse());
			return true;
		}

		const candidate = resolve(rootReal, ...parsed.segments);
		if (!isStrictlyInsideRoot(rootReal, candidate)) {
			writeJson(response, forbiddenResponse("Workspace file path escapes project root."));
			return true;
		}

		let fileReal: string;
		try {
			fileReal = realpathSync(candidate);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			writeJson(
				response,
				code === "EACCES" || code === "EPERM"
					? forbiddenResponse("Workspace file cannot be accessed.")
					: notFoundResponse(),
			);
			return true;
		}

		if (!isStrictlyInsideRoot(rootReal, fileReal) || isBlockedWorkspacePath(relative(rootReal, fileReal).split(sep))) {
			writeJson(response, forbiddenResponse("Workspace file target is outside the permitted paths."));
			return true;
		}

		let ownedFd: number | undefined;
		try {
			ownedFd = openSync(fileReal, constants.O_RDONLY);
			const stat = fstatSync(ownedFd);
			if (!stat.isFile()) {
				writeJson(response, notFoundResponse());
				return true;
			}

			const filename = parsed.segments[parsed.segments.length - 1] ?? "file";
			const ext = extname(filename).toLowerCase();
			const contentType = EXTENSION_MIME_TYPES[ext] ?? "application/octet-stream";
			const headers: Record<string, string> = {
				"content-type": contentType,
				"x-content-type-options": "nosniff",
				"cache-control": "no-store",
				"accept-ranges": "bytes",
			};
			if (ext === ".svg") headers["content-security-policy"] = SVG_CSP;
			else if (ext === ".html" || ext === ".htm") headers["content-security-policy"] = HTML_CSP;
			if (parsed.download) {
				headers["content-disposition"] = contentDispositionAttachment(filename);
			}

			const rangeHeader = typeof request.headers.range === "string"
				? request.headers.range
				: Array.isArray(request.headers.range)
					? request.headers.range[0]
					: undefined;

			let statusCode = 200;
			let start = 0;
			let end = stat.size - 1;
			if (rangeHeader !== undefined) {
				const range = parseByteRange(rangeHeader, stat.size);
				if (!range) {
					response.writeHead(416, {
						"content-range": `bytes */${stat.size}`,
						"x-content-type-options": "nosniff",
						"cache-control": "no-store",
					});
					response.end();
					return true;
				}
				statusCode = 206;
				start = range.start;
				end = range.end;
				headers["content-range"] = `bytes ${start}-${end}/${stat.size}`;
			}

			const contentLength = stat.size === 0 ? 0 : end - start + 1;
			headers["content-length"] = String(contentLength);
			response.writeHead(statusCode, headers);

			if (method === "HEAD" || contentLength === 0) {
				response.end();
				return true;
			}

			const fd = ownedFd;
			const stream = createReadStream("", { fd, autoClose: true, start, end });
			ownedFd = undefined;
			await pipeline(stream, response);
			return true;
		} finally {
			if (ownedFd !== undefined) {
				try {
					closeSync(ownedFd);
				} catch {
					// Descriptor already closed.
				}
			}
		}
	};
}

function matchesWorkspaceFilesPrefix(rawUrl: string): boolean {
	const pathname = rawUrl.split(/[?#]/, 1)[0] ?? "";
	return pathname === WORKSPACE_FILES_PREFIX || pathname.startsWith(`${WORKSPACE_FILES_PREFIX}/`);
}

function parseWorkspaceFileRequest(
	rawUrl: string,
): { segments: string[]; download: boolean } | { error: AppHttpJsonResponse } {
	const [rawPath = "", rawSearch = ""] = rawUrl.split("#", 1)[0]!.split("?", 2);
	const relativeRaw = rawPath.slice(WORKSPACE_FILES_PREFIX.length);
	if (!relativeRaw.startsWith("/") || relativeRaw.length <= 1) {
		return { error: invalidResponse("Workspace file path is required.") };
	}
	const rawSegments = relativeRaw.slice(1).split("/");
	if (rawSegments.some((segment) => segment.length === 0)) {
		return { error: invalidResponse("Workspace file path contains an empty segment.") };
	}

	const segments: string[] = [];
	for (const rawSegment of rawSegments) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(rawSegment);
		} catch {
			return { error: invalidResponse("Workspace file path contains invalid percent-encoding.") };
		}
		if (
			decoded.length === 0 ||
			decoded === "." ||
			decoded === ".." ||
			/[\\/]/.test(decoded) ||
			hasAsciiControlCharacter(decoded)
		) {
			return { error: invalidResponse("Workspace file path contains an unsafe segment.") };
		}
		segments.push(decoded);
	}

	if (isBlockedWorkspacePath(segments)) {
		return { error: forbiddenResponse("Access to this workspace path is not permitted.") };
	}

	const query = new URLSearchParams(rawSearch);
	return { segments, download: query.get("download") === "1" };
}

function isBlockedWorkspacePath(segments: readonly string[]): boolean {
	for (const segment of segments) {
		const lower = segment.toLowerCase();
		if (BLOCKED_SEGMENTS.has(lower)) return true;
		if (lower === ".env" || lower.startsWith(".env.")) return true;
	}
	return false;
}

function isStrictlyInsideRoot(rootReal: string, target: string): boolean {
	const rel = relative(rootReal, target);
	return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function hasAsciiControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const codeUnit = value.charCodeAt(index);
		if (codeUnit <= 0x1f || codeUnit === 0x7f) return true;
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
