import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import { ORDERED_INPUT_PNG } from "../../../support/fixtures/orderedInput.support";
import { StabilizationBrowserHarness, STABILIZATION_PROMPTS } from "../../../support/harnesses/uiStabilizationBrowser";
import { testTime } from "../../../support/common/testTime";

const harness = new StabilizationBrowserHarness();
const placeholder = "Ask Captain anything, or describe a Graph you want";
test.beforeAll(() => harness.start());
test.afterAll(() => harness.stop());

test("accepted messages stay visible through slow normalized reads without holding the send lane", async ({ page, browser }) => {
 test.setTimeout(testTime(90_000));
 await harness.browserEvidence(browser);
 await page.setViewportSize({ width: 1512, height: 861 });
 const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
 await page.goto(harness.url);
 await page.getByPlaceholder(placeholder).fill(STABILIZATION_PROMPTS.stream);
 await page.getByRole("button", { name: "Send", exact: true }).click();
 await expect(page.getByText("Visible streamed answer for the quiet-window check.", { exact: false })).toBeVisible();
 const message = "Also inspect the variables: what are sections S01 through S10 (isolated acceptance)?";
 const second = "Second accepted message with a picture";
 let release!: () => void;
 const gate = new Promise<void>(done => { release = done; });
 let delayedReads = 0, posts = 0;
 const aborted: string[] = [];
 page.on("request", request => { if (request.method() === "POST" && request.url().endsWith("/captain-turns")) posts++; });
 page.on("requestfailed", request => aborted.push(`${request.method()} ${new URL(request.url()).pathname} ${request.failure()?.errorText}`));
 await page.route("**/sessions/**", async route => {
  const request = route.request(); const url = new URL(request.url());
  if (request.method() === "GET" && (url.pathname.endsWith("/elements/captain") || url.pathname.endsWith("/queue") || url.pathname.endsWith("/steers"))) {
   delayedReads++;
   const response = await route.fetch();
   await gate;
   await route.fulfill({ response });
  } else await route.continue();
 });
 await page.getByPlaceholder(placeholder).fill(message);
 await page.getByRole("button", { name: "Send", exact: true }).click();
 await expect(page.locator(".managed-queue-item").filter({ hasText: message })).toHaveCount(1);
 await page.evaluate(text => {
  const samples: { at: number; count: number; visible: boolean }[] = [];
  const started = performance.now();
  const id = setInterval(() => {
   const nodes = Array.from(document.querySelectorAll<HTMLElement>(".managed-queue-item,.message-row.user")).filter(node => node.innerText.includes(text));
   samples.push({ at: performance.now() - started, count: nodes.length, visible: nodes.some(node => { const r = node.getBoundingClientRect(); return r.height > 0 && r.width > 0; }) });
  }, 20);
  Object.assign(window, { visibilityProbe: { samples, id } });
 }, message);
 try {
  await expect(page.locator(".managed-queue-item").filter({ hasText: message })).toContainText("Sent · Updating…");
  await page.getByPlaceholder(placeholder).fill(second);
  await page.locator('input[type="file"]').setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: ORDERED_INPUT_PNG });
  await expect(page.getByText("Uploading…", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator(".managed-queue-item").filter({ hasText: second })).toContainText("Sent · Updating…");
  await expect(page.locator(".managed-queue-item").filter({ hasText: second }).locator("img")).toHaveCount(1);
  expect(posts).toBe(2);
  await page.getByPlaceholder(placeholder).fill("Unsubmitted draft must survive acknowledgement");
  await page.waitForFunction(() => {
   const probe = (window as unknown as { visibilityProbe: { samples: { at: number }[] } }).visibilityProbe;
   return (probe.samples.at(-1)?.at ?? 0) >= 3000;
  });
  await harness.capture(page, "accepted-delayed-normalized");
  expect(delayedReads).toBeGreaterThan(0);
 } finally { release(); }
 await expect(page.locator(".managed-queue-item").filter({ hasText: message }).getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
 const samples = await page.evaluate(() => {
  const probe = (window as unknown as { visibilityProbe: { samples: { at: number; count: number; visible: boolean }[]; id: number } }).visibilityProbe;
  clearInterval(probe.id); return probe.samples;
 });
 expect(samples.length).toBeGreaterThan(50);
 expect(samples.filter(sample => sample.count !== 1 || !sample.visible)).toEqual([]);
 expect(posts).toBe(2);
 await expect(page.getByPlaceholder(placeholder)).toHaveValue("Unsubmitted draft must survive acknowledgement");
 await harness.capture(page, "normalized-adopted");
 // Actual queue management after adoption uses the original durable command.
 const row = page.locator(".managed-queue-item").filter({ hasText: second });
 await row.getByRole("button", { name: "Cancel", exact: true }).click();
 await expect(row).toHaveCount(0);
 harness.adapter.finishStream();
 await expect(page.locator(".message-row.user").filter({ hasText: message })).toHaveCount(1);
 await expect(page.locator(".managed-queue-item").filter({ hasText: message })).toHaveCount(0);
 await expect(page.locator(".message-row.user").filter({ hasText: second })).toHaveCount(0);
 await harness.record("continuity", { samples, posts, delayedReads, aborted, errors });
 expect(errors).toEqual([]);
 expect(aborted).toEqual([]);
});

test("applied messages survive failed reads and normalized history can arrive before the POST receipt", async ({ page }) => {
 test.setTimeout(testTime(90_000));
 await page.goto(harness.url);
 await page.getByPlaceholder(placeholder).fill("Initialize direct-adoption acceptance");
 await page.getByRole("button", { name: "Send", exact: true }).click();
 await expect(page.locator(".message-row.user").filter({ hasText: "Initialize direct-adoption acceptance" })).toHaveCount(1);
 await expect(page.getByText("The image and first message were accepted.", { exact: true })).toBeVisible();
 await expect(page.locator(".conversation-page").getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
 let failReads = true, failedReads = 0, postCount = 0, receiptReads = 0;
 const message = "Applied input remains visible through read errors";
 await page.route("**/sessions/**", async route => {
  const request = route.request(); const pathname = new URL(request.url()).pathname;
  if (request.method() === "POST" && pathname.endsWith("/captain-turns")) postCount++;
  if (request.method() === "GET" && pathname.includes("/commands/by-client/")) receiptReads++;
  if (failReads && request.method() === "GET" && (pathname.endsWith("/elements/captain") || pathname.endsWith("/queue") || pathname.endsWith("/steers") || pathname.includes("/conversations/"))) {
   failedReads++; await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "unavailable" }) });
  } else await route.continue();
 });
 await page.getByPlaceholder(placeholder).fill(message);
 await page.getByRole("button", { name: "Send", exact: true }).click();
 await expect(page.locator(".message-row.user").filter({ hasText: message })).toHaveCount(1);
 await expect(page.locator(".managed-queue-item").filter({ hasText: message })).toHaveCount(0);
 await expect.poll(() => receiptReads, { timeout: testTime(10_000) }).toBeGreaterThan(0);
 expect(failedReads).toBeGreaterThan(0);
 await harness.capture(page, "applied-read-error-before-assert");
 await expect(page.locator(".message-row.user").filter({ hasText: message })).toHaveCount(1);
 await harness.capture(page, "applied-read-error-retained");
 failReads = false;
 // No new model event or message: accepted-display read recovery must converge on its own.
 await expect(page.locator(".message-row.user").filter({ hasText: message })).toHaveCount(1, { timeout: testTime(20_000) });
 await expect(page.locator(".managed-queue-item").filter({ hasText: message })).toHaveCount(0);
 expect(postCount).toBe(1);
 await page.unroute("**/sessions/**");
 const earlier = "Normalized applied input before delivery receipt";
 let release!: () => void, received = false;
 const gate = new Promise<void>(done => { release = done; });
 await page.route("**/captain-turns", async route => {
  postCount++;
  const response = await route.fetch(); received = true;
  await gate;
  try { await route.fulfill({ response }); } catch { /* Normalized exact identity may cancel the obsolete HTTP response. */ }
 });
 try {
  await page.getByPlaceholder(placeholder).fill(earlier);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => received).toBe(true);
  await expect(page.locator(".message-row.user").filter({ hasText: earlier })).toHaveCount(1);
  await expect(page.locator(".managed-queue-item").filter({ hasText: earlier })).toHaveCount(0);
  await page.getByPlaceholder(placeholder).fill("New draft after normalized confirmation");
  await harness.capture(page, "normalized-before-receipt");
 } finally { release(); }
 await expect(page.getByPlaceholder(placeholder)).toHaveValue("New draft after normalized confirmation");
 expect(postCount).toBe(2);
 await harness.record("direct-adoption", { failedReads, postCount, receiptReads, normalizedBeforeReceipt: received });
});

// Component tests run in Chromium: this repository's unit layer renders to static
// markup, which cannot exercise passive effects or React's deferred commit.
for (const variant of ["view-only", "with-queue", "ongoing", "filtered", "ainode"] as const) {
 test(`accepted display waits for the drawn transcript (${variant})`, async ({ page }) => {
  await page.goto(harness.url);
  await page.evaluate(async variant => {
   const path = "/src/test/support/harnesses/e2e/webUI/inputAdoption.support.tsx";
   const { mountInputAdoption } = await import(/* @vite-ignore */ path);
   Reflect.set(window, "adoption", mountInputAdoption({ history: variant === "ongoing" || variant === "ainode", composer: variant !== "view-only", filtered: variant === "filtered", aiNode: variant === "ainode" }));
  }, variant);
  const surface = page.getByTestId("adoption-component");
  const text = "Keep this exact accepted input visible";
  const row = surface.locator(".conversation-turn.user").filter({ hasText: text });
  try {
   await page.evaluate(({ text, filtered }) => {
    const root = document.querySelector('[data-testid="adoption-component"]')!;
    const frames: { count: number; queue: number }[] = [];
    let seen = filtered;
    const sample = () => {
     const count = Array.from(root.querySelectorAll<HTMLElement>(".conversation-turn.user")).filter(row => row.innerText.includes(text)).length;
     if (count) seen = true;
     if (seen) frames.push({ count, queue: root.querySelectorAll(".managed-queue-item").length });
    };
    const observer = new MutationObserver(sample); observer.observe(root, { subtree: true, childList: true });
    const probe = { frames, observer, frame: 0 };
    const sampleFrame = () => { sample(); probe.frame = requestAnimationFrame(sampleFrame); };
    Reflect.set(window, "adoptionFrames", probe); sampleFrame();
   }, { text, filtered: variant === "filtered" });
   if (variant === "ongoing" || variant === "ainode") {
    await expect(surface.locator(".conversation-turn.user")).toHaveCount(3);
    await (variant === "ainode" ? surface.locator(".ai-node-input-controls textarea") : surface.getByPlaceholder(placeholder)).fill(text);
    await surface.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "adoption").snapshot().accepted)).toBe(1);
   }
   if (variant !== "filtered") await expect(row).toHaveCount(1);
   await page.evaluate(() => Reflect.get(window, "adoption").readBack());
   await expect.poll(() => page.evaluate(() => Reflect.get(window, "adoption").snapshot().deferredBlocked)).toBe(true);
   const held = await page.evaluate(() => Reflect.get(window, "adoption").snapshot());
   expect(held).toMatchObject({ latestHasInput: true, normalized: false, pending: 0, accepted: variant === "filtered" ? 0 : 1 });
   await expect(row).toHaveCount(variant === "filtered" ? 0 : 1);
   await expect(surface.locator(".managed-queue-item")).toHaveCount(0);
   await page.evaluate(() => Reflect.get(window, "adoption").release());
   if (variant !== "filtered") await expect(surface.locator('[data-item-id="new-input"]')).toBeVisible();
   await expect.poll(() => page.evaluate(() => Reflect.get(window, "adoption").snapshot().accepted)).toBe(0);
   const frames = await page.evaluate(() => { const probe = Reflect.get(window, "adoptionFrames"); probe.observer.disconnect(); cancelAnimationFrame(probe.frame); return probe.frames as { count: number; queue: number }[]; });
   expect(frames.length).toBeGreaterThan(1);
   expect(frames.filter(frame => frame.count !== (variant === "filtered" ? 0 : 1) || frame.queue !== 0)).toEqual([]);
  } finally { await page.evaluate(() => { const probe = Reflect.get(window, "adoptionFrames"); probe?.observer.disconnect(); if (probe) cancelAnimationFrame(probe.frame); Reflect.get(window, "adoption").close(); }); }
 });
}

test("the first receipt keeps an already open formal conversation mounted", async ({ page }) => {
 // Publish through the product's draft Send path, then reload to reopen a formal
 // conversation with fresh browser-memory receipt state (no eager session-create API).
 await page.goto(harness.url);
 await page.getByPlaceholder(placeholder).fill("Initialize the formal conversation");
 await page.getByRole("button", { name: "Send", exact: true }).click();
 await expect(page.getByText("The image and first message were accepted.", { exact: true })).toBeVisible();
 await page.reload();
 await expect(page.locator('.tree-title[data-tree-item-id="captain"]')).toBeVisible();
 await expect(page.locator(".conversation-page")).toBeVisible();
 let received = false, delayedReads = 0, release!: () => void;
 const gate = new Promise<void>(done => { release = done; });
 // Hold actual post-receipt reads: the original formal view already has its empty history.
 await page.route("**/sessions/**", async route => {
  const req = route.request();
  if (req.method() === "POST" && new URL(req.url()).pathname.endsWith("/captain-turns")) {
   const response = await route.fetch(); received = true; await route.fulfill({ response });
  } else if (received && req.method() === "GET" && new URL(req.url()).pathname.endsWith("/conversations/conversation_captain")) {
   delayedReads++; const response = await route.fetch(); await gate; await route.fulfill({ response });
  } else await route.continue();
 });
 await page.evaluate(() => {
  const conversation = document.querySelector(".conversation-page")!;
  const shell = document.querySelector(".app-shell")!;
  const state = { detached: false, conversation, shell, observer: new MutationObserver(() => {}) };
  state.observer = new MutationObserver(() => { if (!conversation.isConnected || !shell.isConnected) state.detached = true; });
  state.observer.observe(document.body, { subtree: true, childList: true });
  Reflect.set(window, "formalContinuity", state);
 });
 try {
  await page.getByPlaceholder(placeholder).fill("First message from an already open formal conversation");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => received).toBe(true);
  await expect.poll(() => delayedReads).toBeGreaterThan(0);
  expect(await page.evaluate(() => Reflect.get(window, "formalContinuity").detached)).toBe(false);
  await expect(page.locator('.tree-title[data-tree-item-id="captain"]')).toBeVisible();
  release();
  await expect(page.getByText("The image and first message were accepted.", { exact: true })).toHaveCount(2);
  expect(await page.evaluate(() => Reflect.get(window, "formalContinuity").detached)).toBe(false);
 } finally {
  release(); await page.evaluate(() => Reflect.get(window, "formalContinuity").observer.disconnect());
 }
});
