import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import { RESTART_SESSION_ID, withRestartHost, type RestartHostRun, type RestartEvent } from "../../../support/fixtures/server/restartHost.support";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import { readCommandQueueStateSync } from "../../../../storage";
import { testTime } from "../../../support/common/testTime";

const output = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? join(tmpdir(), `wp16-flow-reopen-${process.pid}`));
const pauseCopy = "Paused because Nimblings reopened.";
const retryCopy = "Continue will run these nodes again:";
const riskCopy = "They were cut off midway; actions they already took may have taken effect.";
const waitingCopy = "Still waiting for your reply after Continue:";
const queueCopy = "FlowRun queue on hold after reopen. Release it to start the queued FlowRuns.";

type Theme = "classic" | "notebook";
async function reopenedPage(page: Page, theme: Theme, signal: "SIGTERM" | "SIGKILL", scenario: string, readyEvent: string,
 check: (run: RestartHostRun, ready: RestartEvent) => Promise<void>) {
 await mkdir(output, { recursive: true });
 await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
 await page.addInitScript(() => window.addEventListener("error", event => {
  if (event.message.startsWith("ResizeObserver loop")) { event.preventDefault(); event.stopImmediatePropagation(); }
 }, true));
 const resources: Record<string, unknown> = { pid: process.pid, theme, signal, scenario, live_provider_calls: false };
 try {
  await withRestartHost(scenario, async run => {
   resources.workspace = run.workspaceRoot;
   run.startChild(); const start = await run.waitForEvent("host_started"), ready = await run.waitForEvent(readyEvent);
   resources.child_pid = start.pid; resources.first_host = start.url;
   run.signalChild(signal); resources.exit = await run.waitForChildExit();
   const host = await run.startNextHost(call => call.request.provenance?.node_run_id ? {
    tools: [{ tool_call_id: "page_retry_done", tool_id: "tool:ai_node.complete", arguments_json: { text: "PAGE-RETRIED-WORK-DONE" } }],
   } : { text: "Captain acknowledged." });
   resources.reopened_host = host.url;
   const proxy = await startViteProxy(host.url, "workspace"); resources.vite = proxy.baseUrl;
   try {
    await page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await check(run, ready);
   } finally {
    await page.goto("about:blank"); closeAllConnections(proxy.server.httpServer); await proxy.server.close();
    resources.vite_closed = !proxy.server.httpServer?.listening;
   }
  });
  resources.restart_cleanup_completed = true;
 } finally {
  resources.workspace_removed = typeof resources.workspace === "string" && !existsSync(resources.workspace);
  await writeFile(join(output, `resources-${test.info().testId}.json`), JSON.stringify(resources, null, 2));
 }
}
async function openFlow(page: Page) {
 await page.locator('.tree-title[data-tree-kind="background_flow"]').first().click();
}

for (const theme of ["classic", "notebook"] as const) for (const signal of ["SIGTERM", "SIGKILL"] as const) {
 test(`${theme}/${signal}: Continue retries only the cut-off node and preserves interrupted replies, questions and completed work`, async ({ page }) => {
  await reopenedPage(page, theme, signal, `flow-retry-mixed-${signal === "SIGTERM" ? "close" : "kill"}`, "flow_cut_ready", async (run, cut) => {
   const db = run.requireHost().db!, flowRunId = String(cut.flow_run_id);
   const nodes = () => db.sqlite.prepare("SELECT node_run_id,graph_node_id,attempt,status FROM node_runs WHERE flow_run_id=? ORDER BY rowid").all(flowRunId) as Array<{ node_run_id: string; graph_node_id: string; attempt: number; status: string }>;
   const before = nodes(), old = before.find(row => row.graph_node_id === "work")!;
   const results = db.sqlite.prepare("SELECT node_result_id FROM node_results ORDER BY rowid").all();
   await openFlow(page);
   await page.locator(".flow-run-state-page .flow-controls-card").getByRole("button", { name: "Open in Graph", exact: true }).click();
   const inline = page.locator(".flow-controls-inline");
   await expect(inline).toContainText(pauseCopy);
   await expect(inline).toContainText(retryCopy);
   await expect(inline).toContainText("Still waiting for your reply after Continue:");
   await page.setViewportSize({ width: 1000, height: 850 });
   const runButton = await page.locator(".graph-runtime-strip").getByRole("button", { name: "Run", exact: true }).boundingBox();
   const inlineBox = await inline.boundingBox();
   expect(inlineBox!.y).toBeGreaterThanOrEqual(runButton!.y + runButton!.height);
   expect(await inline.evaluate(el => el.scrollWidth > el.clientWidth + 1)).toBe(false);
   await page.screenshot({ path: join(output, `${theme}-${signal}-graph-paused.png`) });
   await openFlow(page);
   const controls = page.locator(".flow-run-state-page .flow-controls-card");
   await expect(controls).toContainText(pauseCopy); await expect(controls).toContainText(riskCopy);
   await expect(controls).toContainText("Still waiting for your reply after Continue:");
   await expect(controls.locator("[data-waiting-node-run-id]")).toHaveCount(1);
   await expect(controls.locator("[data-retry-node-run-id]")).toHaveCount(1);
   await expect(controls.locator("[data-retry-node-run-id]")).toHaveAttribute("data-retry-node-run-id", old.node_run_id);
   expect(run.model!.requests).toHaveLength(0);
   await page.setViewportSize({ width: 1000, height: 850 });
   await page.screenshot({ path: join(output, `${theme}-${signal}-flow-paused.png`) });
   expect(await controls.evaluate(el => el.scrollWidth > el.clientWidth + 1)).toBe(false);
   await controls.getByRole("button", { name: "Show in graph", exact: true }).first().click();
   await expect(page.locator(".graph-page")).toBeVisible();
   await expect(page.locator(".graph-node-inspector h3")).toHaveText("work");
   await openFlow(page);
   await controls.getByRole("button", { name: "Continue", exact: true }).click();
   await expect.poll(() => nodes().filter(row => row.graph_node_id === "work" && row.status === "succeeded"), { timeout: testTime(15_000) }).toHaveLength(1);
   const after = nodes(); expect(after.filter(row => row.graph_node_id === "work")).toHaveLength(2);
   const fresh = after.find(row => row.graph_node_id === "work" && row.node_run_id !== old.node_run_id)!;
   expect(fresh.attempt).toBe(old.attempt + 1);
   expect(after.filter(row => row.graph_node_id !== "work").map(row => row.node_run_id)).toEqual(before.filter(row => row.graph_node_id !== "work").map(row => row.node_run_id));
   for (const result of results) expect(db.sqlite.prepare("SELECT node_result_id FROM node_results WHERE node_result_id=?").get((result as { node_result_id: string }).node_result_id)).toEqual(result);
   expect(readFileSync(join(run.workspaceRoot, "c-upstream-count"), "utf8")).toBe("ONCE\n");
   expect(readFileSync(join(run.workspaceRoot, "c-done-count"), "utf8")).toBe("ONCE\n");
   expect(run.model!.requests).toHaveLength(1); expect(run.model!.requests[0]!.request.provenance?.node_run_id).toBe(fresh.node_run_id);
   await expect(controls).not.toContainText(retryCopy); await expect(controls).toContainText(waitingCopy);
   await expect(controls.locator("[data-waiting-node-run-id]")).toHaveCount(1);
   await expect(controls.locator("[data-waiting-node-run-id]")).toHaveAttribute("data-waiting-node-run-id", before.find(row => row.graph_node_id === "user")!.node_run_id);
   await page.screenshot({ path: join(output, `${theme}-${signal}-flow-continued.png`) });
   await writeFile(join(output, `${theme}-${signal}-acceptance.json`), JSON.stringify({ before, after, retained_result_ids: results, model_node_ids: run.model!.requests.map(call => call.request.provenance?.node_run_id) }, null, 2));
  });
 });
}
for (const theme of ["classic", "notebook"] as const) test(`${theme}: Continue and Release the reopened Run queue are separate actions`, async ({ page }) => {
 await reopenedPage(page, theme, "SIGKILL", "queued-graph-run-held-kill-active", "a_running_b_queued", async (run, ready) => {
  const db = run.requireHost().db!, scope = "session:flow";
  const queue = () => readCommandQueueStateSync(db, scope);
  expect(queue()).toMatchObject({ held: true, ordered_command_ids: [ready.command_id] });
  await expect(page.getByRole("tabpanel").getByText(queueCopy, { exact: true })).toHaveCount(1);
  await openFlow(page);
  const controls = page.locator(".flow-run-state-page .flow-controls-card");
  await expect(controls.getByText(queueCopy, { exact: true })).toHaveCount(1); await expect(controls).toContainText(pauseCopy);
  await controls.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(controls).not.toContainText(pauseCopy);
  expect(queue()).toMatchObject({ held: true, ordered_command_ids: [ready.command_id] });
  expect(existsSync(join(run.workspaceRoot, "queue-b-starts"))).toBe(false);
  await page.screenshot({ path: join(output, `${theme}-continued-run-queue-held.png`) });
  await controls.getByRole("button", { name: "Release queue", exact: true }).click();
  await expect.poll(() => queue().held).toBe(false);
  expect(queue().ordered_command_ids).toEqual([ready.command_id]);
  expect(existsSync(join(run.workspaceRoot, "queue-b-starts"))).toBe(false); // A still owns the Flow slot.
 });
});
