import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { ensureWorkspaceStoragePaths } from "../config";
import { createServer, type AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import type { StartedNimblingsProduct } from "./app";
import { chromium } from "@playwright/test";


export type SharedBrowser = {
	context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
	endpoint: string;
};

export async function openSharedBrowser(input: {
	url: string;
	port: number;
	chromiumArgs: string[];
}): Promise<SharedBrowser> {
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
	workspaceRoot: string;
	sessionId?: string;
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
): NimblingsCommandOptions {
	let sessionId: string | undefined;
	let playwright = true;
	let noProxy = false;
	let help = false;

	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		switch (argument) {
			case "--session":
			case "-s":
				sessionId = optionValue(argv, ++index, argument);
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

	return { workspaceRoot: resolve(cwd), sessionId, playwright, noProxy, help };
}

export function nimblingsCommandUsage(): string {
	return `Usage: nimblings [options]

Starts Nimblings with the current directory as its Workspace.

Options:
  -s, --session <name>  Open an existing Session or reserve this draft identity
      --playwright      Open an AI-attachable headed browser (default)
      --no-playwright   Start the WebUI without opening a browser
      --no-proxy        Clear HTTP(S)/ALL proxy settings and bypass browser proxy
  -h, --help            Show this help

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

	const { startNimblingsProduct } = await import("./app");
	const product = await startNimblingsProduct({
		workspaceRoot: options.workspaceRoot,
		sessionId: options.sessionId,
		appPort: 0,
		webPort: 0,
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

	console.log(`Nimblings WebUI: ${product.webUrl}`);
	console.log(`Workspace: ${product.appServer.workspaceRoot}`);
	if (product.appServer.sessionId) {
		console.log(`Session: ${product.appServer.sessionId}`);
	} else {
		console.log("New conversation: the first accepted Send creates a Session.");
	}
	console.log(
		options.playwright
			? `Playwright: ready for AI attachment via ${statePath}`
			: "Playwright: disabled",
	);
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
