import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkAuditReport, expectedAuditFromFiles } from "../../../tooling/replay/commands/scenarioAuditReportChecks";
import { captureApplication, type ApplicationCheckResult } from "../../../tooling/replay/commands/scenarioApplicationChecks";
import { ScenarioBrowserChecks } from "../../../tooling/replay/commands/scenarioBrowserChecks";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";
import { testTime } from "../../../support/common/testTime";

// Static DOM fixtures test framing only: no product host, Scenario, or model is run here.
const csv = {
	catalog: "stock_code,unit_price\n10000,0\n10001,2\n10002,3\n",
	movements: "stock_code,country,sold,returned\n10000,France,1,0\n10001,Germany,0,2\n10002,Japan,1,0\n",
	descriptions: "stock_code,description\n10000,Cup\n10001,Plate\n10002,Bowl\n",
	sampledCountries: ["France", "Germany"],
};
const expected = expectedAuditFromFiles(csv);
function reportHtml(expectation = expected) {
	return `<html data-app-ready="true"><style>body{margin:16px}header{height:1100px}section{margin-bottom:800px}th,td{padding:8px}table{border-collapse:collapse}</style>
	<header><h1>Static framing fixture</h1>${Object.entries({ catalog_rows: expectation.catalogRows, issues: expectation.issues.length, flagged_skus: expectation.flaggedSkus.length, sample_scope: "France, Germany" }).map(([name, value]) => `<span data-metric="${name}">${value}</span>`).join("")}</header>
	<section><div><button data-filter="all" aria-pressed="true">All products</button><button data-filter="issues" aria-pressed="false">Flagged only</button></div><table id="products"><thead><tr><th>SKU</th><th>Findings</th></tr></thead><tbody>${expectation.skuRows.map(sku => `<tr data-sku="${sku}" data-has-issue="${expectation.flaggedSkus.includes(sku)}"><td>${sku}</td><td>Actual fixture row</td></tr>`).join("")}</tbody></table></section>
	<section><select id="source-filter"><option value="all">All source files</option>${Object.keys(expectation.issuesBySource).map(source => `<option>${source}</option>`).join("")}</select><table id="issues"><thead><tr><th>Rule</th><th>SKU</th><th>Source</th></tr></thead><tbody>${expectation.issues.map(issue => `<tr data-rule="${issue.rule}" data-branch="${issue.branch}" data-sku="${issue.sku}" data-source="${issue.source}"><td>${issue.rule}</td><td>${issue.sku}</td><td>${issue.source}</td></tr>`).join("")}</tbody></table></section>
	<section><table id="country-summary"><thead><tr><th>Country</th><th>Sold</th><th>Returned</th><th>Net</th></tr></thead><tbody>${expectation.countries.map(row => `<tr data-country="${row.country}"><td>${row.country}</td>${["sold", "returned", "net"].map(field => `<td data-field="${field}">${row[field as "net"]}</td>`).join("")}</tr>`).join("")}</tbody></table></section>
	<script>for(const button of document.querySelectorAll('[data-filter]'))button.onclick=()=>{for(const b of document.querySelectorAll('[data-filter]'))b.setAttribute('aria-pressed',String(b===button));for(const row of document.querySelectorAll('#products tbody tr'))row.hidden=button.dataset.filter==='issues'&&row.dataset.hasIssue!=='true'};document.querySelector('#source-filter').onchange=e=>{for(const row of document.querySelectorAll('#issues tbody tr'))row.hidden=e.target.value!=='all'&&row.dataset.source!==e.target.value};</script></html>`;
}

describe("audit screenshot framing preparation", () => {
	let browser: Browser;
	let root: string;
	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "nimblings-audit-framing-"));
		await mkdir(join(root, "data"));
		for (const name of ["catalog", "movements", "descriptions"] as const) await writeFile(join(root, `data/${name}.csv`), csv[name]);
		browser = await chromium.launch({ channel: "chromium", headless: true });
	});
	afterAll(async () => {
		await browser?.close();
		if (root) await rm(root, { recursive: true, force: true });
	});
	it.each([{ width: 1200, height: 800 }, { width: 1440, height: 900 }])("keeps tables and selected controls in the actual PNG frame at $width × $height", async viewport => {
		const page = await browser.newPage({ viewport });
		const directory = join(root, String(viewport.width));
		await mkdir(directory);
		try {
			await page.setContent(reportHtml());
			const result: ApplicationCheckResult = { scenarioId: "example-3-parallel-audit", stage: "final-generated-build", status: "failed", ok: false, workspace: root, viewport, checks: [], failures: [], limitations: [], captures: [], metrics: [], browserErrors: [], assets: [] };
			const frames: { name: string; scroll: number; products: string | null; source: string }[] = [];
			const capture = async (name: string) => {
				await captureApplication(page, directory, name, result);
				const table = name.startsWith("products") || name === "only-issues" ? "#products" : name.startsWith("by-source") || name === "issues-table" ? "#issues" : name === "country-summary" ? "#country-summary" : undefined;
				if (table) await browserExpect(page.locator(`${table} thead`)).toBeInViewport({ ratio: 1 });
				if (table === "#products") await browserExpect(page.locator('[data-filter="issues"]')).toBeInViewport({ ratio: 1 });
				if (table === "#issues") await browserExpect(page.locator("#source-filter")).toBeInViewport({ ratio: 1 });
				if (table === "#country-summary") for (const country of csv.sampledCountries) await browserExpect(page.locator(`#country-summary tr[data-country="${country}"]`)).toBeInViewport({ ratio: 1 });
				frames.push({ name, scroll: await page.evaluate(() => scrollY), products: await page.locator('[data-filter="issues"]').getAttribute("aria-pressed"), source: await page.locator("#source-filter").inputValue() });
			};
			await checkAuditReport(page, root, async (ignoredName, check) => check(), capture);
			expect(frames.map(frame => frame.name)).toEqual(["initial", "products-all", "only-issues", "issues-table", "by-source-catalog", "by-source-movements", "country-summary"]);
			expect(frames.filter(frame => frame.name !== "initial").every(frame => frame.scroll > 0)).toBe(true);
			expect(frames.filter(frame => frame.name === "only-issues").map(frame => frame.products)).toEqual(["true"]);
			expect(frames.filter(frame => frame.name.startsWith("by-source")).map(frame => [frame.products, frame.source])).toEqual([["false", "data/catalog.csv"], ["false", "data/movements.csv"]]);
		} finally { await page.close(); }
	});
	it("rejects a selection where every product is flagged, even when both buttons work", async () => {
		const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
		const directory = join(root, "all-flagged");
		await mkdir(join(directory, "data"), { recursive: true });
		const files = { ...csv, catalog: csv.catalog + "10002,4\n" };
		for (const name of ["catalog", "movements", "descriptions"] as const) await writeFile(join(directory, `data/${name}.csv`), files[name]);
		try {
			await page.setContent(reportHtml(expectedAuditFromFiles(files)));
			await expect(checkAuditReport(page, directory, async (ignoredName, check) => check(), async () => {})).rejects.toThrow(/strictly fewer/);
		} finally { await page.close(); }
	});
	it.each(["button only", "wrong visible SKU set"])("rejects a filter that changes button state with %s", async fault => {
		const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
		try {
			await page.setContent(reportHtml());
			await page.evaluate(fault => {
				const button = document.querySelector<HTMLButtonElement>('[data-filter="issues"]')!;
				const original = button.onclick!;
				button.onclick = function(event) {
					original.call(this, event);
					const rows = Array.from(document.querySelectorAll<HTMLElement>('#products tbody tr'));
					if (fault === "button only") rows.forEach(row => row.hidden = false);
					else rows.filter(row => !row.hidden).forEach(row => row.dataset.sku = "10000");
				};
			}, fault);
			await expect(checkAuditReport(page, root, async (ignoredName, check) => check(), async () => {})).rejects.toThrow();
			await browserExpect(page.locator('[data-filter="issues"]')).toHaveAttribute("aria-pressed", "true");
		} finally { await page.close(); }
	});
	it("captures the actual question, answered exchange and final Captain report instead of the canvas or old introduction", async () => {
		const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
		const checks = new ScenarioBrowserChecks(join(root, "product-frames"), "example-3-parallel-audit");
		const action = { action_id: "answer", kind: "input.answer", target: { ref: { type: "pending_input", scope: "for_node", node: { type: "graph_node", scope: "named", graph_binding_id: "graph-audit", name: "sampling_1" } } }, payload: {}, wait_for: { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-audit" }, status: "succeeded" }, timeout_ms: 1000 } as WebUIAction;
		await mkdir(checks.directory);
		try {
			await page.setContent('<div class="content-surface"><div class="conversation-page" data-graph-node-id="sampling_1"><form class="questionnaire-form">Countries: France and Germany</form></div></div>');
			await checks.before(action, page);
			await page.setContent('<div class="content-surface"><div class="react-flow__node" data-id="sampling_1" tabindex="0">Sampling</div><div class="conversation-page" data-graph-node-id="sampling_1" hidden><div class="conversation-input-exchange" data-input-status="answered"><div class="answered-questionnaire">Countries: France and Germany</div><article class="conversation-input-answer">Only France and Germany</article></div></div></div><script>document.querySelector(".react-flow__node").onkeydown=e=>{if(e.key==="Enter"){document.querySelector(".conversation-page").hidden=false;document.querySelector(".react-flow__node").hidden=true}}</script>');
			await checks.after(action, page);
			await page.setContent('<div class="conversation-page"><article class="conversation-turn assistant" aria-label="Assistant message">It has not been started.</article><div style="height:1200px"></div><article class="conversation-turn assistant" aria-label="Assistant message">The audit completed: 136 issues. Open report/index.html. France and Germany.</article></div>');
			await checks.captureAuditCaptainReport(page);
			const pngs = (await readdir(checks.directory)).filter(name => name.endsWith(".png")).sort();
			expect(pngs).toEqual(["01-audit-question.png", "02-audit-answered.png", "03-audit-captain-report.png"]);
			await browserExpect(page.getByText("The audit completed:", { exact: false })).toBeInViewport({ ratio: 1 });
		} finally { await page.close(); }
	});


	it.each([1200, 1440])("fully frames the answered exchange in a fractionally clipped transcript at %s", async width => {
		const page = await browser.newPage({ viewport: { width, height: width === 1200 ? 800 : 900 } });
		const checks = new ScenarioBrowserChecks(join(root, `answered-clip-${width}`), "example-3-parallel-audit");
		await mkdir(checks.directory);
		const action = { action_id: "answer", kind: "input.answer", target: { ref: { type: "pending_input", scope: "for_node", node: { type: "graph_node", scope: "named", graph_binding_id: "graph-audit", name: "sampling_1" } } }, payload: {}, wait_for: { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-audit" }, status: "succeeded" }, timeout_ms: 1000 } as WebUIAction;
		try {
			await page.setContent(`<style>body{margin:0}.conversation-page{position:fixed;left:280px;right:10px;top:46px;height:600px;overflow:hidden}.conversation-history-viewport{height:600px;overflow:auto;transform:translateY(-.5px)}.conversation-input-exchange{height:330px;background:#eef}</style><div class="content-surface"><div class="react-flow__node" data-id="sampling_1" tabindex="0">Sampling</div><div class="conversation-page" data-graph-node-id="sampling_1" hidden><div class="conversation-history-viewport"><div style="height:900px">Previous history</div><div class="conversation-input-exchange" data-input-status="answered"><div class="answered-questionnaire">Countries: France and Germany</div><article class="conversation-input-answer">Only France and Germany</article></div><div style="height:1000px">Later tool results</div></div></div></div><script>document.querySelector('.react-flow__node').onkeydown=e=>{if(e.key==='Enter'){document.querySelector('.conversation-page').hidden=false;document.querySelector('.conversation-history-viewport').scrollTop=900}}</script>`);
			await checks.after(action, page);
			await browserExpect(page.locator('.conversation-input-exchange')).toBeInViewport({ ratio: 1 });
			expect((await readdir(checks.directory)).filter(name => name.endsWith('.png'))).toEqual(['01-audit-answered.png']);
		} finally { await page.close(); }
	});

	it.each([1200, 1440])("frames a long Captain report through the actual transcript and table scroll at %s", async width => {
		const page = await browser.newPage({ viewport: { width, height: width === 1200 ? 800 : 900 } });
		const checks = new ScenarioBrowserChecks(join(root, `long-captain-${width}`), "example-3-parallel-audit");
		await mkdir(checks.directory);
		try {
			await page.setContent(`<style>.conversation-page{height:500px;overflow:auto}article p{margin:16px}th,td{height:44px}</style><div class="conversation-page"><div style="height:1000px">Old introduction</div><article class="conversation-turn assistant" aria-label="Assistant message"><p>I read all three result files.</p><div style="max-height:150px;overflow:auto"><table><thead><tr><th>Check</th><th>Findings</th></tr></thead><tbody>${Array.from({length:6}, (_,i)=>`<tr><td>Check ${i}</td><td>Result ${i}</td></tr>`).join("")}</tbody></table></div><p style="height:500px">Sampling covers France and Germany.</p><p>Open report/index.html with app.js and styles.css.</p></article></div>`);
			await checks.captureAuditCaptainReport(page);
			expect((await readdir(checks.directory)).filter(name => name.endsWith(".png")).sort()).toEqual(["01-audit-captain-report.png", "02-audit-captain-report-findings.png", "03-audit-captain-report-path.png"]);
			await browserExpect(page.getByText("Open report/index.html with app.js and styles.css.")).toBeInViewport({ ratio: 1 });
		} finally { await page.close(); }
	});

	it.each([1200, 1440].flatMap(width => ["stockkeeper-start-recount", "wait-busy-notice", "stockkeeper-free-message"].flatMap(action => (action === "stockkeeper-start-recount" ? [false] : [false, true]).map(rerecorded => ({ width, action, rerecorded })))))("frames the stockkeeper's actual current exchange at $width: $action (rerecorded=$rerecorded)", async ({ width, action, rerecorded }) => {
		const page = await browser.newPage({ viewport: { width, height: width === 1200 ? 800 : 900 } });
		const checks = new ScenarioBrowserChecks(join(root, `stockkeeper-${width}-${action}-${rerecorded}`), "example-3-parallel-audit");
		await mkdir(checks.directory);
		page.setDefaultTimeout(testTime(700));
		const noticeReply = rerecorded ? "The recount was stopped and produced no output." : "The recount process has ended after a stop request; it did not finish normally and produced no output.";
		const freeReply = rerecorded ? "I’m free; I won’t restart it. Read data/movements.csv directly." : "I’m free, and I won’t restart the recount; the audit will read data/movements.csv directly.";
		try {
			await page.setContent(`<style>.content-surface{width:900px;margin-left:240px}.conversation-history-viewport{height:540px;overflow:auto}.conversation-turn,.transcript-tool-row{padding:14px}.background-work-row{position:fixed;left:0;top:60px;width:220px}</style>
			<button class="tree-title" data-tree-item-id="teammate:stockkeeper" onclick="document.querySelector('.teammate-conversation-page').hidden=false;document.querySelector('.async-shell-detail').hidden=true">Stockkeeper</button>
			<div class="background-work-row" data-background-kind="shell"><button class="background-work-title" title="sh scripts/recount.sh">recount.sh</button>Running</div><div class="content-surface"><div class="async-shell-detail" ${action === "wait-busy-notice" ? "" : "hidden"}>Processes</div>
			<div class="teammate-conversation-page" data-teammate-id="stockkeeper" ${action === "wait-busy-notice" ? "hidden" : ""}><div class="conversation-history-viewport"><div style="height:1400px">Old conversation</div>
			<article class="transcript-tool-row" data-tool-outcome="success">Shell sh scripts/recount.sh success Background</article>
			<article class="conversation-turn assistant">Previous reply: recount started.</article>
			${action !== "stockkeeper-start-recount" ? `<article class="conversation-turn tool" data-item-kind="system">System: The background command ended after a stop request.</article><article class="conversation-turn assistant" aria-label="Assistant message" ${rerecorded && action === "wait-busy-notice" ? 'data-pending="true" hidden' : ""}>${noticeReply}</article>` : ""}
			${action === "stockkeeper-free-message" ? `<article class="conversation-turn user">I stopped your recount on the Processes page on purpose. Do not start it again; the audit will read data/movements.csv directly.</article><article class="conversation-turn assistant" aria-label="Assistant message" ${rerecorded ? 'data-pending="true" hidden' : ""}>${freeReply}</article>` : ""}
			</div><button onclick="document.querySelector('.conversation-history-viewport').scrollTop=99999;this.remove()">Back to latest</button></div></div>`);
			if (rerecorded) await page.evaluate(() => { for (const node of Array.from(document.querySelectorAll<HTMLElement>("[data-pending]"))) { const parent = node.parentElement!; node.remove(); setTimeout(() => { node.hidden = false; parent.append(node); }, 200); } });
			const capture = checks.capture.bind(checks);
			checks.capture = async (current, name) => {
				const conversation = current.locator('.teammate-conversation-page:visible');
				if (action !== "stockkeeper-start-recount") expect(await conversation.getByText(action === "wait-busy-notice" ? noticeReply : freeReply, { exact: true }).count()).toBe(1);
				await browserExpect(conversation).toBeVisible();
				await browserExpect(current.getByRole("button", { name: "Back to latest" })).toHaveCount(0, { timeout: testTime(700) });
				if (action === "stockkeeper-start-recount") {
					await browserExpect(conversation.locator('.transcript-tool-row')).toBeInViewport({ ratio: 1 });
					await browserExpect(current.locator('.background-work-row')).toBeInViewport({ ratio: 1 });
				} else if (action === "wait-busy-notice") {
					await browserExpect(conversation.locator('[data-item-kind="system"]')).toBeInViewport({ ratio: 1 });
					await browserExpect(conversation.getByText(noticeReply, { exact: true })).toBeInViewport({ ratio: 1 });
				} else {
					await browserExpect(conversation.locator('.conversation-turn.user')).toBeInViewport({ ratio: 1 });
					await browserExpect(conversation.getByText(freeReply, { exact: true })).toBeInViewport({ ratio: 1 });
				}
				await capture(current, name);
			};
			await checks.after({ action_id: action, kind: action === "wait-busy-notice" ? "scenario.wait" : "conversation.message.submit", payload: {}, wait_for: { kind: "none" } } as WebUIAction, page);
			expect((await readdir(checks.directory)).filter(file => file.endsWith(".png"))).toEqual([`01-${action}.png`]);
		} finally { await page.close(); }
	});

	it.each([1200, 1440].flatMap(width => ["editor-slow-check", "editor-interrupt", "editor-finish"].map(action => ({ width, action }))))("frames the editor's current tools after old history at $width: $action", async ({ width, action }) => {
		const page = await browser.newPage({ viewport: { width, height: width === 1200 ? 800 : 900 } });
		const checks = new ScenarioBrowserChecks(join(root, `editor-${width}-${action}`), "example-4-async-desk");
		await mkdir(checks.directory);
		try {
			await page.setContent(`<style>.content-surface{width:900px}.conversation-history-viewport{height:540px;overflow:auto}.transcript-tool-row,article{padding:14px}</style>
			<div class="content-surface teammate-conversation-page"><div class="conversation-history-viewport"><div style="height:1400px">Old Turn 1</div>
			<article class="transcript-tool-row">Shell command sh scripts/wordcount.sh Background</article>
			<article class="transcript-tool-row">sleep 20; test -s summary.md ${action === "editor-interrupt" ? "Shell interrupted. interrupted" : "running"}</article>
			${action === "editor-interrupt" ? '<div class="turn-interrupted-notice">Turn interrupted</div>' : ""}
			${action === "editor-finish" ? '<article class="transcript-tool-row">Shell Stop</article><article class="conversation-turn assistant" aria-label="Assistant message">Stopped the background word count; test -s summary.md passed.</article>' : ""}
			</div><button onclick="document.querySelector('.conversation-history-viewport').scrollTop=99999;this.remove()">Back to latest</button></div>`);
			const capture = checks.capture.bind(checks);
			checks.capture = async (current, name) => {
				await browserExpect(current.getByRole("button", { name: "Back to latest" })).toHaveCount(0, { timeout: testTime(700) });
				const target = action === "editor-finish" ? current.getByText("Stopped the background word count; test -s summary.md passed.", { exact: true })
					: current.locator(".transcript-tool-row").filter({ hasText: "sleep 20; test -s summary.md" });
				await browserExpect(target).toBeInViewport({ ratio: 1, timeout: testTime(700) });
				if (action !== "editor-finish") await browserExpect(current.getByText("Shell command sh scripts/wordcount.sh Background", { exact: true })).toBeInViewport({ ratio: 1 });
				await capture(current, name);
			};
			await checks.after({ action_id: action, kind: action === "editor-interrupt" ? "conversation.interrupt" : "conversation.message.submit", payload: {}, wait_for: { kind: "none" } } as WebUIAction, page);
			expect((await readdir(checks.directory)).filter(file => file.endsWith(".png"))).toHaveLength(1);
		} finally { await page.close(); }
	});

	it("reopens the final Flow's actual canvas after a tool detail was inspected", async () => {
		const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
		const checks = new ScenarioBrowserChecks(join(root, "book-final-canvas"), "example-4-async-desk");
		await mkdir(checks.directory);
		// Page routing does not intercept APIRequestContext. Supply only the Flow
		// read DTO in this framing fixture; the DOM navigation remains real.
		const flowRead = vi.spyOn(page.request, "get").mockResolvedValue({ ok: () => true, json: async () => ({ status: "ok", session_id: "session", flow_run_id: "final-flow", graph_id: "final-graph", graph: { nodes: [{}, {}] } }) } as Awaited<ReturnType<typeof page.request.get>>);
		try {
			await page.route("http://framing.test/**", async route => {
				await route.fulfill({ contentType: "text/html", body: `<button class="tree-title" data-tree-item-id="flow-run:final-flow" onclick="document.querySelector('.flow-run-page').hidden=false">Run 1</button>
				<section class="operation-detail-page">Old sleep 5 tool detail</section><section class="flow-run-page" hidden><button onclick="document.querySelector('.operation-detail-page').hidden=true;document.querySelector('.graph-page').hidden=false">Open in Graph</button></section>
				<section class="graph-page" data-graph-id="final-graph" hidden><button>Fit all</button><div class="react-flow__node">Write #2</div><div class="react-flow__node">Done</div></section>` });
			});
			await page.goto("http://framing.test/");
			await checks.captureFinalGraph(page, "http://framing.test", "session", "final-flow");
			await browserExpect(page.locator('.graph-page[data-graph-id="final-graph"]')).toBeInViewport({ ratio: 1 });
			await browserExpect(page.locator(".operation-detail-page")).toBeHidden();
			expect(await readdir(checks.directory)).toContain("01-final-graph.png");
		} finally { flowRead.mockRestore(); await page.close(); }
	});

	it("opens the real summary read and scrolls its source quotation into the screenshot", async () => {
		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		const checks = new ScenarioBrowserChecks(join(root, "book-summary"), "example-4-async-desk");
		const quote = "Alice walked beside the quiet river with her sister.";
		await mkdir(checks.directory);
		try {
			await page.setContent(`<div class="transcript-tool-row">Read File data/books.csv <button>Open detail</button></div>
			<div class="transcript-tool-row">Read File summary.md <button onclick="document.querySelector('.operation-detail-page').hidden=false">Open detail</button></div>
			<section class="operation-detail-page" hidden>Read File summary.md<div class="source-code-viewer" style="width:220px;overflow:auto"><button aria-label="Wrap code lines" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true');this.nextElementSibling.style.whiteSpace='pre-wrap'">Wrap</button><code style="white-space:pre"><span style="display:block;height:1400px">Old heading</span><span>“${quote}”</span></code></div></section>`);
			await checks.captureAsyncDeskSummary(page, { summary: `# Book\n“${quote}”`, book_seeds: [{ title: "Book", path: "data/books/one.txt", text: quote }] });
			await browserExpect(page.locator("code > span").last()).toBeInViewport({ ratio: 1 });
			await browserExpect(page.getByRole("button", { name: "Wrap code lines" })).toHaveAttribute("aria-pressed", "true");
			expect(await readdir(checks.directory)).toContain("01-summary-source-quotation.png");
			await expect(checks.captureAsyncDeskSummary(page, { summary: "The summary includes a source-verified quotation.", book_seeds: [] })).rejects.toThrow(/quotation/i);
		} finally { await page.close(); }
	});
	it.each([{ reading: false, failCapture: false, prepend: false }, { reading: true, failCapture: false, prepend: false }, { reading: false, failCapture: true, prepend: false }, { reading: true, failCapture: false, prepend: true }])(
		"HTTP client framing restores Captain across remount (reading=$reading, capture fails=$failCapture, prepend=$prepend)", async ({ reading, failCapture, prepend }) => {
		const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
		const checks = new ScenarioBrowserChecks(join(root, `http-client-${reading}-${failCapture}`), "example-1-http-server");
		try {
			// Only the framing contract: native DOM scrolling, a replacement viewport on
			// tab return, and a latest control. Product follow behavior is tested in e2e.
			await page.setContent(`<style>.conversation-history-viewport{height:320px;overflow:auto}.transcript-tool-row{height:60px}</style>
			<button class="tree-title" data-tree-item-id="captain">Captain</button><main></main>
			<script>
			let following=${!reading}, held=${reading ? 200 : 740}, extra=0, earlier=0;
			const main=document.querySelector('main');
			function renderRoot(){
			 main.innerHTML='<section class="conversation-page" data-conversation-id="captain"><div class="conversation-history-viewport"><div style="height:'+earlier+'px"></div><div class="transcript-tool-row">from your saved checkpoint 10 <button>Open detail</button></div><div data-item-id="held-reply" style="height:'+(1000+extra)+'px">Captain replies</div></div><button class="conversation-return-latest"'+(following?' hidden':'')+'>Back to latest</button></section>';
			 const list=main.querySelector('.conversation-history-viewport'), latest=main.querySelector('.conversation-return-latest');
			 list.scrollTop=following?list.scrollHeight:held;
			 list.addEventListener('scroll',()=>{held=list.scrollTop;if(list.scrollHeight-list.scrollTop-list.clientHeight>48){following=false;latest.hidden=false;}});
			 latest.onclick=()=>{following=true;list.scrollTop=list.scrollHeight;latest.hidden=true;};
			 main.querySelector('.transcript-tool-row button').onclick=()=>{main.innerHTML='<section class="conversation-page" data-conversation-id="client">Task from Captain<div class="conversation-history-viewport"><div class="conversation-turn assistant">six attempts completed</div></div></section>';};
			}
			document.querySelector('.tree-title').onclick=renderRoot;
			window.appendCaptainReply=()=>{extra+=240;${prepend ? "earlier+=240;" : ""}};renderRoot();
			</script>`);
			let captures = 0;
			checks.captureHttp = async () => {
				captures++;
				await page.evaluate(() => (window as unknown as { appendCaptainReply(): void }).appendCaptainReply());
				if (failCapture) throw new Error("owned screenshot failure");
			};
			const held = await page.locator('.conversation-history-viewport').evaluate(el => el.scrollTop);
			const capture = checks.captureHttpExtras(page, "http-p2-wait-client-4-return");
			if (failCapture) await expect(capture).rejects.toThrow("owned screenshot failure");
			else { await capture; expect(captures).toBe(2); }
			await browserExpect(page.locator('.conversation-page[data-conversation-id="captain"]')).toBeVisible();
			const list = page.locator('.conversation-page[data-conversation-id="captain"] .conversation-history-viewport');
			if (reading) {
				expect(await list.evaluate(el => el.scrollTop)).toBe(held + (prepend ? 480 : 0));
				await browserExpect(page.getByRole("button", { name: "Back to latest", exact: true })).toBeVisible();
			} else {
				await browserExpect.poll(() => list.evaluate(el => el.scrollHeight-el.scrollTop-el.clientHeight)).toBeLessThan(2);
				await browserExpect(page.getByRole("button", { name: "Back to latest", exact: true })).toHaveCount(0);
			}
		} finally { await page.close(); }
	});

});
