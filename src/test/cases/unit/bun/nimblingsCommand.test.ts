import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureWorkspaceStoragePaths, lookupWorkspaceStoragePaths } from "../../../../config";
import { describe, expect, it, vi } from "vitest";

import {
	clearNimblingsProxyEnvironment,
	nimblingsCommandUsage,
	runNimblingsCommand,
	parseNimblingsCommandArgs,
	sharedBrowserChromiumArgs,
} from "../../../../launcher/nimblingsCommand";

describe("nimblings command", () => {
	it("uses the current directory and disables Playwright by default", () => {
		expect(parseNimblingsCommandArgs([], "/tmp/example-project", {})).toEqual({
			workspaceRoot: "/tmp/example-project",
			sessionId: undefined,
			port: 0,
			openBrowser: true,
			remote: false,
			dev: false,
			playwright: false,
			noProxy: false,
			help: false,
		});
	});

	it("accepts a Session name, port, and no-open mode", () => {
		expect(
			parseNimblingsCommandArgs(
				["--session", "gary-demo", "--port", "8080", "--no-open", "--no-playwright"],
				"/tmp/example-project",
				{},
			),
		).toMatchObject({ sessionId: "gary-demo", port: 8080, openBrowser: false, playwright: false });
	});

	it("accepts the short Session option and explicit Playwright option", () => {
		expect(
			parseNimblingsCommandArgs(
				["-s", "gallery", "--no-playwright", "--playwright"],
				"/tmp/example-project",
				{},
			),
		).toMatchObject({ sessionId: "gallery", playwright: true, openBrowser: false });
	});

	it("accepts remote options and disables automatic local browser open by default", () => {
		expect(
			parseNimblingsCommandArgs(
				["--remote", "--port", "9000", "--password", "secret123", "--public-url", "https://nim.example.com"],
				"/tmp/example-project",
				{},
			),
		).toMatchObject({
			remote: true,
			port: 9000,
			password: "secret123",
			publicUrl: "https://nim.example.com",
			openBrowser: false,
			playwright: false,
		});
	});

	it("accepts no-proxy independently of browser and Session selection", () => {
		expect(parseNimblingsCommandArgs(["--session", "sample-session", "--no-proxy"], "/tmp/sample-session", {})).toMatchObject({
			sessionId: "sample-session", playwright: false, noProxy: true,
		});
		expect(parseNimblingsCommandArgs(["--no-proxy", "--playwright"], "/tmp/sample-session", {})).toMatchObject({
			playwright: true, noProxy: true,
		});
	});

	it("clears only this process's inherited network proxy settings", () => {
		const env = {
			HTTP_PROXY: "http://example.invalid:1", HTTPS_PROXY: "http://example.invalid:2",
			ALL_PROXY: "socks5://example.invalid:3", http_proxy: "http://example.invalid:4",
			https_proxy: "http://example.invalid:5", all_proxy: "socks5://example.invalid:6",
			NO_PROXY: "localhost", PATH: "/bin",
		};
		clearNimblingsProxyEnvironment(env);
		expect(env).toEqual({ NO_PROXY: "localhost", PATH: "/bin" });
	});

	it.each([
		[["--unknown"], "Unknown nimblings option"],
		[["--session"], "--session requires a value"],
		[["-s", "--playwright"], "-s requires a value"],
		[["--port", "99999"], "0 through 65535"],
		[["--remote", "--playwright"], "--playwright cannot be combined with --remote"],
		[["--remote", "--dev"], "--dev cannot be combined with --remote"],
	])("rejects invalid arguments", (argv, message) => {
		expect(() =>
			parseNimblingsCommandArgs(argv, "/tmp/example-project", {}),
		).toThrow(message);
	});

	it("documents the command options and the proxy default", () => {
		const usage = nimblingsCommandUsage();
		expect(usage).toContain("--session <name>");
		expect(usage).toContain("--port <port>");
		expect(usage).toContain("--remote");
		expect(usage).toContain("--public-url <url>");
		expect(usage).toContain("--no-playwright");
		expect(usage).toContain("--no-proxy");
		expect(usage).toContain("(default)");
	});

	it("allows Playwright to attach only through the chosen loopback CDP origin", () => {
		expect(sharedBrowserChromiumArgs(49158)).toEqual([
			"--remote-debugging-port=49158",
			"--remote-allow-origins=http://127.0.0.1:49158",
		]);
		expect(sharedBrowserChromiumArgs(49158, true)).toEqual([
			"--remote-debugging-port=49158",
			"--remote-allow-origins=http://127.0.0.1:49158",
			"--no-proxy-server",
		]);
	});
});

describe("launcher workspace state", () => {
	it.each(["replacement", "symlink", "corrupt"])("leaves %s state alone on shutdown", async kind => {
		const root = mkdtempSync(join(tmpdir(), "launcher-owner-"));
		const signals = vi.spyOn(process, "once");
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitCode = process.exitCode;
		const close = vi.fn(async () => {});
		let port = 4321;
		vi.doMock("../../../../launcher/app", () => ({
			startNimblingsProduct: async () => ({ appServer: { workspaceRoot: root }, webUrl: `http://localhost:${port++}`, close }),
		}));
		try {
			await runNimblingsCommand(["--no-playwright"], root);
			const path = ensureWorkspaceStoragePaths(root).playwrightFile;
			const stop = signals.mock.calls.find(([name]) => name === "SIGTERM")?.[1];
			if (!stop) throw new Error("Missing shutdown listener");
			const target = join(root, "external.json");
			const original = readFileSync(path, "utf8");
			if (kind === "replacement") {
				await runNimblingsCommand(["--no-playwright"], root);
				expect(JSON.parse(readFileSync(path, "utf8")).web_url).toBe("http://localhost:4322");
			} else if (kind === "symlink") {
				writeFileSync(target, original);
				rmSync(path);
				symlinkSync(target, path);
			} else writeFileSync(path, "{broken");
			const expected = readFileSync(path, "utf8");
			stop();
			await new Promise<void>(done => setImmediate(done));
			expect(close).toHaveBeenCalledOnce();
			expect(errors).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(exitCode);
			expect(readFileSync(path, "utf8")).toBe(expected);
			if (kind === "symlink") {
				expect(lstatSync(path).isSymbolicLink()).toBe(true);
				expect(readFileSync(target, "utf8")).toBe(original);
			}
		} finally {
			for (const [name, handler] of signals.mock.calls)
				if (name === "SIGINT" || name === "SIGTERM") process.removeListener(name, handler);
			signals.mockRestore();
			errors.mockRestore();
			process.exitCode = exitCode;
			vi.doUnmock("../../../../launcher/app");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not register a workspace when product startup rejects", async () => {
		const root = mkdtempSync(join(tmpdir(), "launcher-rejected-"));
		vi.doMock("../../../../launcher/app", () => ({
			startNimblingsProduct: async () => { throw new Error("invalid startup"); },
		}));
		try {
			await expect(runNimblingsCommand(["--no-playwright"], root)).rejects.toThrow("invalid startup");
			expect(lookupWorkspaceStoragePaths(root)).toBeUndefined();
		} finally {
			vi.doUnmock("../../../../launcher/app");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("publishes private state outside the project and removes it on shutdown", async () => {
		const root = mkdtempSync(join(tmpdir(), "launcher-workspace-"));
		const close = vi.fn(async () => {});
		const signals = vi.spyOn(process, "once");
		vi.doMock("../../../../launcher/app", () => ({
			startNimblingsProduct: async () => ({ appServer: { workspaceRoot: root }, webUrl: "http://localhost:4321", close }),
		}));
		try {
			await runNimblingsCommand(["--no-playwright"], root);
			const paths = ensureWorkspaceStoragePaths(root);
			expect(statSync(paths.playwrightFile).mode & 0o777).toBe(0o600);
			expect(statSync(paths.workspaceDir).mode & 0o777).toBe(0o700);
			expect(existsSync(join(root, ".nimblings", "playwright.json"))).toBe(false);
			const stop = signals.mock.calls.find(([name]) => name === "SIGTERM")?.[1];
			if (!stop) throw new Error("Missing shutdown listener");
			stop();
			await vi.waitFor(() => expect(existsSync(paths.playwrightFile)).toBe(false));
			expect(close).toHaveBeenCalledOnce();
			// A failed parent creation must close the product without publishing a state file.
			rmSync(paths.workspaceDir, { recursive: true });
			writeFileSync(paths.workspaceDir, "blocked");
			await expect(runNimblingsCommand(["--no-playwright"], root)).rejects.toThrow();
			expect(close).toHaveBeenCalledTimes(2);
			expect(existsSync(paths.playwrightFile)).toBe(false);
		} finally {
			for (const [name, handler] of signals.mock.calls)
				if (name === "SIGINT" || name === "SIGTERM") process.removeListener(name, handler);
			signals.mockRestore();
			vi.doUnmock("../../../../launcher/app");
			rmSync(root, { recursive: true, force: true });
		}
	});
});

it("limits manage to local global management flags and ignores remote environment defaults", () => {
	expect(parseNimblingsCommandArgs(["manage", "-p", "8000", "--no-open", "--dev", "--no-proxy", "--host", "localhost"],
		"/tmp", { NIMBLINGS_PUBLIC_URL: "https://example.org", NIMBLINGS_SESSION_ID: "private" })).toMatchObject({
		mode: "manage", port: 8000, openBrowser: false, dev: true, noProxy: true, remote: false, sessionId: undefined,
	});
	expect(nimblingsCommandUsage()).toContain("nimblings manage");
	for (const flag of ["--remote", "--workspace", "-w", "--session", "-s", "--playwright", "--host", "--password", "--public-url"])
		expect(() => parseNimblingsCommandArgs(["manage", flag, "0.0.0.0"])).toThrow(/loopback-only/);
});
