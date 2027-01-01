import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const MIME_TYPES: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
	".map": "application/json; charset=utf-8",
};

const API_PREFIXES = ["/workspace", "/sessions", "/settings", "/auth"] as const;

export function createStaticWebRouteHandler(input: {
	webDistDir: string;
}): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
	const rootPromise = realpath(resolve(input.webDistDir));

	return async (request, response) => {
		const method = (request.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "HEAD") return false;

		let pathname: string;
		try {
			pathname = decodeURIComponent((request.url ?? "/").split(/[?#]/, 1)[0] || "/");
		} catch {
			return false;
		}
		if (pathname.includes("\0") || pathname.includes("\\")) return false;
		if (API_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
			return false;
		}

		let root: string;
		try {
			root = await rootPromise;
		} catch {
			return false;
		}

		const isSpaEntry = pathname === "/" || pathname === "/ui" || pathname === "/ui/" || pathname === "/index.html";
		const relativePath = isSpaEntry ? "index.html" : pathname.replace(/^\/+/, "");
		const parts = relativePath.split("/");
		if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) {
			return false;
		}

		const candidate = resolve(root, relativePath);
		if (candidate !== root && !candidate.startsWith(root + sep)) return false;

		let resolvedFile: string;
		let fileStat: Awaited<ReturnType<typeof stat>>;
		try {
			resolvedFile = await realpath(candidate);
			if (resolvedFile !== root && !resolvedFile.startsWith(root + sep)) return false;
			fileStat = await stat(resolvedFile);
			if (!fileStat.isFile()) return false;
		} catch {
			return false;
		}

		const extension = extname(resolvedFile).toLowerCase();
		const contentType = MIME_TYPES[extension] ?? "application/octet-stream";
		const cacheControl = pathname.startsWith("/assets/")
			? "public, max-age=31536000, immutable"
			: "no-cache";

		response.writeHead(200, {
			"content-type": contentType,
			"content-length": String(fileStat.size),
			"cache-control": cacheControl,
			"x-content-type-options": "nosniff",
			"referrer-policy": "same-origin",
		});
		if (method === "HEAD") {
			response.end();
			return true;
		}
		const stream = createReadStream(resolvedFile);
		try {
			await pipeline(stream, response);
		} catch {
			stream.destroy();
			if (!response.destroyed) response.destroy();
		}
		return true;
	};
}
