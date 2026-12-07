import { closeAllConnections } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { diagnoseViteFixtureClose } from "../../../support/e2e/viteFixtureClose";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let origin: string;
test.beforeAll(async ({}, info) => {
	server = await createServer({ configFile: false, root: process.cwd(), cacheDir: resolve(info.project.outputDir, "recording-page-vite"),
		optimizeDeps: { entries: ["src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx"] },
		plugins: [react(), { name: "recording-page-fixture", configureServer(vite) {
			vite.middlewares.use(async (request, response, next) => {
				if (request.url !== "/recording-page") return next();
				try {
					response.setHeader("Content-Type", "text/html");
					response.end(await vite.transformIndexHtml("/recording-page", '<!doctype html><html><head><title>Recording page component fixture</title></head><body><div id="root"></div><script type="module">import "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";</script></body></html>'));
				} catch (error) { next(error); }
			});
		} }], server: { host: "127.0.0.1", hmr: false, watch: null } });
	diagnoseViteFixtureClose(server, "recording-page-issues");
	await new Promise<void>(done => server.httpServer!.listen(0, "127.0.0.1", done));
	const address = server.httpServer!.address();
	if (!address || typeof address === "string") throw new Error("Missing fixture listener");
	origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
	closeAllConnections(server?.httpServer);
	await server?.close();
});

for (const theme of ["classic", "notebook"]) for (const viewport of [{ width: 1200, height: 800 }, { width: 1440, height: 900 }]) {
	test(`Teammate name stays on one line (${theme} ${viewport.width})`, async ({ page }, info) => {
		await page.setViewportSize(viewport);
		await page.goto(`${origin}/recording-page`);
		await page.evaluate(async theme => {
			const path = "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";
			(await import(/* @vite-ignore */ path)).mountRecordingPageIssue(theme, "teammate");
		}, theme);
		const row = page.locator('[data-tree-kind="teammate"]');
		await expect(row).toBeVisible();
		await page.screenshot({ path: info.outputPath("teammate.png") });
		if (process.env.NIMBLINGS_TASK98_SHOTS) {
			mkdirSync(process.env.NIMBLINGS_TASK98_SHOTS, { recursive: true });
			await page.screenshot({ path: resolve(process.env.NIMBLINGS_TASK98_SHOTS, `teammate-${theme}-${viewport.width}.png`) });
		}
		const label = row.locator(".tree-item-label");
		const geometry = await label.evaluate(element => {
			const range = document.createRange(); range.selectNodeContents(element);
			const style = getComputedStyle(element);
			return { lines: new Set(Array.from(range.getClientRects(), rect => rect.top)).size, whiteSpace: style.whiteSpace, ellipsis: style.textOverflow, overflow: style.overflowX };
		});
		expect(geometry).toEqual({ lines: 1, whiteSpace: "nowrap", ellipsis: "ellipsis", overflow: "hidden" });
		await row.hover();
		await expect(row).toHaveAttribute("title", "stockkeeper");
	});
}

for (const theme of ["classic", "notebook"]) for (const viewport of [{ width: 1200, height: 800 }, { width: 1440, height: 900 }]) {
	test(`Captain report keeps its last table row (${theme} ${viewport.width})`, async ({ page }, info) => {
		await page.setViewportSize(viewport);
		await page.goto(`${origin}/recording-page`);
		await page.evaluate(async theme => {
			const path = "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";
			(await import(/* @vite-ignore */ path)).mountRecordingPageIssue(theme, "report");
		}, theme);
		const table = page.locator('[data-streamdown="table"]');
		await expect(table).toBeVisible();
		await expect(table.locator("tbody tr")).toHaveCount(6);
		await page.screenshot({ path: info.outputPath("report.png") });
		if (process.env.NIMBLINGS_TASK98_SHOTS) {
			mkdirSync(process.env.NIMBLINGS_TASK98_SHOTS, { recursive: true });
			await page.screenshot({ path: resolve(process.env.NIMBLINGS_TASK98_SHOTS, `report-${theme}-${viewport.width}.png`) });
		}
		const bounds = await table.evaluate(table => {
			const frame = table.parentElement!;
			return { tableBottom: table.getBoundingClientRect().bottom, frameBottom: frame.getBoundingClientRect().bottom };
		});
		expect(bounds.tableBottom, "last row fits in the Markdown table frame").toBeLessThanOrEqual(bounds.frameBottom + 1);
		const last = table.locator("tbody tr").last();
		await last.scrollIntoViewIfNeeded();
		await expect(last).toContainText("multiple_descriptions");
		await expect(page.getByText("That is 136 findings total.", { exact: true })).toBeVisible();
	});
}

for (const theme of ["classic", "notebook"]) for (const viewport of [{ width: 1200, height: 800 }, { width: 1440, height: 900 }]) {
	test(`Process stop and background refresh show coherent state (${theme} ${viewport.width})`, async ({ page }, info) => {
		await page.setViewportSize(viewport);
		await page.route("**/sessions/page-issues/operations/tool_launch", async route => {
			const data = await page.evaluate(async () => {
				const path = "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";
				return (await import(/* @vite-ignore */ path)).processFixture();
			});
			await route.fulfill({ json: data });
		});
		let requested = false;
		let release!: () => void;
		const held = new Promise<void>(done => { release = done; });
		await page.route("**/shell-process/stop", async route => {
			requested = true;
			await held;
			await route.fulfill({ json: { status: "accepted" } });
		});
		await page.goto(`${origin}/recording-page`);
		await page.evaluate(async theme => {
			const path = "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";
			(await import(/* @vite-ignore */ path)).mountRecordingPageIssue(theme, "process");
		}, theme);
		await expect(page.getByTestId("process-state")).toHaveText("Running");
		await page.getByTestId("process-stop").click();
		try {
			await expect.poll(() => requested).toBe(true);
			await expect(page.getByTestId("process-stop")).toHaveText("Stopping…");
			await page.screenshot({ path: info.outputPath("process-stopping.png") });
			if (process.env.NIMBLINGS_TASK98_SHOTS) await page.screenshot({ path: resolve(process.env.NIMBLINGS_TASK98_SHOTS, `process-stopping-${theme}-${viewport.width}.png`) });
			expect.soft(await page.getByTestId("process-state").textContent()).toBe("Stopping…");
		} finally { release(); }
		await page.unroute("**/sessions/page-issues/operations/tool_launch");
		let readStarted = false;
		let releaseRead!: () => void;
		const heldRead = new Promise<void>(done => { releaseRead = done; });
		await page.route("**/sessions/page-issues/operations/tool_launch", async route => {
			readStarted = true;
			await heldRead;
			await route.fulfill({ json: await page.evaluate(async () => {
				const path = "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";
				return (await import(/* @vite-ignore */ path)).processFixture(true);
			}) });
		});
		await page.evaluate(async theme => {
			const path = "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";
			(await import(/* @vite-ignore */ path)).mountRecordingPageIssue(theme, "process", true);
		}, theme);
		try {
			await expect.poll(() => readStarted).toBe(true);
			await expect(page.getByTestId("process-state")).toHaveText("Stopped from the page");
			await expect(page.getByTestId("shell-console-output")).toContainText("Terminated: 15");
			await page.screenshot({ path: info.outputPath("process-ended.png") });
			if (process.env.NIMBLINGS_TASK98_SHOTS) await page.screenshot({ path: resolve(process.env.NIMBLINGS_TASK98_SHOTS, `process-ended-${theme}-${viewport.width}.png`) });
			expect.soft(await page.locator(".async-shell-detail").innerText()).not.toContain("Refreshing details");
		} finally { releaseRead(); }
	});
}

for (const theme of ["classic", "notebook"]) for (const viewport of [{ width: 1200, height: 800 }, { width: 1440, height: 900 }]) {
	test(`Questionnaire explains Answer and keeps the first visible line whole (${theme} ${viewport.width})`, async ({ page }, info) => {
		await page.setViewportSize(viewport);
		await page.route("**/api/**", route => route.fulfill({ json: { status: "not_found" } }));
		await page.goto(`${origin}/recording-page`);
		await page.evaluate(async theme => {
			const path = "/src/test/support/harnesses/e2e/webUI/recordingPageIssues.support.tsx";
			(await import(/* @vite-ignore */ path)).mountRecordingPageIssue(theme, "questionnaire");
		}, theme);
		const form = page.locator(".questionnaire-form");
		await expect(form).toBeVisible();
		await form.getByLabel("Other", { exact: true }).check();
		await form.getByPlaceholder("Your answer").fill("Only France and Germany, every product with movements in either country.");
		await expect(form.getByRole("button", { name: "Answer", exact: true })).toBeEnabled();
		await page.screenshot({ path: info.outputPath("questionnaire.png") });
		if (process.env.NIMBLINGS_TASK98_SHOTS) await page.screenshot({ path: resolve(process.env.NIMBLINGS_TASK98_SHOTS, `questionnaire-${theme}-${viewport.width}.png`) });
		expect.soft(await form.getByTestId("input-request-hint").textContent()).toContain("Click Answer to save your choices. If the Session is paused, use Continue Session to resume.");
		const clippedLines = () => page.locator(".conversation-history-viewport").evaluate(list => {
			const top = list.getBoundingClientRect().top;
			return Array.from(list.querySelectorAll(".message-content p")).flatMap(p => {
				const range = document.createRange(); range.selectNodeContents(p);
				return Array.from(range.getClientRects()).filter(rect => rect.top < top - 1 && rect.bottom > top + 1).map(rect => ({ top: rect.top, bottom: rect.bottom, viewportTop: top }));
			});
		});
		expect.soft(await clippedLines(), "automatic positioning does not cut through the first text line").toEqual([]);
		// Small viewport changes exercise different line positions, independently of the copy height.
		for (const offset of [3, 8, 14]) {
			await page.setViewportSize({ width: viewport.width, height: viewport.height - offset });
			await expect.poll(clippedLines, { message: "resizing keeps the leading text line whole" }).toEqual([]);
		}
	});
}
