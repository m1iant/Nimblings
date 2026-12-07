#!/usr/bin/env bun

import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	closePhase,
	startNimblingsWorkspaceServer,
	type StartedNimblingsWorkspaceServer,
} from "../server";
import { resolveRuntimeModelInference, resolveRuntimeModelRefs } from "../model";
import {
	startNimblingsWebDevServer,
	type StartedNimblingsWebServer,
} from "./productDevServer";

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LOOPBACK_HOST = "127.0.0.1";

export type ProductLauncherOptions = {
	workspaceRoot: string;
	sessionId?: string;
	appPort: number;
	webPort: number;
	openBrowser: boolean;
};

export type StartedNimblingsProduct = {
	appServer: StartedNimblingsWorkspaceServer;
	webServer: StartedNimblingsWebServer;
	webUrl: string;
	close(): Promise<void>;
};

type ProductLauncherParseInput = {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
};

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
	let help = false;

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
			case "--app-port":
				appPort = requirePortArgument(argv, ++index, "--app-port");
				break;
			case "--web-port":
				webPort = requirePortArgument(argv, ++index, "--web-port");
				break;
			case "--no-open":
				openBrowser = false;
				break;
			case "--help":
			case "-h":
				help = true;
				break;
			default:
				throw new Error(`Unknown Nimblings app option: ${argument}`);
		}
	}

	return {
		workspaceRoot,
		sessionId,
		appPort,
		webPort,
		openBrowser,
		help,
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
	let appServer: StartedNimblingsWorkspaceServer | undefined;
	let webServer: StartedNimblingsWebServer | undefined;
	try {
		appServer = await startNimblingsWorkspaceServer({
			workspaceRoot: options.workspaceRoot,
			sessionId: options.sessionId,
			host: LOOPBACK_HOST,
			port: options.appPort,
		});
		webServer = await startNimblingsWebDevServer({
			sourceRoot: SOURCE_ROOT,
			host: LOOPBACK_HOST,
			port: options.webPort,
			appServerUrl: appServer.url,
		});
		const address = webServer.httpServer?.address();
		if (!isAddressInfo(address)) {
			throw new Error("Nimblings WebUI did not bind to a TCP port.");
		}
		const startedAppServer = appServer;
		const startedWebServer = webServer;

		const webUrl = new URL(`/ui`, `http://${LOOPBACK_HOST}:${address.port}`);
		if (startedAppServer.sessionId) {
			webUrl.searchParams.set("session", startedAppServer.sessionId);
		}
		let closePromise: Promise<void> | undefined;
		return {
			appServer: startedAppServer,
			webServer: startedWebServer,
			webUrl: webUrl.toString(),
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

Starts the normal Nimblings AppServer and WebUI for one Workspace, then opens
the WebUI in your default browser. The current directory is the Workspace.

Options:
  --workspace <path>  Use another directory as the Workspace
  --session <id>      Open an existing Session or reserve this draft identity
  --app-port <port>   AppServer port; 0 chooses a free port (default: 0)
  --web-port <port>   WebUI port; 0 chooses a free port (default: 0)
  --no-open           Start both servers without opening a browser
  -h, --help          Show this help

Environment alternatives: NIMBLINGS_SESSION_ID, NIMBLINGS_PORT, NIMBLINGS_WEB_PORT.`;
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

	console.log(`Nimblings WebUI: ${product.webUrl}`);
	console.log(`AppServer: ${product.appServer.url}`);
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
