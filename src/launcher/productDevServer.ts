import { createServer, type AddressInfo } from "node:net";

import react from "@vitejs/plugin-react";
import { createServer as createViteServer } from "vite";
import { appServerForwardPlugin } from "./appServerForward";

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
	const server = await createViteServer({
		configFile: false,
		root: input.sourceRoot,
		cacheDir: input.cacheDir,
		plugins: [react(), appServerForwardPlugin({ target: input.appServerUrl, prefixes: ["/workspace", "/settings", "/sessions"], keepHost: ["/workspace", "/settings"] })],
		clearScreen: false,
		server: {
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
