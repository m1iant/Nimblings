import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { chromium } from "@playwright/test";

import {
	DATABASE_ERD_DRAWIO_PATH,
	DATABASE_ERD_PREVIEW_PATH,
} from "./generateDatabaseDrawio";

export type OpenDatabaseErdOptions = {
	smoke: boolean;
	page_id?: string;
	screenshot_path?: string;
	screenshot_directory?: string;
};

export type DatabaseErdPagePlan = {
	page_ids: string[];
	requested_page: string;
	inspection_order: string[];
	page_screenshots: { page_id: string; file_name: string }[];
};

export type DatabaseErdViewerDriver = {
	select(pageId: string): Promise<void>;
	assertNavigation(pageId: string): Promise<void>;
	screenshot(path: string): Promise<void>;
	activePage(): Promise<string>;
};

type DatabaseErdOperationFailure =
	| { operationFailed: false }
	| { operationFailed: true; operationError: unknown };

export class DatabaseErdResourceCleanupError extends AggregateError {
	readonly operationFailed: boolean;
	readonly operationError: unknown;
	readonly cleanupErrors: readonly unknown[];

	constructor(
		operationFailure: DatabaseErdOperationFailure,
		cleanupErrors: readonly unknown[],
	) {
		const errors = operationFailure.operationFailed
			? [operationFailure.operationError, ...cleanupErrors]
			: [...cleanupErrors];
		super(
			errors,
			operationFailure.operationFailed
				? `Database ER operation failed and cleanup also failed (${cleanupErrors.length} cleanup errors)`
				: `Database ER cleanup failed (${cleanupErrors.length} errors)`,
		);
		this.name = "DatabaseErdResourceCleanupError";
		this.operationFailed = operationFailure.operationFailed;
		this.operationError = operationFailure.operationFailed
			? operationFailure.operationError
			: undefined;
		this.cleanupErrors = [...cleanupErrors];
	}
}

export function parseOpenDatabaseErdOptions(
	cliArguments: readonly string[],
): OpenDatabaseErdOptions {
	const options: OpenDatabaseErdOptions = {
		smoke: cliArguments.includes("--smoke"),
	};
	for (let index = 0; index < cliArguments.length; index += 1) {
		const argument = cliArguments[index];
		if (argument === "--page") {
			const value = cliArguments[index + 1];
			if (!value) throw new Error("--page requires a diagram page ID");
			options.page_id = value;
			index += 1;
		}
		if (argument === "--screenshot") {
			const value = cliArguments[index + 1];
			if (!value)
				throw new Error("--screenshot requires a caller-owned output path");
			options.screenshot_path = resolve(value);
			index += 1;
		}
		if (argument === "--screenshot-dir") {
			const value = cliArguments[index + 1];
			if (!value)
				throw new Error(
					"--screenshot-dir requires a caller-owned output directory",
				);
			options.screenshot_directory = resolve(value);
			index += 1;
		}
	}
	return options;
}

function drawioPageIds(drawio: string): string[] {
	return [...drawio.matchAll(/<diagram\b[^>]*\bid="([^"]+)"/gu)].map(
		(match) => match[1] ?? "",
	);
}

function previewPageIds(preview: string): string[] {
	return [...preview.matchAll(/<section\b[^>]*\bdata-page-id="([^"]+)"/gu)].map(
		(match) => match[1] ?? "",
	);
}

function arraysEqual(
	left: readonly string[],
	right: readonly string[],
): boolean {
	return (
		left.length === right.length &&
		left.every((value, index) => value === right[index])
	);
}

export function createDatabaseErdPagePlan(input: {
	drawio: string;
	preview: string;
	requested_page?: string;
	inspect_all: boolean;
}): DatabaseErdPagePlan {
	const drawioPages = drawioPageIds(input.drawio);
	const previewPages = previewPageIds(input.preview);
	if (drawioPages.length === 0 || !arraysEqual(drawioPages, previewPages))
		throw new Error("draw.io and preview page IDs/order do not match");
	const requestedPage = input.requested_page ?? drawioPages[0];
	if (!requestedPage || !drawioPages.includes(requestedPage))
		throw new Error(`Unknown ER page: ${requestedPage ?? ""}`);
	return {
		page_ids: drawioPages,
		requested_page: requestedPage,
		inspection_order: input.inspect_all ? [...drawioPages] : [],
		page_screenshots: drawioPages.map((pageId, index) => ({
			page_id: pageId,
			file_name: `${String(index).padStart(2, "0")}-${pageId.replaceAll(
				/[^a-zA-Z0-9_-]/gu,
				"_",
			)}.png`,
		})),
	};
}

export async function executeDatabaseErdPagePlan(input: {
	driver: DatabaseErdViewerDriver;
	plan: DatabaseErdPagePlan;
	screenshot_path?: string;
	screenshot_directory?: string;
}): Promise<string[]> {
	const inspected: string[] = [];
	for (const pageId of input.plan.inspection_order) {
		await input.driver.select(pageId);
		await input.driver.assertNavigation(pageId);
		const screenshot = input.plan.page_screenshots.find(
			(item) => item.page_id === pageId,
		);
		if (input.screenshot_directory && screenshot)
			await input.driver.screenshot(
				join(input.screenshot_directory, screenshot.file_name),
			);
		inspected.push(pageId);
	}
	await input.driver.select(input.plan.requested_page);
	await input.driver.assertNavigation(input.plan.requested_page);
	if (input.screenshot_path)
		await input.driver.screenshot(input.screenshot_path);
	const active = await input.driver.activePage();
	if (active !== input.plan.requested_page)
		throw new Error(
			`ER requested-page restore failed: expected ${input.plan.requested_page}, received ${active}`,
		);
	return inspected;
}

export async function withDatabaseErdResourceCleanup<T>(input: {
	operation: () => Promise<T>;
	close_browser: () => Promise<void>;
	stop_listener: () => void;
}): Promise<T> {
	let operationOutcome:
		| { status: "fulfilled"; value: T }
		| { status: "rejected"; reason: unknown };
	try {
		operationOutcome = {
			status: "fulfilled",
			value: await input.operation(),
		};
	} catch (error) {
		operationOutcome = { status: "rejected", reason: error };
	}
	const cleanupErrors: unknown[] = [];
	try {
		await input.close_browser();
	} catch (error) {
		cleanupErrors.push(error);
	}
	try {
		input.stop_listener();
	} catch (error) {
		cleanupErrors.push(error);
	}
	if (operationOutcome.status === "rejected") {
		if (cleanupErrors.length === 0) throw operationOutcome.reason;
		throw new DatabaseErdResourceCleanupError(
			{
				operationFailed: true,
				operationError: operationOutcome.reason,
			},
			cleanupErrors,
		);
	}
	if (cleanupErrors.length === 1) throw cleanupErrors[0];
	if (cleanupErrors.length > 1)
		throw new DatabaseErdResourceCleanupError(
			{ operationFailed: false },
			cleanupErrors,
		);
	return operationOutcome.value;
}

export async function openDatabaseErd(
	options: OpenDatabaseErdOptions,
): Promise<void> {
	const drawio = readFileSync(DATABASE_ERD_DRAWIO_PATH, "utf8");
	const preview = readFileSync(DATABASE_ERD_PREVIEW_PATH, "utf8");
	const plan = createDatabaseErdPagePlan({
		drawio,
		preview,
		requested_page: options.page_id,
		inspect_all: options.smoke || Boolean(options.screenshot_directory),
	});
	if (options.screenshot_directory)
		mkdirSync(options.screenshot_directory, { recursive: true });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/" || url.pathname === "/index.html")
				return new Response(preview, {
					headers: {
						"content-type": "text/html; charset=utf-8",
						"cache-control": "no-store",
					},
				});
			return new Response(null, { status: 204 });
		},
	});
	const resource = {
		pid: process.pid,
		host: server.hostname,
		port: server.port,
		page_count: plan.page_ids.length,
	};
	console.log(`ER_LISTENER ${JSON.stringify(resource)}`);
	let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
	await withDatabaseErdResourceCleanup({
		operation: async () => {
			browser = await chromium.launch({ headless: options.smoke });
			const browserPage = await browser.newPage({
				viewport: { width: 1440, height: 900 },
			});
			await browserPage.goto(
				`http://127.0.0.1:${server.port}/#${encodeURIComponent(plan.requested_page)}`,
				{ waitUntil: "domcontentloaded" },
			);
			await browserPage.waitForFunction(
				() => document.documentElement.dataset.erdReady === "yes",
				undefined,
				{ timeout: 15_000 },
			);
			const driver: DatabaseErdViewerDriver = {
				async select(pageId) {
					await browserPage.locator(`[data-page-target="${pageId}"]`).click();
					await browserPage.waitForFunction(
						(expected) =>
							document.querySelector<HTMLElement>(".erd-page.active")?.dataset
								.pageId === expected &&
							document
								.querySelector<HTMLElement>(`[data-page-target="${expected}"]`)
								?.getAttribute("aria-current") === "page",
						pageId,
					);
				},
				async assertNavigation(pageId) {
					const state = await browserPage.evaluate(() => {
						const navigation = document.querySelector<HTMLElement>(".erd-tabs");
						return {
							buttons: document.querySelectorAll("[data-page-target]").length,
							visible: Boolean(
								navigation && navigation.getBoundingClientRect().height > 0,
							),
							position: navigation
								? getComputedStyle(navigation).position
								: "missing",
							bottom: navigation
								? getComputedStyle(navigation).bottom
								: "missing",
							active:
								document.querySelector<HTMLElement>(".erd-page.active")?.dataset
									.pageId ?? "missing",
						};
					});
					if (
						state.buttons !== plan.page_ids.length ||
						!state.visible ||
						state.position !== "fixed" ||
						state.bottom !== "0px" ||
						state.active !== pageId
					)
						throw new Error(
							`ER viewer state mismatch: ${JSON.stringify(state)}`,
						);
				},
				async screenshot(path) {
					await browserPage.screenshot({ path, fullPage: false });
				},
				async activePage() {
					return browserPage.evaluate(
						() =>
							document.querySelector<HTMLElement>(".erd-page.active")?.dataset
								.pageId ?? "missing",
					);
				},
			};
			await driver.assertNavigation(plan.requested_page);
			const inspectedPages = await executeDatabaseErdPagePlan({
				driver,
				plan,
				screenshot_path: options.screenshot_path,
				screenshot_directory: options.screenshot_directory,
			});
			console.log("READY: true");
			console.log(`pages: ${plan.page_ids.length}`);
			console.log(`tabs: ${plan.page_ids.length}`);
			console.log(`pages inspected: ${JSON.stringify(inspectedPages)}`);
			console.log(
				`switch verified: ${inspectedPages.length === plan.inspection_order.length ? "yes" : "no"}`,
			);
			console.log("navigation visible: yes");
			console.log(`active page: ${plan.requested_page}`);
			if (!options.smoke)
				await browserPage.waitForEvent("close", { timeout: 0 });
		},
		close_browser: async () => browser?.close(),
		stop_listener: () => {
			server.stop(true);
			console.log(`ER_CLEANUP ${JSON.stringify(resource)}`);
		},
	});
}

if (import.meta.main)
	await openDatabaseErd(parseOpenDatabaseErdOptions(process.argv.slice(2)));
