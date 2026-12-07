import { describe, expect, it } from "vitest";

import {
	clearNimblingsProxyEnvironment,
	nimblingsCommandUsage,
	parseNimblingsCommandArgs,
	sharedBrowserChromiumArgs,
} from "../../../../launcher/nimblingsCommand";

describe("nimblings command", () => {
	it("uses the current directory and enables Playwright by default", () => {
		expect(parseNimblingsCommandArgs([], "/tmp/example-project")).toEqual({
			workspaceRoot: "/tmp/example-project",
			sessionId: undefined,
			playwright: true,
			noProxy: false,
			help: false,
		});
	});

	it("accepts a Session name and disables Playwright", () => {
		expect(
			parseNimblingsCommandArgs(
				["--session", "gary-demo", "--no-playwright"],
				"/tmp/example-project",
			),
		).toMatchObject({ sessionId: "gary-demo", playwright: false });
	});

	it("accepts the short Session option and explicit Playwright option", () => {
		expect(
			parseNimblingsCommandArgs(
				["-s", "gallery", "--no-playwright", "--playwright"],
				"/tmp/example-project",
			),
		).toMatchObject({ sessionId: "gallery", playwright: true });
	});

	it("accepts no-proxy independently of browser and Session selection", () => {
		expect(parseNimblingsCommandArgs(["--session", "sample-session", "--no-proxy"], "/tmp/sample-session")).toMatchObject({
			sessionId: "sample-session", playwright: true, noProxy: true,
		});
		expect(parseNimblingsCommandArgs(["--no-proxy", "--no-playwright"], "/tmp/sample-session")).toMatchObject({
			playwright: false, noProxy: true,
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
	])("rejects invalid arguments", (argv, message) => {
		expect(() =>
			parseNimblingsCommandArgs(argv, "/tmp/example-project"),
		).toThrow(message);
	});

	it("documents the command options and the proxy default", () => {
		const usage = nimblingsCommandUsage();
		expect(usage).toContain("--session <name>");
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
