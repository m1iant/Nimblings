import { readSessionRemindersForPageSync, recordDueRemindersFiredSync } from "../../../../storage";
import { publishConversationTargetUpdated } from "../../../../server/live/publish";
import { appendFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { ViteDevServer } from "vite";
import { RESTART_SESSION_ID, withRestartHost, type RestartHostRun, type RestartEvent } from "../../../support/fixtures/server/restartHost.support";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import type { KeepScript } from "../../../support/fixtures/server/asyncKeepWorld.support";
import { testTime } from "../../../support/common/testTime";

const output = resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? `artifacts/test-runs/reopen-controls-${process.pid}`);
const risk = "Resuming it may be risky.";
const abandonCopy = "If the model never answered this message, it won't see it in later requests. Work it already did stays in the history. Nothing is deleted from this page. After you abandon it, you can't resume it.";
async function openConversation(page: Page, owner: "captain" | "teammate" | "nimbling") {
 await page.locator(`.tree-title[data-tree-kind="${owner}"]`, owner === "teammate" ? { hasText: "Page reviewer" } : {}).first().click();
}

type ReopenOptions = { theme: "classic" | "notebook"; owner: "captain" | "teammate" | "nimbling"; signal: "SIGTERM" | "SIGKILL"; answered: boolean;
 scenario?: string; readyEvent?: string; script?: KeepScript; beforeClose?: (page: Page, run: RestartHostRun) => Promise<void> };
async function withReopenedPage(page: Page, options: ReopenOptions, check: (run: RestartHostRun, ready: RestartEvent, baseUrl: string) => Promise<void>) {
 const { theme, owner, signal, answered, scenario, readyEvent, script, beforeClose } = options;
  await mkdir(output, { recursive: true });
  const startupPath = join(output, `startup-${test.info().testId}.jsonl`);
  const since = performance.now();
  const record = (event: string, data: Record<string, unknown> = {}) => {
   try { appendFileSync(startupPath, JSON.stringify({ event, elapsed_ms: Math.round(performance.now() - since), at: new Date().toISOString(), ...data }) + "\n"); }
   catch (error) { console.warn(`[reopen-startup] ${String(error)}`); }
  };
  let relay: Server | undefined, vite: ViteDevServer | undefined, upstreamUrl: string | undefined;
  const resources: Record<string, unknown> = { pid: process.pid, theme, owner, signal, answered, live_provider_calls: false };
  await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
  await page.addInitScript(() => window.addEventListener("error", event => {
   if (event.message.startsWith("ResizeObserver loop")) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true));
  try {
   await withRestartHost(scenario ?? `page_reopen_${owner}_${answered ? "answered" : "unanswered"}`, async run => {
    resources.workspace = run.workspaceRoot;
    record("host-start-requested");
    run.startChild();
    const started = await run.waitForEvent("host_started");
    record("host-ready", { pid: started.pid, url: started.url });
    const ready = await run.waitForEvent(readyEvent ?? "page_reply_in_flight");
    record("business-ready", { ready_event: readyEvent ?? "page_reply_in_flight" });
    resources.child_pid = started.pid; upstreamUrl = String(started.url); resources.first_host = upstreamUrl;
    relay = createServer((request, response) => {
     if (!upstreamUrl) { response.writeHead(503).end(); return; }
     const upstream = httpRequest(new URL(request.url ?? "/", run.host?.url ?? upstreamUrl), { method: request.method, headers: request.headers }, result => {
      response.writeHead(result.statusCode ?? 502, result.headers); result.pipe(response); result.on("aborted", () => response.destroy());
     });
     upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
     response.on("close", () => upstream.destroy()); request.pipe(upstream);
    });
    await new Promise<void>(resolveListen => relay!.listen(0, "127.0.0.1", resolveListen));
    const address = relay.address(); if (!address || typeof address === "string") throw new Error("No relay address");
    resources.relay = `http://127.0.0.1:${address.port}`;
    const proxy = await startViteProxy(String(resources.relay), "workspace", event => record(`vite-${event.kind}`, { ...event })); vite = proxy.server; resources.vite = proxy.baseUrl;
    const waitForLive = () => page.waitForResponse(response => response.status() === 200
     && new URL(response.url()).pathname === `/sessions/${RESTART_SESSION_ID}/live`);
    const domReady = () => record("domcontentloaded", { url: page.url() });
    const pageError = (error: Error) => record("page-error", { error: String(error) });
    page.on("domcontentloaded", domReady); page.on("pageerror", pageError);
    record("first-goto-start", { host_ready: true, url: proxy.baseUrl });
    try {
     await Promise.all([waitForLive().then(response => { record("live-response", { status: response.status() }); }),
      page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`).then(response => {
       record("first-goto-return", { status: response?.status() });
      })]);
    } finally {
     record("first-goto-wait-ended");
     page.off("domcontentloaded", domReady); page.off("pageerror", pageError);
    }
    await openConversation(page, owner);
    if (!scenario) await expect(page.getByRole("button", { name: "Interrupt", exact: true })).toBeVisible();
    await beforeClose?.(page, run);
    run.signalChild(signal); resources.exit = await run.waitForChildExit(); upstreamUrl = undefined;
    // The first disconnect retry takes 5s. Observe the replacement stream before starting the controls' own deadline.
    await Promise.all([waitForLive(), run.startNextHost(script ?? (() => ({ text: "PAGE-NEW-REPLY" }))).then(host => {
     upstreamUrl = host.url; resources.reopened_host = host.url;
    })]);
    await check(run, ready, proxy.baseUrl);
   });
   resources.restart_cleanup_completed = true;
  } finally {
   closeAllConnections(vite?.httpServer); await vite?.close();
   if (relay) { closeAllConnections(relay); await new Promise<void>(resolveClose => relay!.close(() => resolveClose())); }
   resources.vite_closed = !vite?.httpServer?.listening; resources.relay_closed = !relay?.listening;
   await writeFile(join(output, `resources-${test.info().testId}.json`), JSON.stringify(resources, null, 2));
  }
}
for (const theme of ["classic", "notebook"] as const) for (const owner of ["captain", "nimbling"] as const) {
 test(`${theme} ${owner}: reopen notice copy follows actual undelivered results`, async ({ page }) => {
  await withReopenedPage(page, { theme, owner, signal: "SIGKILL", answered: false }, async (run, ready) => {
   const conversationId=String(ready.conversation_id),panel=page.getByRole("tabpanel");
   expect((await run.conversation(conversationId)).reopen_state?.notice_opening_pending).toBe(true);
   await expect(panel.locator(".captain-resume-control")).toBeVisible();
   if(owner==="nimbling") {
    // A real old Nimbling conversation can retain its notice gate without any result to deliver.
    expect(await panel.locator(".session-notices-awaiting").count()).toBe(0);
   } else {
    // Page-contract projections keep the real epoch/gate intact; no runtime or stored facts are changed.
    let phase: "none"|"other"|"stop"|"exhausted"|"reopen"="none";
    await page.route(new RegExp(`/sessions/${RESTART_SESSION_ID}(?:\\?.*)?$`),async route=>{
     const response=await route.fetch(),body=await response.json();
     body.background_work={...body.background_work,notices:phase==="none"?[]:[{
      id:"notice_page_reopen",source_kind:"reminder",source_id:"reminder_page_reopen",title:"Check the result",created_at:"2030-01-01T00:00:00Z",
      recipient:{kind:"captain",conversation_id:phase==="other"?"conversation_other":conversationId},origin:{conversation_id:conversationId},
      state:phase==="exhausted"?"exhausted":"owed",delivery_attempts:phase==="exhausted"?3:0,
      reasons:[{kind:phase==="stop"?"stop":"reopen",epoch_id:"page_epoch",conversation_id:conversationId}]
     }]};
     const waiting=phase!=="none"&&phase!=="exhausted";
     body.notices_awaiting_next_message={total:waiting?1:0,conversations:waiting?{[phase==="other"?"conversation_other":conversationId]:1}:{}};
     await route.fulfill({response,json:body});
    });
    // Exercise the live read contract; real-reopen cases below cover reload
    // persistence. Return to the positive state before each negative assertion
    // so an unchanged previous render cannot satisfy it.
    for(const [index,value] of (["reopen","none","reopen","other","reopen","stop","reopen","exhausted","reopen"] as const).entries()) {
     phase=value;
     const refreshed=page.waitForResponse(response=>response.status()===200&&new URL(response.url()).pathname===`/sessions/${RESTART_SESSION_ID}`&&response.request().method()==="GET");
     publishConversationTargetUpdated(run.requireHost().context!,{conversationId,serverMessageId:`notice-copy-${index}`});
     await refreshed;
     await expect(panel.locator(".captain-resume-control")).toBeVisible();
     const banner=panel.locator(".session-notices-awaiting");
     await expect(banner).toHaveCount(value==="reopen"?1:0);
     if(value==="reopen") {
      await expect(banner).toHaveText("Results wait for your next message here.");
      await expect(page.getByText("Results wait for your next message here.", {exact:false})).toHaveCount(1);
      await expect(page.getByRole("region",{name:"Needs attention",exact:true})).toContainText("1 result waiting");
      await expect(panel.getByTestId("session-background-summary").getByRole("button",{name:"1 result waiting",exact:true})).toBeVisible();
      await expect(page.getByRole("navigation",{name:"Session Tree"})).not.toContainText("Results wait for your next message here.");
     }
    }
    await page.setViewportSize({width:1200,height:800});
    await page.screenshot({path:join(output,`issue-6b-${theme}-1200.png`)});
    await page.screenshot({path:join(output,`issue-notice-copy-${theme}-1200.png`)});
   }
   expect((await run.conversation(conversationId)).reopen_state?.notice_opening_pending).toBe(true);
   expect(run.model!.requests).toHaveLength(0);
  });
 });
}

for (const theme of ["classic", "notebook"] as const) for (const owner of ["captain", "teammate", "nimbling"] as const)
for (const signal of ["SIGTERM", "SIGKILL"] as const) for (const answered of [false, true]) {
 test(`${theme} ${owner} ${signal} ${answered ? "answered" : "unanswered"}: real reopen, risk, Abandon, history and new Send`, async ({ page }) => {
  let dialogs = 0; page.on("dialog", async dialog => { dialogs++; await dialog.dismiss(); });
  await withReopenedPage(page, { theme, owner, signal, answered }, async (run, ready) => {
    const panel = page.getByRole("tabpanel"), controls = panel.locator(".captain-resume-control");
    await expect(controls.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    await expect(controls.getByRole("button", { name: "Abandon", exact: true })).toBeVisible();
    await expect(controls).toContainText(abandonCopy);
    // Both clean close and hard loss report the source epoch's actual work, not the close signal.
    await expect(controls).toContainText(risk);
    expect((await run.conversation(String(ready.conversation_id))).pending_resume).toMatchObject({ source_turn_id: ready.turn_id, had_work: true, exit_kind: signal === "SIGTERM" ? "closed" : "lost" });
    expect(run.model!.requests).toHaveLength(0);
    await page.reload(); await openConversation(page, owner);
    await expect(controls).toContainText(risk);
    const resume = controls.getByRole("button", { name: "Resume", exact: true });
    await expect(resume).toHaveAttribute("title", "Run this interrupted reply again, keeping its recorded history.");
    await resume.focus(); await page.keyboard.press("Tab");
    await expect(controls.getByRole("button", { name: "Abandon", exact: true })).toBeFocused();
    const gap = await controls.locator(".captain-resume-actions").evaluate(element => {
     const buttons = element.querySelectorAll("button"); return buttons[1]!.getBoundingClientRect().left - buttons[0]!.getBoundingClientRect().right;
    });
    expect(gap).toBeGreaterThanOrEqual(12);
    const editor = panel.locator("textarea").first();
    await editor.fill("PAGE-NEW-USER-DIRECTION");
    const before = await panel.innerText(); expect(before).toContain("PAGE-ORIGINAL-INPUT-UNIQUE");
    if (answered) expect(before).toContain("printf \u0027page work completed\u0027");
    await page.setViewportSize({ width: 760, height: 800 });
    const id = `${theme}-${owner}-${signal}-${answered ? "answered" : "unanswered"}`;
    await page.screenshot({ path: join(output, `${id}.png`) });
    if (owner === "captain" && signal === "SIGKILL" && answered) {
     await controls.locator(".captain-resume-actions").screenshot({ path: join(output, `${theme}-buttons.png`) });
     await controls.locator(".captain-recovery-note[role=status]").first().screenshot({ path: join(output, `${theme}-risk.png`) });
    }
    const overflow = await controls.evaluate(element => element.scrollWidth > element.clientWidth + 1);
    expect(overflow).toBe(false);
    await controls.getByRole("button", { name: "Abandon", exact: true }).click();
    await expect(controls).toHaveCount(0);
    await expect(editor).toHaveValue("PAGE-NEW-USER-DIRECTION");
    await expect(panel).toContainText("PAGE-ORIGINAL-INPUT-UNIQUE");
    if (answered) await expect(panel).toContainText("printf \u0027page work completed\u0027");
    expect(run.model!.requests).toHaveLength(0); expect(dialogs).toBe(0);
    // The composer sends an AppServer request in place. Observe that request below.
    await panel.getByRole("button", { name: "Send", exact: true }).click({ noWaitAfter: true });
    await expect.poll(() => run.model!.requests.length, { timeout: testTime(10_000) }).toBe(1);
    const sent = JSON.stringify(run.model!.requests[0]!.request.input);
    expect(sent).toContain("PAGE-NEW-USER-DIRECTION");
    // A never-answered abandoned message is excluded; successful work remains in later model history.
    expect(sent.includes("PAGE-ORIGINAL-INPUT-UNIQUE")).toBe(answered);
    await expect(panel).toContainText("PAGE-NEW-REPLY");

  });
 });
}

for (const theme of ["classic", "notebook"] as const) {
 for (const winner of ["resume", "abandon"] as const) test(`${theme}: two real pages, ${winner} beats a delayed Abandon`, async ({ page, context }) => {
  let releaseReply = () => {};
  await withReopenedPage(page, { theme, owner: "captain", signal: "SIGKILL", answered: false,
   script: call => winner === "resume" ? new Promise<{ text: string }>(resolveReply => {
    releaseReply = () => resolveReply({ text: "PEER-RESUMED" }); call.cancellation?.onAbort(releaseReply);
   }) : { text: "unexpected automatic model call" },
  }, async (run, ignoredReady, baseUrl) => {
   const controls = page.locator(".captain-resume-control"); await expect(controls).toBeVisible();
   const editor = page.getByRole("tabpanel").locator("textarea").first(); await editor.fill("DRAFT-SURVIVES-STALE");
   const peer = await context.newPage(); await peer.goto(`${baseUrl}/ui?session=${RESTART_SESSION_ID}`); await openConversation(peer, "captain");
   let sendAbandon = () => {}, observed = () => {};
   const gate = new Promise<void>(resolveGate => { sendAbandon = resolveGate; });
   const intercepted = new Promise<void>(resolveObserved => { observed = resolveObserved; });
   await page.route("**/abandon", async route => { observed(); await gate; await route.continue(); });
   try {
    const result = page.waitForResponse(response => response.url().endsWith("/abandon"));
    await controls.getByRole("button", { name: "Abandon", exact: true }).click(); await intercepted;
    await expect(controls.getByRole("button", { name: "Resume", exact: true })).toBeDisabled();
    await expect(controls.getByRole("button", { name: "Abandon", exact: true })).toBeDisabled();
    await peer.locator(".captain-resume-control").getByRole("button", { name: winner === "resume" ? "Resume" : "Abandon", exact: true }).click();
    if (winner === "resume") await expect.poll(() => run.model!.requests.length).toBe(1);
    await expect(controls).toHaveCount(0); // Actual live invalidation, before the delayed response.
    sendAbandon(); expect(await (await result).json()).toMatchObject({ status: "failed", error: { code: "turn_recovery_stale" } });
    await expect(editor).toHaveValue("DRAFT-SURVIVES-STALE");
    releaseReply(); expect(run.model!.requests.length).toBe(winner === "resume" ? 1 : 0);
    if (winner === "resume") await expect(peer.getByRole("tabpanel")).toContainText("PEER-RESUMED");
   } finally { sendAbandon(); releaseReply(); await page.unroute("**/abandon"); await peer.close(); }
  });
 });
 for (const alarmWinner of ["user", "timer"] as const) test(`${theme}: idle reminder has no work risk; ${alarmWinner} wins Cancel`, async ({ page }) => {
  await withReopenedPage(page, { theme, owner: "captain", signal: "SIGTERM", answered: false,
   scenario: "reopen-captain-reminder-close", readyEvent: "boundary_ready",
  }, async run => {
   // Read the actual source epoch's recorded boundary, never set one to arrange the case.
   expect(run.host!.db.sqlite.prepare("SELECT boundary_had_work AS had_work FROM session_runtime_epochs WHERE end_kind='closed' ORDER BY opened_event_seq DESC LIMIT 1").get()).toEqual({ had_work: 0 });
   await expect(page.getByRole("button", { name: /1 reminder/ }).first()).toBeVisible();
   await expect(page.locator(".captain-resume-control")).toHaveCount(0);
   await expect(page.locator(".captain-recovery-note[role=status]").filter({hasText:risk})).toHaveCount(0);
   expect(run.model!.requests).toHaveLength(0);
   const row = page.locator('.background-work-row[data-background-kind="reminder"]');
   await expect(row.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
   let release = () => {}, observed = () => {};
   const gate = new Promise<void>(resolve => { release = resolve; });
   const sent = new Promise<void>(resolve => { observed = resolve; });
   await page.route("**/reminders/*/cancel", async route => { observed(); await gate; await route.continue(); });
   try {
    const response = page.waitForResponse(response => /\/reminders\/[^/]+\/cancel$/.test(response.url()));
    await row.getByRole("button", { name: "Cancel", exact: true }).click(); await sent;
    await expect(row.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await expect(row).not.toContainText("Cancelled by you");
    if (alarmWinner === "timer") {
     const db = run.requireHost().db!, alarm = readSessionRemindersForPageSync(db)[0]!;
     expect(recordDueRemindersFiredSync(db, alarm.due_at)).toContain(alarm.reminder_id);
    }
    release();
    if (alarmWinner === "user") {
     expect(await (await response).json()).toMatchObject({ status: "completed", command_type: "reminder.cancel" });
     await page.getByRole("button", { name: "Ended background", exact: true }).click();
     await expect(row).toContainText("Cancelled by you");
    } else {
     expect(await (await response).json()).toMatchObject({ status: "failed", error: { code: "already_fired", message: "Already fired before Cancel." } });
     await expect(page.getByRole("button", { name: /^1 reminder/ })).toHaveCount(0);
     await expect(row).toContainText("Already fired before Cancel."); await expect(row).not.toContainText("Cancelled by you");
    }
    await expect(row.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
    await page.screenshot({ path: join(output, `${theme}-alarm-${alarmWinner}.png`) });
    expect(run.model!.requests).toHaveLength(0);
   } finally { release(); await page.unroute("**/reminders/*/cancel"); }
  });
 });
 test(`${theme}: release rereads the persisted Hold and preserves queued B then C until Resume`, async ({ page, context }) => {
  await withReopenedPage(page, { theme, owner: "captain", signal: "SIGKILL", answered: false,
   beforeClose: async current => {
    const panel = current.getByRole("tabpanel");
    for (const text of ["PAGE-QUEUED-B", "PAGE-QUEUED-C"]) {
     await panel.locator("textarea").first().fill(text); await panel.getByRole("button", { name: "Send", exact: true }).click();
     await expect(panel.locator('.conversation-queue-panel[data-queue-scope="conversation:conversation_captain"]')).toContainText(text);
    }
   },
  }, async (run, ignoredReady, baseUrl) => {
   const panel = page.getByRole("tabpanel"), queue = panel.locator('.conversation-queue-panel[data-queue-scope="conversation:conversation_captain"]');
   await expect(queue).toContainText("Queue on hold · reopened"); expect(run.model!.requests).toHaveLength(0);
   const peer = await context.newPage(); await peer.goto(`${baseUrl}/ui?session=${RESTART_SESSION_ID}`); await openConversation(peer, "captain");
   try {
    await queue.getByRole("button", { name: "Release queue", exact: true }).click();
    const released = "Queue released. This conversation still needs Resume or Abandon before it continues.";
    await expect(panel).toContainText(released); await expect(peer.getByRole("tabpanel")).toContainText(released);
    expect(run.model!.requests).toHaveLength(0);
    await page.screenshot({ path: join(output, `${theme}-released-queue.png`) });
    await panel.locator(".captain-resume-control").getByRole("button", { name: "Resume", exact: true }).click();
    await expect.poll(() => run.model!.requests.length).toBe(3);
    const texts = run.model!.requests.map(call => call.request.input.map(item => item.text ?? "").join("\n"));
    expect(texts[0]).toContain("PAGE-ORIGINAL-INPUT-UNIQUE"); expect(texts[0]).not.toContain("PAGE-QUEUED-B");
    expect(texts[1]).toContain("PAGE-QUEUED-B"); expect(texts[1]).not.toContain("PAGE-QUEUED-C"); expect(texts[2]).toContain("PAGE-QUEUED-C");
    await expect(queue).toHaveCount(0);
   } finally { await peer.close(); }
  });
 });
}

for (const theme of ["classic", "notebook"] as const) test(`${theme}: a later idle close cannot replace the pending source epoch's risk`, async ({ page }) => {
 await withReopenedPage(page, { theme, owner: "captain", signal: "SIGKILL", answered: false }, async run => {
  const controls = page.locator(".captain-resume-control"); await expect(controls).toContainText(risk);
  const original = (await run.conversation()).pending_resume!;
  const first = run.requireHost(); closeAllConnections(first.listener.server); await first.close(); run.host = undefined;
  await run.startNextHost(() => ({ text: "unexpected automatic request" }));
  expect(run.host!.db.sqlite.prepare("SELECT boundary_had_work AS had_work FROM session_runtime_epochs WHERE end_kind='closed' ORDER BY opened_event_seq DESC LIMIT 1").get()).toEqual({ had_work: 0 });
  await page.reload(); await openConversation(page, "captain"); await expect(controls).toContainText(risk);
  expect((await run.conversation()).pending_resume).toEqual(original); expect(run.model!.requests).toHaveLength(0);
 });
});

for (const theme of ["classic", "notebook"] as const) for (const signal of ["SIGTERM", "SIGKILL"] as const) {
 test(`${theme} nimbling ${signal}: Resume runs the same direct input once in its own conversation`, async ({ page }) => {
  await withReopenedPage(page, { theme, owner: "nimbling", signal, answered: false }, async (run, ready) => {
   const conversationId = String(ready.conversation_id);
   const before = await run.conversation(conversationId);
   const actorId = before.conversation.owner.kind === "actor" ? before.conversation.owner.actor_id : "invalid";
   const panel = page.getByRole("tabpanel"), controls = panel.locator(".captain-resume-control");
   await expect(controls).toBeVisible(); expect(run.model!.requests).toHaveLength(0);
   await controls.getByRole("button", { name: "Resume", exact: true }).click();
   await expect(controls).toHaveCount(0);
   await expect(panel).toContainText("PAGE-NEW-REPLY");
   expect(run.model!.requests).toHaveLength(1);
   const call = run.model!.requests[0]!;
   expect(call.actorId).toBe(actorId);
   expect(call.request.provenance?.conversation_id).toBe(conversationId);
   expect(JSON.stringify(call.request.input)).toContain("PAGE-ORIGINAL-INPUT-UNIQUE");
   expect((await run.conversation(conversationId)).pending_resume).toBeUndefined();
   await page.screenshot({ path: join(output, `${theme}-nimbling-${signal}-resumed.png`) });
  });
 });
}
