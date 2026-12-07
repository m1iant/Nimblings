import { closeAllConnections } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { diagnoseViteFixtureClose } from "../../../support/e2e/viteFixtureClose";
import { resolve } from "node:path";
import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";

const command = 'mkdir -p .restart-pids && echo "$$ $(ps -o pgid= -p $$ | tr -d \' \')" > .restart-pids/report-command.pid && node scripts/rebuild-background-report.mjs --input data/very-long-report-name.json';
let server: ViteDevServer;
let origin: string;

test.beforeAll(async ({}, info) => {
	server = await createServer({
		configFile: false, root: process.cwd(), cacheDir: resolve(info.project.outputDir, "background-layout-vite"),
		optimizeDeps: { entries: ["src/test/support/harnesses/e2e/webUI/backgroundRowLayout.support.tsx"] },
		plugins: [react(), {
			name: "background-row-layout-entry",
			configureServer(vite) {
				vite.middlewares.use(async (request, response, next) => {
					if (request.url !== "/background-row") return next();
					try {
						response.setHeader("Content-Type", "text/html");
						response.end(await vite.transformIndexHtml("/background-row", '<!doctype html><html><head><title>Background row fixture</title></head><body><div id="root"></div><script type="module">import "/src/test/support/harnesses/e2e/webUI/backgroundRowLayout.support.tsx";</script></body></html>'));
					} catch (error) { next(error); }
				});
			},
		}],
		server: { host: "127.0.0.1", hmr: false, watch: null },
	});
	// Bind an OS-assigned port directly, without Vite's port=0 -> 5173 default.
	diagnoseViteFixtureClose(server, "background-row-layout");
	await new Promise<void>(resolveListening => server.httpServer!.listen(0, "127.0.0.1", resolveListening));
	const address = server.httpServer!.address();
	if (!address || typeof address === "string") throw new Error("Missing component fixture listener");
	origin = `http://127.0.0.1:${address.port}`;
	console.log("background-row-layout listener", JSON.stringify({ pid: process.pid, origin }));
});
test.afterAll(async () => {
	closeAllConnections(server?.httpServer);
	await server?.close();
});

for (const theme of ["classic", "notebook"]) test(`Background process names, arguments and owners (${theme})`, async ({ page }, info) => {
	const command = "exec /usr/local/bin/node /workspace/scripts/rebuild-background-report.mjs --input data/very-long-report-name.json --server server-3";
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.goto(`${origin}/background-row`);
	await page.evaluate(async ({ theme, command }) => {
		const path = "/src/test/support/harnesses/e2e/webUI/backgroundRowLayout.support.tsx";
		const { mountBackgroundRowLayout } = await import(/* @vite-ignore */ path);
		mountBackgroundRowLayout(theme, command, true);
	}, { theme, command });
	const rows = page.locator(".background-work-row");
	await expect(rows).toHaveCount(3);
	await expect(rows.locator(".background-work-title")).toHaveText(["rebuild-background-report.mjs", "checkpoints.py", "sleep"]);
	await expect(rows.locator(".background-work-owner")).toHaveText(["By Captain", "By Guide Reviewer", "By Nimbling"]);
	await expect(rows.first().locator(".background-work-detail")).toHaveText("--input data/very-long-report-name.json --server server-3");
	await expect(rows.nth(1).locator(".background-work-detail")).toHaveText("--checkpoint 8 --server server-3");
	await expect(rows.first().locator(".background-work-title")).toHaveAttribute("title", command);
	for (const row of await rows.all()) {
		const geometry = await row.evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth,
			owner: element.querySelector(".background-work-owner")!.getBoundingClientRect().right,
			right: element.getBoundingClientRect().right }));
		expect(geometry.scroll).toBeLessThanOrEqual(geometry.client + 1);
		expect(geometry.owner).toBeLessThanOrEqual(geometry.right);
	}
	await page.screenshot({ path: info.outputPath(`issue-8-${theme}-1200.png`) });
});

for (const theme of ["classic", "notebook"]) for (const viewport of [{ width: 1440, height: 900 }, { width: 900, height: 700 }]) {
	test(`Background title and link stay separate (${theme} ${viewport.width}x${viewport.height})`, async ({ page }, info) => {
		await page.setViewportSize(viewport);
		await page.goto(`${origin}/background-row`);
		await page.evaluate(async ({ theme, command }) => {
			const path = "/src/test/support/harnesses/e2e/webUI/backgroundRowLayout.support.tsx";
			const { mountBackgroundRowLayout } = await import(/* @vite-ignore */ path);
			mountBackgroundRowLayout(theme, command);
		}, { theme, command });
		const rows = page.locator(".background-work-row");
		await expect(rows).toHaveCount(2);
		await page.screenshot({ path: info.outputPath("background-row.png") });
		for (const row of await rows.all()) {
			const title = row.locator(".background-work-title");
			const link = row.getByRole("button", { name: "Open conversation", exact: true });
			await title.hover();
			expect.soft(await title.getAttribute("title"), "hover exposes the entire command").toBe(await title.textContent());
			const geometry = await row.evaluate(element => {
				const title = element.querySelector<HTMLElement>(".background-work-title")!;
				const link = element.querySelector<HTMLElement>(".background-row-action")!;
				const status = element.querySelector<HTMLElement>(".background-work-state")!.getBoundingClientRect();
				const range = document.createRange(); range.selectNodeContents(link);
				const text = title.getBoundingClientRect(), action = link.getBoundingClientRect(), row = element.getBoundingClientRect();
				const style = getComputedStyle(title);
				const rowStyle = getComputedStyle(element);
				const overlaps = (a: DOMRect, b: DOMRect) => Math.min(a.right, b.right) > Math.max(a.left, b.left)
					&& Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
				return { actionLeft: action.left, actionRight: action.right, rowRight: row.right,
					contentWidth: element.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight),
					titleActionOverlap: overlaps(text, action), statusActionOverlap: overlaps(status, action),
					textWidth: text.width, clientWidth: title.clientWidth, scrollWidth: title.scrollWidth,
					overflow: style.overflowX, ellipsis: style.textOverflow, whiteSpace: style.whiteSpace,
					linkLines: range.getClientRects().length, actionClient: link.clientWidth, actionScroll: link.scrollWidth,
					statusWidth: status.width, statusTop: status.top, titleBottom: text.bottom,
					actionTop: action.top, statusBottom: status.bottom };
			});
			console.log("background-row geometry", JSON.stringify({ theme, viewport, row: await row.getAttribute("data-background-id"), ...geometry }));
			expect.soft(geometry.textWidth, "command keeps at least 60% of row content width").toBeGreaterThanOrEqual(geometry.contentWidth * 0.6);
			expect.soft(geometry.titleActionOverlap, "title and link boxes do not intersect").toBe(false);
			expect.soft(geometry.statusActionOverlap, "explanation and link boxes do not intersect").toBe(false);
			expect.soft(geometry.actionTop, "conversation link follows the explanation below the title").toBeGreaterThanOrEqual(geometry.statusBottom);
			expect.soft(geometry.whiteSpace).toBe("nowrap");
			expect.soft(geometry.ellipsis).toBe("ellipsis");
			expect.soft(geometry.overflow).toBe("hidden");
			expect.soft(geometry.scrollWidth, "long title actually truncates").toBeGreaterThan(geometry.clientWidth);
			expect.soft(geometry.linkLines, "action stays on one line").toBe(1);
			expect.soft(geometry.actionScroll).toBeLessThanOrEqual(geometry.actionClient + 1);
			expect.soft(geometry.actionRight).toBeLessThanOrEqual(geometry.rowRight);
			expect.soft(geometry.statusWidth, "explanation is not squeezed into the truncated title column").toBeGreaterThanOrEqual(geometry.actionRight - geometry.actionLeft);
			expect.soft(geometry.statusTop).toBeGreaterThanOrEqual(geometry.titleBottom);
			await link.click();
			await expect(page.locator("#opened-conversation")).toHaveText((await row.getAttribute("data-background-id"))!);
		}
	});
}
