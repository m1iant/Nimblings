import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { type StartedNimblingsProduct } from "./app";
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
	status: "ready" | "disabled" | "closed";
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
	const statePath = join(options.workspaceRoot, ".nimblings", "playwright.json");
	let sharedBrowser: SharedBrowser | undefined;

	try {
		sharedBrowser = options.playwright
			? await launchSharedBrowser(product.webUrl, options.noProxy)
			: undefined;
		await writeBrowserState(statePath, {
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
		await writeBrowserState(statePath, browserState(product, "closed"));
		const results = await Promise.allSettled([
			sharedBrowser?.context.close(),
			product.close(),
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

async function writeBrowserState(
	path: string,
	state: BrowserState,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	await chmod(path, 0o600);
}
