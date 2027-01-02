import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { ensureWorkspaceStoragePaths } from "../config";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isLoopbackHost, startNimblingsManageServer } from "../server";
import { openProductBrowser } from "./browser";
import type { StartedNimblingsProduct } from "./app";

const BUILT_WEB_INDEX = join(resolve(dirname(fileURLToPath(import.meta.url)), "../.."), "dist", "web", "index.html");

export type SharedBrowser = {
	context: {
		close(): Promise<void>;
		once(event: "close", listener: () => void): unknown;
	};
	endpoint: string;
};

export async function openSharedBrowser(input: {
	url: string;
	port: number;
	chromiumArgs: string[];
}): Promise<SharedBrowser> {
	const { chromium } = await import("@playwright/test");
	const context = await chromium.launchPersistentContext("", {
		headless: false,
		viewport: null,
		args: input.chromiumArgs,
	});
	try {
		const page = context.pages()[0] ?? (await context.newPage());
		await page.goto(input.url, { waitUntil: "domcontentloaded" });
		return {
			context,
			endpoint: `http://127.0.0.1:${input.port}`,
		};
	} catch (error) {
		await context.close();
		throw error;
	}
}

export type NimblingsCommandOptions = {
	mode?: "manage";
	workspaceRoot: string;
	sessionId?: string;
	port: number;
	openBrowser: boolean;
	remote: boolean;
	host?: string;
	password?: string;
	publicUrl?: string;
	dev: boolean;
	playwright: boolean;
	noProxy: boolean;
	help: boolean;
};

type BrowserState = {
	version: 1;
	status: "ready" | "disabled";
	workspace: string;
	session_id?: string;
	web_url: string;
	launcher_pid: number;
	updated_at: string;
	playwright_cdp_endpoint?: string;
};

export function parseNimblingsCommandArgs(
	argv: readonly string[],
	cwd = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): NimblingsCommandOptions {
	const manage = argv[0] === "manage";
	let workspaceRoot = resolve(cwd);
	let sessionId = manage ? undefined : nonBlank(env.NIMBLINGS_SESSION_ID);
	let port = parsePort(env.NIMBLINGS_PORT ?? env.NIMBLINGS_WEB_PORT, "NIMBLINGS_PORT") ?? 0;
	let openBrowser = true;
	let openBrowserExplicit = false;
	let remote = false;
	let host: string | undefined;
	let password = manage ? undefined : nonBlank(env.NIMBLINGS_PASSWORD);
	let publicUrl = manage ? undefined : nonBlank(env.NIMBLINGS_PUBLIC_URL);
	let dev = false;
	let playwright = false;
	let noProxy = false;
	let help = false;

	for (let index = manage ? 1 : 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--") continue;
		if (manage && (!["--port", "-p", "--open", "--no-open", "--dev", "--no-proxy", "-h", "--help", "--host"].includes(argument)
			|| (argument === "--host" && !isLoopbackHost(argv[index + 1] ?? "")))) {
			throw new Error(argument + " is unsupported. nimblings manage is loopback-only and manages global ~/.nimblings data.");
		}
		switch (argument) {
			case "--workspace":
			case "-w":
				workspaceRoot = resolve(cwd, optionValue(argv, ++index, argument));
				break;
			case "--session":
			case "-s":
				sessionId = optionValue(argv, ++index, argument);
				break;
			case "--port":
			case "-p":
				port = parsePort(optionValue(argv, ++index, argument), argument) ?? 0;
				break;
			case "--open":
				openBrowser = true;
				openBrowserExplicit = true;
				break;
			case "--no-open":
				openBrowser = false;
				openBrowserExplicit = true;
				break;
			case "--remote":
				remote = true;
				break;
			case "--host":
				host = optionValue(argv, ++index, argument);
				break;
			case "--password":
				password = optionValue(argv, ++index, argument);
				break;
			case "--public-url":
				publicUrl = optionValue(argv, ++index, argument);
				break;
			case "--dev":
				dev = true;
				break;
			case "--playwright":
				playwright = true;
				break;
			case "--no-playwright":
				playwright = false;
				break;
			case "--no-proxy":
				noProxy = true;
				break;
			case "--help":
			case "-h":
				help = true;
				break;
			default:
				throw new Error(`Unknown nimblings option: ${argument}`);
		}
	}

	const externalRequested =
		remote || Boolean(publicUrl) || (host !== undefined && !isLoopbackHost(host));
	if (externalRequested && playwright) {
		throw new Error("--playwright cannot be combined with --remote, --public-url, or a non-loopback --host.");
	}
	if (externalRequested && dev) {
		throw new Error("--dev cannot be combined with --remote, --public-url, or a non-loopback --host.");
	}
	if ((externalRequested || playwright) && !openBrowserExplicit) {
		openBrowser = false;
	}

	return {
		...(manage ? { mode: "manage" as const } : {}),
		workspaceRoot,
		sessionId,
		port,
		openBrowser,
		remote,
		...(host !== undefined ? { host } : {}),
		...(password !== undefined ? { password } : {}),
		...(publicUrl !== undefined ? { publicUrl } : {}),
		dev,
		playwright,
		noProxy,
		help,
	};
}

export function nimblingsCommandUsage(): string {
	return `Usage: nimblings [options]
       nimblings manage [-p|--port <port>] [--open|--no-open] [--dev] [--no-proxy] [-h|--help]

nimblings manage opens loopback-only management of global ~/.nimblings data,
sessions, attachments, saved credentials and dead temp directories without chat.

Starts Nimblings with the current directory as its Workspace, prints the WebUI
link, and opens it in your default browser.

Options:
  -w, --workspace <path>  Use another directory as the Workspace (default: cwd)
  -s, --session <name>    Open an existing Session or reserve this draft identity
  -p, --port <port>       Port to listen on; 0 chooses a free port (default: 0)
      --no-open           Print the link without opening a browser
      --remote            Allow external access (0.0.0.0) with password protection
      --host <host>       Bind host (non-loopback automatically requires password auth)
      --password <value>  Access password for remote mode (auto-generated if omitted)
      --public-url <url>  External URL behind a reverse proxy/tunnel (e.g. https://nim.example.com)
      --playwright        Open an AI-attachable headed Chromium browser (off by default)
      --no-playwright     Disable Playwright (default)
      --dev               Force Vite dev server mode instead of prebuilt dist/web
      --no-proxy          Clear HTTP(S)/ALL proxy settings and bypass browser proxy
  -h, --help              Show this help

Examples:
  nimblings
  nimblings --port 8080 --no-open
  nimblings --remote
  nimblings --remote --public-url https://nim.example.com

Without --no-proxy, inherited HTTP(S)/ALL proxy settings are used; no proxy is assumed.`;
}

export function clearNimblingsProxyEnvironment(env: NodeJS.ProcessEnv): void {
	for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"])
		delete env[name];
}

export function sharedBrowserChromiumArgs(port: number, noProxy = false): string[] {
	return [
		`--remote-debugging-port=${port}`,
		`--remote-allow-origins=http://127.0.0.1:${port}`,
		...(noProxy ? ["--no-proxy-server"] : []),
	];
}

export async function runNimblingsCommand(
	argv = process.argv.slice(2),
	cwd = process.cwd(),
): Promise<void> {
	const options = parseNimblingsCommandArgs(argv, cwd);
	if (options.help) {
		console.log(nimblingsCommandUsage());
		return;
	}
	if (options.noProxy) clearNimblingsProxyEnvironment(process.env);

	if (options.mode === "manage") return runManagement(options);
	const appModule = await import("./app");
	const { startNimblingsProduct } = appModule;
	const externalRequested =
		options.remote ||
		Boolean(options.publicUrl) ||
		Boolean(options.host && !isLoopbackHost(options.host));
	const singlePort = externalRequested || (!options.dev && existsSync(BUILT_WEB_INDEX));

	const product = await startNimblingsProduct({
		workspaceRoot: options.workspaceRoot,
		sessionId: options.sessionId,
		appPort: singlePort ? options.port : 0,
		webPort: options.port,
		...(options.host ? { host: options.host } : {}),
		...(options.remote ? { remote: true } : {}),
		...(options.password ? { password: options.password } : {}),
		...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
		...(singlePort ? { singlePort: true } : {}),
		...(options.dev ? { liveUpdates: true } : {}),
	});
	let sharedBrowser: SharedBrowser | undefined;
	let statePath: string;

	try {
		statePath = ensureWorkspaceStoragePaths(product.appServer.workspaceRoot).playwrightFile;
		sharedBrowser = options.playwright
			? await launchSharedBrowser(product.webUrl, options.noProxy)
			: undefined;
		writeBrowserState(statePath, {
			...browserState(product, options.playwright ? "ready" : "disabled"),
			playwright_cdp_endpoint: sharedBrowser?.endpoint,
		});
	} catch (error) {
		await Promise.allSettled([
			sharedBrowser?.context.close(),
			product.close(),
		]);
		throw error;
	}

	if (product.authEnabled) {
		console.log("Nimblings Remote WebUI enabled (password required)");
		console.log(`  Local:    ${product.webUrl}`);
		for (const url of product.networkUrls ?? []) {
			console.log(`  Network:  ${url}`);
		}
		if (product.publicWebUrl) {
			console.log(`  Public:   ${product.publicWebUrl}`);
		}
		console.log(
			product.generatedPassword
				? `  Password: ${product.generatedPassword}`
				: "  Password: (custom password configured)",
		);
	} else {
		console.log(`Nimblings WebUI: ${product.webUrl}`);
	}
	console.log(`Workspace: ${product.appServer.workspaceRoot}`);
	if (product.appServer.sessionId) {
		console.log(`Session: ${product.appServer.sessionId}`);
	} else {
		console.log("New conversation: the first accepted Send creates a Session.");
	}
	if (options.playwright) {
		console.log(`Playwright: ready for AI attachment via ${statePath}`);
	}
	if (options.openBrowser && !options.playwright && Object.hasOwn(appModule, "openProductBrowser")) {
		try {
			await appModule.openProductBrowser(product.webUrl);
		} catch (error) {
			console.warn(
				`Could not open the browser automatically: ${error instanceof Error ? error.message : String(error)}`,
			);
			console.warn(`Open this URL manually: ${product.webUrl}`);
		}
	}
	console.log("Press Ctrl+C to stop Nimblings.");

	let shuttingDown = false;
	const shutdown = async (reason: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`Stopping Nimblings (${reason}).`);
		const results = await Promise.allSettled([
			sharedBrowser?.context.close(),
			product.close(),
			removeBrowserState(statePath, product.webUrl),
		]);
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length > 0) {
			throw new AggregateError(failures, "Nimblings shutdown failed.");
		}
	};
	const requestShutdown = (reason: string) => {
		void shutdown(reason).catch((error) => {
			console.error(error);
			process.exitCode = 1;
		});
	};

	process.once("SIGINT", () => requestShutdown("SIGINT"));
	process.once("SIGTERM", () => requestShutdown("SIGTERM"));
	sharedBrowser?.context.once("close", () => requestShutdown("browser closed"));
}

function optionValue(
	argv: readonly string[],
	index: number,
	option: string,
): string {
	const value = argv[index]?.trim();
	if (!value || value.startsWith("-")) {
		throw new Error(`${option} requires a value.`);
	}
	return value;
}

function parsePort(
	value: string | undefined,
	label: string,
): number | undefined {
	if (!nonBlank(value)) return undefined;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
		throw new Error(`${label} must be an integer from 0 through 65535.`);
	}
	return parsed;
}

function nonBlank(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

async function launchSharedBrowser(url: string, noProxy: boolean): Promise<SharedBrowser> {
	const port = await availableLoopbackPort();
	return openSharedBrowser({
		url,
		port,
		chromiumArgs: sharedBrowserChromiumArgs(port, noProxy),
	});
}

async function availableLoopbackPort(): Promise<number> {
	const server = createServer();
	const port = await new Promise<number>((resolvePort, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address() as AddressInfo;
			resolvePort(address.port);
		});
	});
	await new Promise<void>((resolveClose, reject) => {
		server.close((error) => (error ? reject(error) : resolveClose()));
	});
	return port;
}

function browserState(
	product: StartedNimblingsProduct,
	status: BrowserState["status"],
): BrowserState {
	return {
		version: 1,
		status,
		workspace: product.appServer.workspaceRoot,
		...(product.appServer.sessionId
			? { session_id: product.appServer.sessionId }
			: {}),
		web_url: product.webUrl,
		launcher_pid: process.pid,
		updated_at: new Date().toISOString(),
	};
}

function writeBrowserState(path: string, state: BrowserState): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	if (!lstatSync(dirname(path)).isDirectory()) throw new Error("Unsafe workspace state directory.");
	chmodSync(dirname(path), 0o700);
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

async function removeBrowserState(path: string, webUrl: string): Promise<void> {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) return;
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return;
			const state = JSON.parse(readFileSync(fd, "utf8")) as BrowserState | null;
			if (state?.launcher_pid !== process.pid || state.web_url !== webUrl) return;
			const current = lstatSync(path);
			if (current.dev === opened.dev && current.ino === opened.ino) rmSync(path, { force: true });
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!(error instanceof SyntaxError) && code !== "ENOENT" && code !== "ELOOP") throw error;
	}
}

async function runManagement(options: NimblingsCommandOptions) {
	const devPort = options.dev ? options.port || await availableLoopbackPort() : undefined;
	const server = await startNimblingsManageServer({ port: devPort ? 0 : options.port, devPort });
	let web: import("./productDevServer").StartedNimblingsWebServer | undefined;
	try {
		let url = server.manageUrl;
		if (devPort) {
			const { startNimblingsWebDevServer } = await import("./productDevServer");
			web = await startNimblingsWebDevServer({
				sourceRoot: resolve(dirname(BUILT_WEB_INDEX), "../.."), host: server.host,
				port: devPort, appServerUrl: server.url, manage: true,
			});
			url = "http://" + server.host + ":" + devPort + "/?manage=1";
		}
		console.log("Nimblings Data Management: " + url);
		if (options.openBrowser) await openProductBrowser(url).catch(() => console.warn("Could not open browser."));
		await new Promise<void>(resolve => {
			function stop() {
				process.off("SIGINT", stop);
				process.off("SIGTERM", stop);
				resolve();
			}
			process.once("SIGINT", stop);
			process.once("SIGTERM", stop);
		});
	} finally {
		await Promise.all([web?.close(), server.close()]);
	}
}
