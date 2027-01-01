import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const hosts = vi.hoisted(() => ({
	workspace: vi.fn(),
	web: vi.fn(),
}));
vi.mock("../../../../server/bootstrap/start", () => ({
	startNimblingsWorkspaceServer: hosts.workspace,
}));
vi.mock("../../../../launcher/productDevServer", () => ({
	startNimblingsWebDevServer: hosts.web,
}));

import {
	browserOpenCommand,
	formatProductModelRuntimeBanner,
	parseProductLauncherArgs,
	startNimblingsProduct,
} from "../../../../launcher/app";

import { resolveProductModelRuntimeConfig, type AuthoredModelRuntimeConfig } from "../../../../config";

beforeEach(() => {
	hosts.workspace.mockReset();
	hosts.web.mockReset();
});

describe("Nimblings product launcher", () => {
	it("only serves WebUI assets when the workspace is the source root", async () => {
		const { startNimblingsWebDevServer } = await vi.importActual<typeof import("../../../../launcher/productDevServer")>("../../../../launcher/productDevServer");
		const sourceRoot = await mkdtemp(join(tmpdir(), "nimblings-web-root-"));
		let server: Awaited<ReturnType<typeof startNimblingsWebDevServer>> | undefined;
		try {
			await mkdir(join(sourceRoot, "src"));
			const paths = ["evil.html", "src/evil.html", "evil.svg", ".env"];
			for (const path of ["index.html", ...paths]) await writeFile(join(sourceRoot, path), "<html><body>fixture</body></html>");
			server = await startNimblingsWebDevServer({ sourceRoot, host: "127.0.0.1", port: 0, appServerUrl: "http://127.0.0.1:1", liveUpdates: false });
			const address = server.httpServer?.address();
			if (!address || typeof address === "string") throw new Error("No WebUI port");
			const url = `http://127.0.0.1:${address.port}`;
			for (const path of paths) expect((await fetch(`${url}/${path}`)).status).toBe(404);
			expect((await fetch(`${url}/ui?files=1`, { headers: { accept: "text/html" } })).status).toBe(200);
		} finally {
			await server?.close();
			await rm(sourceRoot, { recursive: true, force: true });
		}
	});
	it("uses the caller cwd as the Workspace and free ports by default", () => {
		expect(
			parseProductLauncherArgs([], {
				cwd: "/tmp/example-project",
				env: {},
			}),
		).toEqual({
			workspaceRoot: "/tmp/example-project",
			sessionId: undefined,
			appPort: 0,
			webPort: 0,
			openBrowser: true,
			help: false,
		});
	});

	it("accepts explicit Workspace, Session, ports, and no-open mode", () => {
		expect(
			parseProductLauncherArgs(
				[
					"--workspace",
					"../another-project",
					"--session",
					"manual-demo",
					"--app-port",
					"3210",
					"--web-port",
					"5173",
					"--no-open",
				],
				{ cwd: "/tmp/example-project", env: {} },
			),
		).toEqual({
			workspaceRoot: "/tmp/another-project",
			sessionId: "manual-demo",
			appPort: 3210,
			webPort: 5173,
			openBrowser: false,
			help: false,
		});
	});

	it("reads the existing startup environment variables", () => {
		expect(
			parseProductLauncherArgs([], {
				cwd: "/tmp/example-project",
				env: {
					NIMBLINGS_SESSION_ID: "from-env",
					NIMBLINGS_PORT: "4100",
					NIMBLINGS_WEB_PORT: "5100",
				},
			}),
		).toMatchObject({
			sessionId: "from-env",
			appPort: 4100,
			webPort: 5100,
		});
	});

	it.each([
		["unknown option", ["--wat"], "Unknown Nimblings app option"],
		["missing Workspace", ["--workspace"], "--workspace requires a value"],
		["invalid app port", ["--app-port", "70000"], "0 through 65535"],
	])("rejects %s", (_ignoredName, argv, message) => {
		expect(() =>
			parseProductLauncherArgs(argv, {
				cwd: "/tmp/example-project",
				env: {},
			}),
		).toThrow(message);
	});

	it("uses shell-free platform browser commands", () => {
		const url = "http://127.0.0.1:5173/ui?session=default";
		expect(browserOpenCommand(url, "darwin")).toEqual({
			executable: "/usr/bin/open",
			args: [url],
		});
		expect(browserOpenCommand(url, "linux")).toEqual({
			executable: "xdg-open",
			args: [url],
		});
	});

	it.each([
		{
			requested: undefined,
			existing: undefined,
			expectedUrl: "http://127.0.0.1:5173/ui",
		},
		{
			requested: "new_explicit",
			existing: undefined,
			expectedUrl: "http://127.0.0.1:5173/ui",
		},
		{
			requested: "saved_session",
			existing: "saved_session",
			expectedUrl: "http://127.0.0.1:5173/ui?session=saved_session",
		},
	])(
		"uses only the normalized Session returned by the workspace host ($requested)",
		async ({ requested, existing, expectedUrl }) => {
			const closeApp = vi.fn(async () => {});
			const closeWeb = vi.fn(async () => {});
			const addTrustedHost = vi.fn();
			hosts.workspace.mockResolvedValue({
				addTrustedHost,
				url: "http://127.0.0.1:4100",
				sessionId: existing,
				close: closeApp,
			});
			hosts.web.mockResolvedValue({
				httpServer: {
					address: () => ({ address: "127.0.0.1", family: "IPv4", port: 5173 }),
				},
				close: closeWeb,
			});
			const product = await startNimblingsProduct({
				workspaceRoot: "/tmp/launcher-test",
				sessionId: requested,
				appPort: 0,
				webPort: 0,
			});
			expect(hosts.workspace).toHaveBeenCalledWith({
				workspaceRoot: "/tmp/launcher-test",
				sessionId: requested,
				host: "127.0.0.1",
				port: 0,
			});
			expect(hosts.web).toHaveBeenCalledWith(
				expect.objectContaining({
					appServerUrl: "http://127.0.0.1:4100",
					liveUpdates: false,
					host: "127.0.0.1",
					port: 0,
				}),
			);
			expect(addTrustedHost.mock.calls).toEqual([["127.0.0.1:5173"], ["localhost:5173"]]);
			expect(product.webUrl).toBe(expectedUrl);
			await Promise.all([product.close(), product.close()]);
			expect(closeApp).toHaveBeenCalledTimes(1);
			expect(closeWeb).toHaveBeenCalledTimes(1);
		},
	);

	it("hands the Web dev server this repository's root, computed from the launcher's own location", async () => {
		hosts.workspace.mockResolvedValue({ url: "http://127.0.0.1:4100", sessionId: "captain_session", addTrustedHost: vi.fn(), close: async () => {} });
		hosts.web.mockResolvedValue({
			httpServer: { address: () => ({ address: "127.0.0.1", family: "IPv4", port: 5173 }) },
			close: async () => {},
		});
		const product = await startNimblingsProduct({ workspaceRoot: "/tmp/launcher-test", appPort: 0, webPort: 0 });
		const sourceRoot = (hosts.web.mock.calls[0]?.[0] as { sourceRoot?: string } | undefined)?.sourceRoot;
		expect(sourceRoot).toBeTypeOf("string");
		const packageJson = JSON.parse(readFileSync(join(sourceRoot as string, "package.json"), "utf8")) as { name?: string };
		expect(packageJson.name).toBe("nimblings");
		expect(existsSync(join(sourceRoot as string, "index.html"))).toBe(true);
		expect(existsSync(join(sourceRoot as string, "src/launcher/app.ts"))).toBe(true);
		await product.close();
	});

	it("shares one close between concurrent callers, and retries after a failed close", async () => {
		let attempts = 0;
		const closeApp = vi.fn(async () => {
			attempts += 1;
			if (attempts === 1) throw new Error("Timed out stopping runtime work");
		});
		const closeWeb = vi.fn(async () => {});
		hosts.workspace.mockResolvedValue({ url: "http://127.0.0.1:4100", sessionId: "retry_session", addTrustedHost: vi.fn(), close: closeApp });
		hosts.web.mockResolvedValue({
			httpServer: { address: () => ({ address: "127.0.0.1", family: "IPv4", port: 5173 }) },
			close: closeWeb,
		});
		const product = await startNimblingsProduct({ workspaceRoot: "/tmp/launcher-test", appPort: 0, webPort: 0 });
		const concurrent = await Promise.allSettled([product.close(), product.close()]);
		expect(concurrent.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(closeApp).toHaveBeenCalledTimes(1);
		await product.close();
		expect(closeApp).toHaveBeenCalledTimes(2);
	});
});


describe("the startup model banner uses Session role selections", () => {
	function banner(config?: AuthoredModelRuntimeConfig, source: "project_config" | "built_in_default" = "project_config") {
		const resolved = resolveProductModelRuntimeConfig(config);
		if (!resolved.ok) throw new Error(JSON.stringify(resolved.diagnostics));
		return formatProductModelRuntimeBanner({ source, config: resolved.config });
	}

	it("shows Default agent instead of the unused provider fallback, without duplicate Flow or Nimbling lines", () => {
		expect(banner({
			captain_graph_generator: { model_id: "gpt-6.1-sol", reasoning_effort: "high" },
			flow_runtime: { model_id: "gpt-6.1-sol", reasoning_effort: "high" },
			nimbling_agent: { model_id: "gpt-6.1-sol", reasoning_effort: "high" },
		})).toEqual(["Default agent model: openai/gpt-6.1-sol (high effort)"]);
	});

	it("adds distinctly labelled Flow and Nimbling slots only when their resolved selections differ", () => {
		expect(banner({
			providers: { anthropic: { model_id: "claude-test" } },
			captain_graph_generator: { model_id: "captain-model", reasoning_effort: "high" },
			flow_runtime: { model_id: "flow-model", reasoning_effort: "low" },
			nimbling_agent: { provider_id: "anthropic", model_id: "claude-test" },
		})).toEqual(["Default agent model: openai/captain-model (high effort)", "Default AINode model: openai/flow-model (low effort)", "Nimbling model: anthropic/claude-test"]);
	});

	it("treats an effort-only difference as a different selection", () => {
		expect(banner({ flow_runtime: { reasoning_effort: "high" } })).toEqual([
			"Default agent model: openai/gpt-6.2-sol (max effort)", "Default AINode model: openai/gpt-6.2-sol (high effort)",
		]);
	});

	it("inherits provider effort when a role omits it", () => {
		expect(banner({ captain_graph_generator: { model_id: "captain-model" } })).toEqual([
			"Default agent model: openai/captain-model (max effort)", "Default AINode model: openai/gpt-6.2-sol (max effort)", "Nimbling model: openai/gpt-6.2-sol (max effort)",
		]);
	});

	it("keeps the built-in source marker", () => {
		expect(banner(undefined, "built_in_default")).toEqual(["Default agent model: openai/gpt-6.2-sol (max effort) [built-in default]"]);
	});

	it("does not describe an invalid configuration as a selected model", () => {
		expect(formatProductModelRuntimeBanner({ source: "invalid_project_config" })).toEqual([]);
	});
});
