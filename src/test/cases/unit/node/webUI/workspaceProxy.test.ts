import { describe, expect, it, vi } from "vitest";
import type { Plugin, PluginOption, UserConfig } from "vite";

const vite = vi.hoisted(() => ({
	createServer: vi.fn(),
	loadEnv: vi.fn(() => ({ NIMBLINGS_APP_SERVER_URL: "http://127.0.0.1:4100" })),
}));
vi.mock("vite", () => ({ ...vite, defineConfig: (config: unknown) => config }));
vi.mock("@vitejs/plugin-react", () => ({
	default: () => ({ name: "react-test-placeholder" }),
}));

import config from "../../../../../../vite.config";
import { startNimblingsWebDevServer } from "../../../../../launcher/productDevServer";

/** The AppServer forwarding a Vite configuration installs (see src/launcher/appServerForward.ts). */
function forwarding(plugins: PluginOption[] | undefined) {
	const plugin = (plugins ?? []).flat().find((item): item is Plugin => Boolean(item) && (item as Plugin).name === "nimblingsServerForward");
	return plugin?.api as { target: string; prefixes: string[]; keepHost: string[] } | undefined;
}

describe("Workspace HTTP proxy ownership", () => {
	it("keeps workspace routes on the AppServer in the product Vite configuration", async () => {
		const listen = vi.fn(async () => {});
		const server = { listen, close: vi.fn(async () => {}) };
		vite.createServer.mockResolvedValue(server);
		expect(
			await startNimblingsWebDevServer({
				sourceRoot: "/tmp/launcher-test",
				liveUpdates: false,
				host: "127.0.0.1",
				port: 5173,
				appServerUrl: "http://127.0.0.1:4100",
			}),
		).toBe(server);
		const options = vite.createServer.mock.calls[0]?.[0] as UserConfig;
		expect(options.publicDir).toBe(false);
		expect(options.server).toMatchObject({ cors: false, hmr: false, watch: null });
		expect(options.server?.fs?.allow).toBeUndefined();
		expect(forwarding(options.plugins)).toEqual({
			target: "http://127.0.0.1:4100",
			prefixes: ["/workspace", "/settings", "/sessions", "/auth"],
			// Settings changes compare Origin with Host, so these keep the browser's Host.
			keepHost: ["/workspace", "/settings", "/sessions", "/auth"],
		});
		// No http-proxy routes: they stall large bodies under Bun.
		expect(options.server?.proxy).toBeUndefined();
		expect(listen).toHaveBeenCalledTimes(1);
	});

	it("proxies workspace bootstrap/Teammates in standalone Vite configuration", async () => {
		if (typeof config !== "function")
			throw new Error("Expected Vite configuration factory");
		const options = await config({ command: "serve", mode: "test" });
		expect(forwarding(options.plugins)).toEqual({
			target: "http://127.0.0.1:4100",
			prefixes: ["/workspace", "/settings", "/sessions", "/auth"],
			// Settings changes compare Origin with Host, so these keep the browser's Host.
			keepHost: ["/workspace", "/settings", "/sessions", "/auth"],
		});
		expect(options.server?.proxy).toBeUndefined();
	});
});
