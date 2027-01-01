#!/usr/bin/env bun

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	closePhase,
	generateAccessPassword,
	isLoopbackHost,
	startNimblingsWorkspaceServer,
	type StartedNimblingsWorkspaceServer,
} from "../server";
import { resolveRuntimeModelInference, resolveRuntimeModelRefs } from "../model";
import type { StartedNimblingsWebServer } from "./productDevServer";

export const NIMBLINGS_SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const NIMBLINGS_WEB_DIST_DIR = join(NIMBLINGS_SOURCE_ROOT, "dist", "web");
const LOOPBACK_HOST = "127.0.0.1";

export type ProductLauncherOptions = {
	workspaceRoot: string;
	sessionId?: string;
	appPort: number;
	webPort: number;
	openBrowser: boolean;
	host?: string;
	remote?: boolean;
	password?: string;
	publicUrl?: string;
	singlePort?: boolean;
	webDistDir?: string;
	liveUpdates?: boolean;
};

export type StartedNimblingsProduct = {
	appServer: StartedNimblingsWorkspaceServer;
	webServer?: StartedNimblingsWebServer;
	webUrl: string;
	networkUrls?: string[];
	publicWebUrl?: string;
	authEnabled?: boolean;
	generatedPassword?: string;
	singlePort?: boolean;
	close(): Promise<void>;
};

type ProductLauncherParseInput = {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
};

export function hasBuiltWebUi(webDistDir = NIMBLINGS_WEB_DIST_DIR): boolean {
	return existsSync(join(webDistDir, "index.html"));
}

export function listLanUrls(port: number, sessionId?: string): string[] {
	const urls: string[] = [];
	const seen = new Set<string>();
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.internal || entry.family !== "IPv4") continue;
			if (seen.has(entry.address)) continue;
			seen.add(entry.address);
			urls.push(buildUiUrl(`http://${entry.address}:${port}`, sessionId));
		}
	}
	return urls;
}

export function buildUiUrl(origin: string, sessionId?: string): string {
	const url = new URL("/ui", origin);
	if (sessionId) url.searchParams.set("session", sessionId);
	return url.toString();
}

export function parseProductLauncherArgs(
	argv: readonly string[],
	input: ProductLauncherParseInput = {},
): ProductLauncherOptions & { help: boolean } {
	const env = input.env ?? process.env;
	const callerCwd = resolve(input.cwd ?? process.cwd());
	let workspaceRoot = callerCwd;
	let sessionId = nonBlank(env.NIMBLINGS_SESSION_ID);
	let appPort = parsePort(env.NIMBLINGS_PORT, "NIMBLINGS_PORT") ?? 0;
	let webPort = parsePort(env.NIMBLINGS_WEB_PORT, "NIMBLINGS_WEB_PORT") ?? 0;
	let openBrowser = true;
	let openBrowserExplicit = false;
	let help = false;
	let host: string | undefined;
	let remote = false;
	let password = nonBlank(env.NIMBLINGS_PASSWORD);
	let publicUrl = nonBlank(env.NIMBLINGS_PUBLIC_URL);
	let singlePort = false;

	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--") continue;
		switch (argument) {
			case "--workspace":
				workspaceRoot = resolve(
					callerCwd,
					requireArgumentValue(argv, ++index, "--workspace"),
				);
				break;
			case "--session":
				sessionId = requireArgumentValue(argv, ++index, "--session");
				break;
			case "--port":
				webPort = requirePortArgument(argv, ++index, "--port");
				singlePort = true;
				break;
			case "--app-port":
				appPort = requirePortArgument(argv, ++index, "--app-port");
				break;
			case "--web-port":
				webPort = requirePortArgument(argv, ++index, "--web-port");
				break;
			case "--host":
				host = requireArgumentValue(argv, ++index, "--host");
				break;
			case "--remote":
				remote = true;
				break;
			case "--password":
				password = requireArgumentValue(argv, ++index, "--password");
				break;
			case "--public-url":
				publicUrl = requireArgumentValue(argv, ++index, "--public-url");
				break;
			case "--single-port":
				singlePort = true;
				break;
			case "--no-open":
				openBrowser = false;
				openBrowserExplicit = true;
				break;
			case "--open":
				openBrowser = true;
				openBrowserExplicit = true;
				break;
			case "--help":
			case "-h":
				help = true;
				break;
			default:
				throw new Error(`Unknown Nimblings app option: ${argument}`);
		}
	}

	const externalRequested = remote || Boolean(publicUrl) || (host !== undefined && !isLoopbackHost(host));
	if (externalRequested && !openBrowserExplicit) {
		openBrowser = false;
	}

	return {
		workspaceRoot,
		sessionId,
		appPort,
		webPort,
		openBrowser,
		help,
		...(host !== undefined ? { host } : {}),
		...(remote ? { remote } : {}),
		...(password !== undefined ? { password } : {}),
		...(publicUrl !== undefined ? { publicUrl } : {}),
		...(singlePort ? { singlePort } : {}),
	};
}

export function formatProductModelRuntimeBanner(modelRuntime: StartedNimblingsWorkspaceServer["modelRuntime"]): string[] {
	const runtimeConfig = modelRuntime.config;
	if (modelRuntime.source === "invalid_project_config" || !runtimeConfig) return [];
	const refs = resolveRuntimeModelRefs({ runtimeConfig });
	const roles = [
		["Default agent", "captain_graph_generator", refs.captainGraphGeneratorModel],
		["Default AINode", "flow_runtime", refs.flowRuntimeModel],
		["Nimbling", "nimbling_agent", refs.nimblingModel],
	] as const;
	const selections = roles.map(([label, slot, model]) => {
		const effort = resolveRuntimeModelInference({ slot, model, runtimeConfig })?.reasoning_effort;
		return { label, value: `${model.provider_id}/${model.model_id}${effort ? ` (${effort} effort)` : ""}` };
	});
	const source = modelRuntime.source === "built_in_default" ? " [built-in default]" : "";
	return selections.filter((selection, index) => index === 0 || selection.value !== selections[0]!.value)
		.map(({ label, value }) => `${label} model: ${value}${source}`);
}

export async function startNimblingsProduct(
	options: Omit<ProductLauncherOptions, "openBrowser">,
): Promise<StartedNimblingsProduct> {
	const explicitHost = options.host?.trim();
	const externalRequested =
		Boolean(options.remote) ||
		Boolean(options.publicUrl) ||
		Boolean(explicitHost && !isLoopbackHost(explicitHost));
	const useSinglePort =
		Boolean(options.singlePort) ||
		externalRequested ||
		Boolean(options.webDistDir) ||
		Boolean(options.password);

	if (useSinglePort) {
		return startSinglePortProduct(options, externalRequested);
	}

	let appServer: StartedNimblingsWorkspaceServer | undefined;
	let webServer: StartedNimblingsWebServer | undefined;
	try {
		appServer = await startNimblingsWorkspaceServer({
			workspaceRoot: options.workspaceRoot,
			sessionId: options.sessionId,
			host: LOOPBACK_HOST,
			port: options.appPort,
		});
		const { startNimblingsWebDevServer } = await import("./productDevServer");
		webServer = await startNimblingsWebDevServer({
			sourceRoot: NIMBLINGS_SOURCE_ROOT,
			liveUpdates: options.liveUpdates ?? false,
			host: LOOPBACK_HOST,
			port: options.webPort,
			appServerUrl: appServer.url,
		});
		const address = webServer.httpServer?.address();
		if (!isAddressInfo(address)) {
			throw new Error("Nimblings WebUI did not bind to a TCP port.");
		}
		appServer.addTrustedHost(`${LOOPBACK_HOST}:${address.port}`);
		appServer.addTrustedHost(`localhost:${address.port}`);
		const startedAppServer = appServer;
		const startedWebServer = webServer;

		const webUrl = buildUiUrl(`http://${LOOPBACK_HOST}:${address.port}`, startedAppServer.sessionId);
		let closePromise: Promise<void> | undefined;
		return {
			appServer: startedAppServer,
			webServer: startedWebServer,
			webUrl,
			close() {
				// Concurrent callers share one close; a failed one is forgotten so a later call can retry it.
				closePromise ??= closeProductServers(
					startedWebServer,
					startedAppServer,
				).catch((error) => {
					closePromise = undefined;
					throw error;
				});
				return closePromise;
			},
		};
	} catch (error) {
		await Promise.allSettled([webServer?.close(), appServer?.close()]);
		throw error;
	}
}

async function startSinglePortProduct(
	options: Omit<ProductLauncherOptions, "openBrowser">,
	externalRequested: boolean,
): Promise<StartedNimblingsProduct> {
	const webDistDir = options.webDistDir ?? NIMBLINGS_WEB_DIST_DIR;
	if (!hasBuiltWebUi(webDistDir)) {
		throw new Error(
			`Built WebUI not found at ${webDistDir}. Run "bun run build:web" or "./scripts/install.sh" first.`,
		);
	}
	const host = options.host?.trim() || (options.remote ? "0.0.0.0" : LOOPBACK_HOST);
	const port = options.webPort || options.appPort || 0;
	const requireAuth = externalRequested || Boolean(options.password);
	const customPassword = options.password?.trim();
	const generatedPassword = requireAuth && !customPassword ? generateAccessPassword() : undefined;
	const password = requireAuth ? (customPassword || generatedPassword) : undefined;

	const appServer = await startNimblingsWorkspaceServer({
		workspaceRoot: options.workspaceRoot,
		sessionId: options.sessionId,
		host,
		port,
		webDistDir,
		...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
		...(password ? { remoteAuth: { password } } : {}),
	});

	const boundPort = appServer.listener.port;
	const localOrigin = `http://${host === "0.0.0.0" || host === "::" ? LOOPBACK_HOST : host.includes(":") ? `[${host}]` : host}:${boundPort}`;
	const webUrl = buildUiUrl(localOrigin, appServer.sessionId);
	const networkUrls = host === "0.0.0.0" || host === "::"
		? listLanUrls(boundPort, appServer.sessionId)
		: undefined;
	const publicWebUrl = options.publicUrl
		? buildUiUrl(new URL(options.publicUrl).origin, appServer.sessionId)
		: undefined;

	let closePromise: Promise<void> | undefined;
	return {
		appServer,
		webUrl,
		...(networkUrls && networkUrls.length > 0 ? { networkUrls } : {}),
		...(publicWebUrl ? { publicWebUrl } : {}),
		authEnabled: requireAuth,
		...(generatedPassword ? { generatedPassword } : {}),
		singlePort: true,
		close() {
			closePromise ??= closePhase("AppServer", () => appServer.close()).catch((error) => {
				closePromise = undefined;
				throw error;
			});
			return closePromise;
		},
	};
}

export async function openProductBrowser(url: string): Promise<void> {
	const command = browserOpenCommand(url, process.platform);
	await new Promise<void>((resolvePromise, rejectPromise) => {
		const child = spawn(command.executable, command.args, {
			detached: true,
			stdio: "ignore",
		});
		child.once("error", rejectPromise);
		child.once("spawn", () => {
			child.unref();
			resolvePromise();
		});
	});
}

export function browserOpenCommand(
	url: string,
	platform: NodeJS.Platform,
): { executable: string; args: string[] } {
	switch (platform) {
		case "darwin":
			return { executable: "/usr/bin/open", args: [url] };
		case "win32":
			return {
				executable: "rundll32.exe",
				args: ["url.dll,FileProtocolHandler", url],
			};
		default:
			return { executable: "xdg-open", args: [url] };
	}
}

function requireArgumentValue(
	argv: readonly string[],
	index: number,
	option: string,
): string {
	const value = nonBlank(argv[index]);
	if (!value || value.startsWith("--")) {
		throw new Error(`${option} requires a value.`);
	}
	return value;
}

function requirePortArgument(
	argv: readonly string[],
	index: number,
	option: string,
): number {
	return parsePort(requireArgumentValue(argv, index, option), option) ?? 0;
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

function isAddressInfo(
	address: string | AddressInfo | null | undefined,
): address is AddressInfo {
	return !!address && typeof address === "object" && "port" in address;
}

async function closeProductServers(
	webServer: StartedNimblingsWebServer,
	appServer: StartedNimblingsWorkspaceServer,
): Promise<void> {
	const results = await Promise.allSettled([
		closePhase("Web server", () => webServer.close()),
		closePhase("AppServer", () => appServer.close()),
	]);
	const failures = results.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (failures.length > 0) {
		throw new AggregateError(failures, "Nimblings product shutdown failed.");
	}
}

function usage(): string {
	return `Usage: bun run app -- [options]

Starts Nimblings for one Workspace, then opens the WebUI in your default
browser. The current directory is the Workspace.

Options:
  --workspace <path>    Use another directory as the Workspace
  --session <id>        Open an existing Session or reserve this draft identity
  --port <port>         Single-port WebUI + API port (uses dist/web)
  --app-port <port>     AppServer port in dev mode; 0 chooses a free port (default: 0)
  --web-port <port>     WebUI port; 0 chooses a free port (default: 0)
  --remote              Listen on 0.0.0.0 with password authentication (single-port)
  --host <host>         Bind host (non-loopback automatically enables password auth)
  --password <value>    Custom access password (auto-generated in --remote mode if omitted)
  --public-url <url>    External URL when behind a reverse proxy/tunnel (e.g. https://nim.example.com)
  --no-open             Start without opening a browser
  -h, --help            Show this help

Environment alternatives: NIMBLINGS_SESSION_ID, NIMBLINGS_PORT, NIMBLINGS_WEB_PORT, NIMBLINGS_PASSWORD, NIMBLINGS_PUBLIC_URL.`;
}

async function runProductLauncher(): Promise<void> {
	const options = parseProductLauncherArgs(process.argv.slice(2));
	if (options.help) {
		console.log(usage());
		return;
	}

	const product = await startNimblingsProduct(options);
	let closing = false;
	const shutdown = async (signal: NodeJS.Signals) => {
		if (closing) return;
		closing = true;
		console.log(`Received ${signal}; stopping Nimblings.`);
		try {
			await product.close();
			process.exit(0);
		} catch (error) {
			console.error(error);
			process.exit(1);
		}
	};
	process.once("SIGINT", (signal) => void shutdown(signal));
	process.once("SIGTERM", (signal) => void shutdown(signal));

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
		if (!product.singlePort) {
			console.log(`AppServer: ${product.appServer.url}`);
		}
	}
	console.log(`Workspace: ${product.appServer.workspaceRoot}`);
	console.log(`Project config: ${product.appServer.configPath}`);
	if (product.appServer.db) {
		console.log(`Session DB: ${product.appServer.db.session.db_path}`);
	}
	if (product.appServer.sessionId) {
		console.log(`Session: ${product.appServer.sessionId}`);
	} else {
		console.log("New conversation: the first accepted Send creates a Session.");
	}
	if (product.appServer.modelRuntime.source === "invalid_project_config") {
		console.warn(
			"Model runtime configuration is invalid. Fix the diagnostics reported for the project config before running AI work.",
		);
	} else {
		for (const line of formatProductModelRuntimeBanner(product.appServer.modelRuntime)) console.log(line);
	}

	if (options.openBrowser) {
		try {
			await openProductBrowser(product.webUrl);
			console.log("Opened the WebUI in the default browser.");
		} catch (error) {
			console.warn(
				`Could not open the browser automatically: ${error instanceof Error ? error.message : String(error)}`,
			);
			console.warn(`Open this URL manually: ${product.webUrl}`);
		}
	}
	console.log("Press Ctrl+C to stop Nimblings.");
}

if (import.meta.main) {
	await runProductLauncher().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
