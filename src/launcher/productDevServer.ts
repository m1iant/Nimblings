import { createServer, type AddressInfo } from "node:net";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type Plugin } from "vite";
import { appServerForwardPlugin } from "./appServerForward";

async function canonical(path: string): Promise<string> {
	try { return await realpath(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) return path;
		return join(await canonical(dirname(path)), basename(path));
	}
}

// The launcher source tree can also be the user's workspace.
function webAssetsOnly(): Plugin {
	return {
		name: "nimblingsWebAssetsOnly",
		async configureServer(server) {
			const roots = await Promise.all([join(server.config.root, "node_modules"), server.config.cacheDir].map(canonical));
			server.middlewares.use(async (request, response, next) => {
				let path: string;
				try { path = decodeURIComponent((request.url ?? "").split(/[?#]/, 1)[0]); }
				catch { response.writeHead(404).end(); return; }
				const navigation = ["document", "iframe", "object", "embed"].includes(String(request.headers["sec-fetch-dest"]));
				if (!path.includes("\\") && !path.split("/").some(part => part === "." || part === "..")) {
					if (/^\/(workspace|settings|sessions|auth)(\/|$)/.test(path) ||
						["/", "/index.html", "/ui", "/ui/", "/@react-refresh", "/docs/images/nimblings-teamwork.webp"].includes(path) ||
						/^\/(?:@vite|@id|node_modules)\//.test(path)) return next();
					if (path.startsWith("/src/") && !navigation && !/\.(?:html?|xhtml)$/i.test(path)) return next();
					if (path.startsWith("/@fs/")) {
						const file = await canonical(path.slice(4));
						if (roots.some(root => file.startsWith(root + sep))) return next();
					}
				}
				response.writeHead(404).end();
			});
		},
	};
}

export type StartedNimblingsWebServer = {
	httpServer: { address(): string | AddressInfo | null } | null;
	close(): Promise<void>;
};

export async function startNimblingsWebDevServer(input: {
	sourceRoot: string;
	host: string;
	port: number;
	appServerUrl: string;
	cacheDir?: string;
	liveUpdates?: boolean;
	manage?: boolean;
}): Promise<StartedNimblingsWebServer> {
	const port = input.port || await new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, input.host, () => {
			const address = probe.address() as AddressInfo;
			probe.close(error => error ? reject(error) : resolve(address.port));
		});
	});
	const viteSignalListenersBefore = viteExitListeners();
	const prefixes = input.manage ? ["/api", "/auth/status"] : ["/workspace", "/settings", "/sessions", "/auth"];
	const server = await createViteServer({
		configFile: false,
		publicDir: false,
		root: input.sourceRoot,
		cacheDir: input.cacheDir,
		plugins: [
			react(),
			appServerForwardPlugin({ target: input.appServerUrl, prefixes, keepHost: prefixes }),
			webAssetsOnly(),
		],
		clearScreen: false,
		server: {
			cors: false,
			host: input.host,
			port,
			strictPort: true,
			hmr: input.liveUpdates === false ? false : undefined,
			open: false,
			watch: input.liveUpdates === false ? null : {
				ignored: [
					"**/.nimblings/**",
					"**/artifacts/test-runs/**",
					"**/artifacts/interactive-ui/**",
				],
			},
		},
	});
	releaseViteProcessExit(viteSignalListenersBefore);
	await server.listen();
	return server;
}

/**
 * Outside middleware mode Vite registers its own process-wide SIGTERM handler (and, without CI=true, a stdin "end" handler) that
 * closes the Vite server and then calls process.exit(). The product launcher owns the exit: it closes the Web server and the
 * AppServer together and exits with the result. Vite has no option to skip this registration, so the listeners Vite added while
 * creating this server are taken off again. Only those (found by their name and by not being there before) are removed; every
 * other SIGTERM or stdin listener stays.
 */
const VITE_EXIT_LISTENER_NAME = "parentSigtermCallback";

type Listener = (...args: never[]) => unknown;

function viteExitListeners(): Set<Listener> {
	const found = new Set<Listener>(process.listeners("SIGTERM") as Listener[]);
	if (process.env.CI !== "true") for (const listener of process.stdin.listeners("end")) found.add(listener as Listener);
	return found;
}

function releaseViteProcessExit(before: ReadonlySet<Listener>): void {
	for (const listener of process.listeners("SIGTERM") as Listener[]) {
		if (!before.has(listener) && listener.name === VITE_EXIT_LISTENER_NAME) process.off("SIGTERM", listener as never);
	}
	if (process.env.CI === "true") return;
	for (const listener of process.stdin.listeners("end") as Listener[]) {
		if (!before.has(listener) && listener.name === VITE_EXIT_LISTENER_NAME) process.stdin.off("end", listener as never);
	}
}
