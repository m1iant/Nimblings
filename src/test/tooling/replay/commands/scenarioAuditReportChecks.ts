import { evaluateBusyTeammate, type BusyTeammateFacts } from "./scenarioBusyTeammateChecks";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";

import { parseCsv } from "../openData/csv";

/** Expectations are recomputed from source seeds, never the branches' result.json or generated page. */
export const AUDIT_SAMPLED_COUNTRIES = ["France", "Germany"] as const;
export const AUDIT_REPORT_DIRECTORY = "report";
export const AUDIT_REPORT_CHECKS = ["ready", "metrics", "products", "issues-sources", "country-summary", "filters", "layout", "browser-health"] as const;
export type AuditIssue = Readonly<{ branch: "consistency" | "inventory" | "sampling"; rule: string; sku: string; source: string }>;
export type ExpectedAudit = Readonly<{
 catalogRows: number; skuRows: readonly string[]; issues: readonly AuditIssue[];
 flaggedSkus: readonly string[]; issuesBySource: Readonly<Record<string, number>>;
 countries: readonly Readonly<{ country: string; sold: number; returned: number; net: number }>[];
}>;
const CATALOG="data/catalog.csv", MOVEMENTS="data/movements.csv", DESCRIPTIONS="data/descriptions.csv";

export function expectedAuditFromFiles(input: {catalog:string;movements:string;descriptions:string;sampledCountries:readonly string[]}): ExpectedAudit {
 const catalog=parseCsv(input.catalog), movements=parseCsv(input.movements), descriptions=parseCsv(input.descriptions);
 const codes=[...new Set(catalog.map(row=>row.stock_code!))].sort();
 const issues:AuditIssue[]=[];
 const add=(branch:AuditIssue["branch"],rule:string,sku:string,source:string)=>issues.push({branch,rule,sku,source});
 for(const code of codes){
  const prices=catalog.filter(row=>row.stock_code===code);
  if(prices.length>1)add("consistency","duplicate_sku",code,CATALOG);
  if(prices.some(row=>Number(row.unit_price)<=0))add("consistency","bad_price",code,CATALOG);
  if(!/^\d{5}[a-z]*$/i.test(code))add("consistency","non_product_code",code,CATALOG);
 }
 for(const code of codes){
  const net=movements.filter(row=>row.stock_code===code).reduce((sum,row)=>sum+Number(row.sold)-Number(row.returned),0);
  if(net<0)add("inventory","negative_net",code,MOVEMENTS);
 }
 for(const code of codes){
  if(!movements.some(row=>row.stock_code===code&&input.sampledCountries.includes(row.country!)))continue;
  const texts=descriptions.filter(row=>row.stock_code===code).map(row=>row.description!);
  if(!texts.length||texts.some(text=>!text.trim()))add("sampling","missing_description",code,DESCRIPTIONS);
  if(new Set(texts).size>1)add("sampling","multiple_descriptions",code,DESCRIPTIONS);
 }
 const totals=new Map<string,{sold:number;returned:number}>();
 for(const row of movements){
  const sum=totals.get(row.country!)??{sold:0,returned:0};
  sum.sold+=Number(row.sold);sum.returned+=Number(row.returned);totals.set(row.country!,sum);
 }
 const issuesBySource:Record<string,number>={};
 for(const issue of issues)issuesBySource[issue.source]=(issuesBySource[issue.source]??0)+1;
 return {catalogRows:catalog.length,skuRows:[...new Set([...codes,...movements.map(row=>row.stock_code!)])].sort(),issues,
  flaggedSkus:[...new Set(issues.map(issue=>issue.sku))].sort(),issuesBySource,
  countries:[...totals].sort(([a],[b])=>a.localeCompare(b)).map(([country,sum])=>({country,...sum,net:sum.sold-sum.returned}))};
}
export async function readExpectedAudit(workspace:string):Promise<ExpectedAudit>{
 const read=(path:string)=>readFile(join(workspace,path),"utf8");
 const [catalog,movements,descriptions]=await Promise.all([read(CATALOG),read(MOVEMENTS),read(DESCRIPTIONS)]);
 return expectedAuditFromFiles({catalog,movements,descriptions,sampledCountries:AUDIT_SAMPLED_COUNTRIES});
}

type Check = (name: string, action: () => Promise<void>) => Promise<void>;
type Capture = (name: string) => Promise<void>;

/** The released report, in the browser, against the independent expectation. */
export async function checkAuditReport(page: Page, workspace: string, check: Check, capture: Capture) {
	const expected = await readExpectedAudit(workspace);
	const metric = (name: string) => page.locator(`[data-metric=${JSON.stringify(name)}]`);
	const captureTable = async (name: string, table: string, anchor: string) => {
		// A tall table's scrollIntoViewIfNeeded can center its middle and hide its header.
		await page.locator(anchor).evaluate(element => element.scrollIntoView({ block: "start", behavior: "instant" }));
		// Keep fractional-pixel controls fully below the viewport edge.
		await page.evaluate(() => window.scrollBy(0, -16));
		await expect(page.locator(`${table} thead`), `${name}: table header is in the PNG frame`).toBeInViewport({ ratio: 1 });
		await expect(page.locator(`${table} tbody tr:visible`).first(), `${name}: actual rows are in the frame`).toBeInViewport();
		if (table === "#products") {
			for (const mode of ["all", "issues"]) await expect(page.locator(`[data-filter="${mode}"]`)).toBeInViewport({ ratio: 1 });
		} else if (table === "#issues") await expect(page.locator("#source-filter")).toBeInViewport({ ratio: 1 });
		else for (const country of AUDIT_SAMPLED_COUNTRIES) await expect(page.locator(`${table} tr[data-country="${country}"]`)).toBeInViewport({ ratio: 1 });
		await capture(name);
	};
	await check("ready", async () => {
		await expect(page.locator("html")).toHaveAttribute("data-app-ready", "true");
		await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
		const overflow = await page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: innerWidth }));
		expect(overflow.document, "the report does not scroll sideways").toBeLessThanOrEqual(overflow.viewport + 1);
	});
	await capture("initial");
	await check("metrics", async () => {
		await expect(metric("catalog_rows")).toHaveText(String(expected.catalogRows));
		await expect(metric("issues")).toHaveText(String(expected.issues.length));
		await expect(metric("flagged_skus")).toHaveText(String(expected.flaggedSkus.length));
		const scope = (await metric("sample_scope").innerText()).toLowerCase();
		for (const country of AUDIT_SAMPLED_COUNTRIES) expect(scope, "the confirmed sampling scope is shown").toContain(country.toLowerCase());
		expect(scope, "unsampled countries are not claimed").not.toContain("japan");
	});
	await check("products", async () => {
		const products = page.locator("#products tbody tr[data-sku]");
		await expect(products).toHaveCount(expected.skuRows.length);
		const seen = await products.evaluateAll((elements) => elements.map((element) => ({ sku: element.getAttribute("data-sku"), flagged: element.getAttribute("data-has-issue") })));
		expect(seen.map((row) => row.sku).sort()).toEqual([...expected.skuRows]);
		for (const row of seen) expect(row.flagged, `flag of ${row.sku}`).toBe(String(expected.flaggedSkus.includes(row.sku!)));
	});
	await check("issues-sources", async () => {
		const issues = page.locator("#issues tbody tr[data-rule]");
		await expect(issues).toHaveCount(expected.issues.length);
		const seen = await issues.evaluateAll((elements) => elements.map((element) => ({
			branch: element.getAttribute("data-branch"), rule: element.getAttribute("data-rule"), sku: element.getAttribute("data-sku"), source: element.getAttribute("data-source"), text: element.textContent ?? "",
		})));
		const key = (issue: { branch: string | null; rule: string | null; sku: string | null; source: string | null }) => `${issue.branch}|${issue.rule}|${issue.sku}|${issue.source}`;
		expect(seen.map(key).sort()).toEqual(expected.issues.map(key).sort());
		// Each row says where it comes from in words as well, and its source file really holds that SKU.
		for (const row of seen) {
			expect(row.text, `source shown for ${row.sku}`).toContain(row.source!);
			const file = await readFile(join(workspace, row.source!), "utf8");
			expect(file, `${row.source} contains ${row.sku}`).toContain(row.sku!);
		}
	});
	await check("country-summary", async () => {
		const summary = page.locator("#country-summary tbody tr[data-country]");
		await expect(summary).toHaveCount(expected.countries.length);
		const seen = await summary.evaluateAll((elements) => elements.map((element) => {
			const cell = (field: string) => Number((element.querySelector(`[data-field="${field}"]`)?.textContent ?? "").replace(/[^0-9-]/g, ""));
			return { country: element.getAttribute("data-country"), sold: cell("sold"), returned: cell("returned"), net: cell("net") };
		}));
		expect(seen.sort((a, b) => a.country!.localeCompare(b.country!))).toEqual(expected.countries);
	});
	await check("filters", async () => {
		expect(expected.flaggedSkus.length, "at least one flagged product is required").toBeGreaterThan(0);
		expect(expected.flaggedSkus.length, "With issues only must show strictly fewer products than All").toBeLessThan(expected.skuRows.length);
		const visibleProducts = page.locator("#products tbody tr[data-sku]:visible");
		const visibleSkus = () => visibleProducts.evaluateAll(elements => elements.map(element => element.getAttribute("data-sku")).sort());
		// Explicitly start and finish in All products for every viewport and product appearance.
		await page.locator('[data-filter="all"]').click();
		await expect(visibleProducts).toHaveCount(expected.skuRows.length);
		expect(await visibleSkus()).toEqual([...expected.skuRows]);
		await expect(page.locator('[data-filter="all"]')).toHaveAttribute("aria-pressed", "true");
		await captureTable("products-all", "#products", '[data-filter="all"]');
		await page.locator('[data-filter="issues"]').click();
		await expect(visibleProducts).toHaveCount(expected.flaggedSkus.length);
		expect(await visibleSkus()).toEqual([...expected.flaggedSkus]);
		expect(await visibleProducts.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-has-issue")))).toEqual(expected.flaggedSkus.map(() => "true"));
		await expect(page.locator('[data-filter="issues"]')).toHaveAttribute("aria-pressed", "true");
		await captureTable("only-issues", "#products", '[data-filter="all"]');
		await page.locator('[data-filter="all"]').click();
		await expect(visibleProducts).toHaveCount(expected.skuRows.length);
		expect(await visibleSkus()).toEqual([...expected.skuRows]);
		await expect(page.locator('[data-filter="issues"]')).toHaveAttribute("aria-pressed", "false");
		const visibleIssues = page.locator("#issues tbody tr[data-rule]:visible");
		await page.locator("#source-filter").selectOption("all");
		await expect(visibleIssues).toHaveCount(expected.issues.length);
		await captureTable("issues-table", "#issues", "#source-filter");
		for (const [source, count] of Object.entries(expected.issuesBySource).sort(([a], [b]) => a.localeCompare(b))) {
			await page.locator("#source-filter").selectOption(source);
			await expect(page.locator("#source-filter")).toHaveValue(source);
			await expect(visibleIssues).toHaveCount(count);
			expect(await visibleIssues.evaluateAll((elements) => [...new Set(elements.map((element) => element.getAttribute("data-source")))])).toEqual([source]);
			await captureTable(`by-source-${source.split("/").at(-1)!.replace(/\.csv$/, "")}`, "#issues", "#source-filter");
		}
		await page.locator("#source-filter").selectOption("all");
		await expect(visibleIssues).toHaveCount(expected.issues.length);
	});
	await captureTable("country-summary", "#country-summary", "#country-summary thead");
}

/** Native/UI evidence for the stockkeeper pre-Run section. */
export function evaluateAuditBusyTeammate(facts: BusyTeammateFacts): string[] {
	return evaluateBusyTeammate(facts, { teammate: "stockkeeper", reasons: [["background_shell"]], stop_source: "process.stop" });
}
