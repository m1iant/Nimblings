import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const FAVICON_SOURCE = fileURLToPath(
	new URL("../src/webUI/assets/nimblingAvatars/brand/nimblings.ico", import.meta.url),
);

/** Serve the brand icon at /favicon.ico in dev and emit dist/web/favicon.ico on build. */
export function faviconAsset(): Plugin {
	let sourcePromise: Promise<Buffer> | undefined;
	const loadFavicon = () =>
		(sourcePromise ??= readFile(FAVICON_SOURCE).catch((error) => {
			sourcePromise = undefined;
			throw error;
		}));

	return {
		name: "nimblings:favicon-asset",
		configureServer(server) {
			server.middlewares.use(async (request, response, next) => {
				const method = (request.method ?? "GET").toUpperCase();
				const pathname = (request.url ?? "").split(/[?#]/, 1)[0];
				if (pathname !== "/favicon.ico" || (method !== "GET" && method !== "HEAD")) {
					next();
					return;
				}
				try {
					const bytes = await loadFavicon();
					response.statusCode = 200;
					response.setHeader("content-type", "image/x-icon");
					response.setHeader("content-length", String(bytes.byteLength));
					response.setHeader("cache-control", "no-cache");
					response.end(method === "HEAD" ? undefined : bytes);
				} catch (error) {
					next(error);
				}
			});
		},
		async generateBundle() {
			this.emitFile({
				type: "asset",
				fileName: "favicon.ico",
				source: await loadFavicon(),
			});
		},
	};
}
