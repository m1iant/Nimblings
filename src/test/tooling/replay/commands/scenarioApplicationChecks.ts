import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import {
	expect,
	type Browser,
	type BrowserContext,
	type Page,
} from "@playwright/test";

import { AUDIT_REPORT_CHECKS, AUDIT_REPORT_DIRECTORY, checkAuditReport } from "./scenarioAuditReportChecks";
import { CONVERTER_CHECKS, checkConverterApplication } from "./scenarioConverterChecks";

import { GALLERY_CHECKS, GALLERY_DIRECTORY, checkGallery } from "./scenarioGalleryApplicationChecks";
import { HTTP_APPLICATION_CHECKS, checkHttpApplication } from "./scenarioHttpChecks";

const applications = {
	"json-yaml-converter": { output: "out", checks: CONVERTER_CHECKS },
	"example-2-art-gallery": { output: GALLERY_DIRECTORY, checks: GALLERY_CHECKS },
	"example-1-http-server": { output: ".", checks: HTTP_APPLICATION_CHECKS },
	"example-3-parallel-audit": {
		output: AUDIT_REPORT_DIRECTORY,
		checks: AUDIT_REPORT_CHECKS,
	},
} as const;
export type ApplicationScenarioId = keyof typeof applications;
export type ApplicationCheckResult = {
	scenarioId: string;
	stage: "final-generated-build";
	status: "passed" | "failed" | "not_applicable";
	ok: boolean;
	workspace: string;
	buildDirectory?: string;
	viewport: { width: number; height: number };
	checks: string[];
	failures: string[];
	limitations: string[];
	captures: string[];
	metrics: unknown[];
	browserErrors: string[];
	assets: { path: string; bytes: number; sha256: string }[];
	listener?: {
		owner: "application-acceptance";
		pid: number;
		host: "127.0.0.1";
		port: number;
		url: string;
		closed: boolean;
		portReleased: boolean;
	};
};

function inside(parent: string, child: string) {
	const rel = relative(parent, child);
	return (
		rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"))
	);
}

/** Serves only the caller's actual fresh build. Never builds or copies application code. */
export async function startApplicationBuildListener(
	workspace: string,
	output: string,
) {
	const workspaceRoot = await realpath(workspace);
	const directory = await realpath(resolve(workspaceRoot, output));
	if (!inside(workspaceRoot, directory))
		throw new Error(
			"Application build is outside the supplied Replay workspace.",
		);
	if (!(await stat(directory)).isDirectory())
		throw new Error("Application build directory is missing.");
	const assets: ApplicationCheckResult["assets"] = [];
	for (const name of ["index.html", "app.js", "styles.css"]) {
		const path = await realpath(join(directory, name));
		if (!inside(directory, path))
			throw new Error(`Application asset escapes its build: ${name}`);
		const body = await readFile(path);
		if (!body.length) throw new Error(`Application asset is empty: ${name}`);
		assets.push({
			path: name,
			bytes: body.length,
			sha256: createHash("sha256").update(body).digest("hex"),
		});
	}
	const server = createServer(async (request, response) => {
		try {
			if (request.method !== "GET" && request.method !== "HEAD") {
				response.writeHead(405).end();
				return;
			}
			const pathname = decodeURIComponent(
				new URL(request.url ?? "/", "http://127.0.0.1").pathname,
			);
			const candidate = resolve(
				directory,
				`.${pathname === "/" ? "/index.html" : pathname}`,
			);
			if (!inside(directory, candidate)) {
				response.writeHead(404).end();
				return;
			}
			const file = await realpath(candidate);
			if (!inside(directory, file) || !(await stat(file)).isFile()) {
				response.writeHead(404).end();
				return;
			}
			const mime: Record<string, string> = {
				".html": "text/html; charset=utf-8",
				".js": "text/javascript; charset=utf-8",
				".css": "text/css; charset=utf-8",
				".json": "application/json",
				".svg": "image/svg+xml",
				".png": "image/png",
				".ico": "image/x-icon",
			};
			response.writeHead(200, {
				"content-type": mime[extname(file)] ?? "application/octet-stream",
				"cache-control": "no-store",
			});
			response.end(
				request.method === "HEAD" ? undefined : await readFile(file),
			);
		} catch {
			if (!response.headersSent) response.writeHead(404);
			response.end();
		}
	});
	await new Promise<void>((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Application listener did not allocate a TCP port.");
	const evidence: NonNullable<ApplicationCheckResult["listener"]> = {
		owner: "application-acceptance",
		pid: process.pid,
		host: "127.0.0.1",
		port: address.port,
		url: `http://127.0.0.1:${address.port}`,
		closed: false,
		portReleased: false,
	};
	let closePromise: Promise<void> | undefined;
	return {
		directory,
		assets,
		evidence,
		close() {
			if (closePromise) return closePromise;
			closePromise = (async () => {
				await new Promise<void>((done, reject) => {
					server.close((error) => (error ? reject(error) : done()));
					server.closeAllConnections();
				});
				evidence.closed = !server.listening;
				evidence.portReleased = await new Promise<boolean>((done) => {
					const socket = createConnection({
						host: "127.0.0.1",
						port: address.port,
					});
					const finish = (released: boolean) => {
						socket.destroy();
						done(released);
					};
					socket.once("connect", () => finish(false));
					socket.once("error", (error) =>
						finish((error as NodeJS.ErrnoException).code === "ECONNREFUSED"),
					);
					socket.setTimeout(1000, () => finish(false));
				});
				if (!evidence.closed || !evidence.portReleased)
					throw new Error("Application listener cleanup was not proved.");
			})();
			return closePromise;
		},
	};
}

export function assertScenarioApplicationChecks(
	result: ApplicationCheckResult,
) {
	if (!(result.scenarioId in applications)) return;
	const expected =
		applications[result.scenarioId as ApplicationScenarioId].checks;
	if (
		!result.ok ||
		result.stage !== "final-generated-build" ||
		result.status !== "passed" ||
		expected.some((name) => !result.checks.includes(name)) ||
		!result.listener?.closed ||
		!result.listener.portReleased
	) {
		throw new Error(
			`Required generated application verification incomplete for ${result.scenarioId}: ${result.failures.join("; ") || "missing checks or cleanup"}`,
		);
	}
}

/** Call before the fresh Replay workspace is closed; only this function's pages/listener are closed. */
export async function runScenarioApplicationChecks(input: {
	scenarioId: string;
	workspace: string;
	artifactRoot: string;
	viewport: { width: number; height: number };
	context?: BrowserContext;
	browser?: Browser;
}): Promise<ApplicationCheckResult> {
	const result: ApplicationCheckResult = {
		scenarioId: input.scenarioId,
		stage: "final-generated-build",
		status: "not_applicable",
		ok: true,
		workspace: input.workspace,
		viewport: input.viewport,
		checks: [],
		failures: [],
		limitations: [],
		captures: [],
		metrics: [],
		browserErrors: [],
		assets: [],
	};
	if (input.scenarioId === "example-1-http-server") return checkHttpApplication(input.workspace, input.artifactRoot, result);
	if (!(input.scenarioId in applications)) return result;
	result.ok = false;
	result.status = "failed";
	await mkdir(input.artifactRoot, { recursive: true });
	let listener:
		| Awaited<ReturnType<typeof startApplicationBuildListener>>
		| undefined;
	let ownedContext: BrowserContext | undefined;
	let page: Page | undefined;
	const check = async (name: string, action: () => Promise<void>) => {
		await action();
		result.checks.push(name);
	};
	try {
		listener = await startApplicationBuildListener(
			input.workspace,
			applications[input.scenarioId as ApplicationScenarioId].output,
		);
		result.workspace = await realpath(input.workspace);
		result.buildDirectory = listener.directory;
		result.assets = listener.assets;
		result.listener = listener.evidence;
		if (!input.context) ownedContext = await input.browser?.newContext();
		const context = input.context ?? ownedContext;
		if (!context)
			throw new Error(
				"Application checks need the active browser or its context.",
			);
		page = await context.newPage();
		await page.bringToFront();
		page.setDefaultTimeout(5000);
		page.setDefaultNavigationTimeout(15000);
		await page.setViewportSize(input.viewport);
		await page.emulateMedia({ reducedMotion: "no-preference" });
		page.on("pageerror", (error) =>
			result.browserErrors.push(`pageerror: ${error.message}`),
		);
		page.on("console", (message) => {
			if (message.type() === "error")
				result.browserErrors.push(`console: ${message.text()}`);
		});
		page.on("requestfailed", (request) =>
			result.browserErrors.push(
				`request: ${request.url()} ${request.failure()?.errorText}`,
			),
		);
		page.on("response", (response) => {
			if (response.status() >= 400)
				result.browserErrors.push(
					`HTTP ${response.status()}: ${response.url()}`,
				);
		});
		const response = await page.goto(listener.evidence.url, {
			waitUntil: "load",
		});
		expect(response?.ok(), "The actual generated build loads").toBe(true);
		// Confirm browser-served assets are exactly this run's build files.
		for (const asset of result.assets) {
			const served = await page.request.get(
				`${listener.evidence.url}/${asset.path}`,
			);
			expect(served.ok()).toBe(true);
			expect(
				createHash("sha256")
					.update(await served.body())
					.digest("hex"),
			).toBe(asset.sha256);
		}
		const capture = (name: string) =>
			captureApplication(page!, input.artifactRoot, name, result);
		// Every mapped Scenario has its own explicit check; an unmapped ID never reaches here.
		if (input.scenarioId === "example-3-parallel-audit")
			await checkAuditReport(page, result.workspace, check, capture);
		else if (input.scenarioId === "json-yaml-converter")
			await checkConverterApplication(page, check, capture);
		else if (input.scenarioId === "example-2-art-gallery") await checkGallery(page, check, capture, result);
		else throw new Error(`No application check is implemented for ${input.scenarioId}.`);
		await check("layout", async () => {
			await capture("final");
		});
		await check("browser-health", async () => {
			expect(
				result.browserErrors,
				"Uncaught errors and failed application resources",
			).toEqual([]);
		});
	} catch (error) {
		result.failures.push(
			error instanceof Error ? error.message : String(error),
		);
		if (page)
			await captureApplication(
				page,
				input.artifactRoot,
				"failure",
				result,
				false,
			).catch((error) =>
				result.failures.push(`Failure capture: ${String(error)}`),
			);
	} finally {
		for (const close of [
			() => page?.close(),
			() => ownedContext?.close(),
			() => listener?.close(),
		]) {
			try {
				await close();
			} catch (error) {
				result.failures.push(`Cleanup: ${String(error)}`);
			}
		}
		result.ok =
			result.failures.length === 0 &&
			applications[input.scenarioId as ApplicationScenarioId].checks.every(
				(name) => result.checks.includes(name),
			) &&
			result.listener?.closed === true &&
			result.listener?.portReleased === true;
		result.status = result.ok ? "passed" : "failed";
		await writeFile(
			join(input.artifactRoot, "application-checks.json"),
			`${JSON.stringify(result, null, 2)}\n`,
		);
	}
	return result;
}

export async function captureApplication(
	page: Page,
	directory: string,
	name: string,
	result: ApplicationCheckResult,
	assertLayout = true,
) {
	const metrics = await page.evaluate(() => ({
		viewport: { width: innerWidth, height: innerHeight },
		documentWidth: document.documentElement.scrollWidth,
		documentHeight: document.documentElement.scrollHeight,
		surfaces: Array.from(
			document.querySelectorAll<HTMLElement>(
				".hero,.workspace,.input-card,.visualization-card,.path-card,.notes-card,.masthead,.gallery-grid,.art-card",
			),
		).map((node) => ({
			name: node.className,
			...node.getBoundingClientRect().toJSON(),
			clientWidth: node.clientWidth,
			scrollWidth: node.scrollWidth,
			clientHeight: node.clientHeight,
			scrollHeight: node.scrollHeight,
		})),
	}));
	result.metrics.push({ name, ...metrics });
	const prefix = `${name}-${result.viewport.width}x${result.viewport.height}`;
	// Keep the caller's framing. Resetting here used to turn scrolled table/filter captures
	// into indistinguishable pictures of the report header.
	await page.screenshot({ path: join(directory, `${prefix}.png`) });
	await writeFile(join(directory, `${prefix}.html`), await page.content());
	await writeFile(
		join(directory, `${prefix}.aria.txt`),
		await page.locator("body").ariaSnapshot(),
	);
	result.captures.push(prefix);
	if (name === "final" && metrics.documentHeight > metrics.viewport.height) {
		await page.evaluate(() =>
			scrollTo({
				top: document.documentElement.scrollHeight,
				behavior: "instant",
			}),
		);
		await page.screenshot({ path: join(directory, `${prefix}-bottom.png`) });
		result.captures.push(`${prefix}-bottom`);
	}
	if (!assertLayout) return;
	expect(
		metrics.documentWidth,
		`${name}: page horizontal overflow`,
	).toBeLessThanOrEqual(metrics.viewport.width + 1);
	for (const surface of metrics.surfaces) {
		expect(surface.width, `${surface.name} has usable width`).toBeGreaterThan(
			0,
		);
		expect(surface.height, `${surface.name} has usable height`).toBeGreaterThan(
			0,
		);
		expect(
			surface.scrollWidth - surface.clientWidth,
			`${surface.name} horizontal clipping`,
		).toBeLessThanOrEqual(1);
	}
}
