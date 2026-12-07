import { join } from "node:path";
import { expect, type Page, type Locator } from "@playwright/test";
import { testTime } from "../../../support/common/testTime";
import { test } from "../../../support/e2e/browserTest";
import { ScenarioBrowserChecks } from "../../../tooling/replay/commands/scenarioBrowserChecks";
import { loadScenarioCaptainHistory } from "../../../support/e2e/scenarioCurrentPresentation.support";
import type { ConversationPageDTO, ConversationItemDTO } from "../../../../server";
import { baseUrl, EVIDENCE_DIR, registerWebUiHarnessLifecycle, resetInteractionFixtureState,
  publishCaptainConversationUpdated, SESSION_ID, AGENT_CONVERSATION_ID } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();
const CAPTAIN_CONVERSATION = '.conversation-page[data-conversation-id="conversation_captain"]';
const paint = (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const geometry = (list: Locator) => list.evaluate(el => ({ top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));

/** Controlled reads and native composer requests exercise the mounted product; no model/provider. */
async function openConversation(page: Page, theme: string, width: number) {
  resetInteractionFixtureState();
  await page.setViewportSize({ width, height: 800 });
  await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
  const commands = new Map<string, string>();
  const messages: { question: string; answer: string; commandId?: string }[] = [{ question: "Review the service", answer: Array.from({ length: 28 }, (_, i) => `Progress ${i + 1}: verified the managed service and its HTTP tests.`).join("\n\n") }];
  const shape = (body: ConversationPageDTO) => {
    const seed = body.recent_turns[0]; if (!seed) throw new Error("Missing Captain seed");
    body.recent_turns = messages.map((message, index) => {
      const id = `follow-turn-${index}`;
      const item = (kind: "user_input" | "assistant_output", text: string): ConversationItemDTO => ({ item_id: `${id}-${kind}`, conversation_id: body.conversation_id, item_ordinal: index * 2 + (kind === "user_input" ? 1 : 2), item_kind: kind, producer_turn_id: id, ...(kind === "user_input" && message.commandId ? { accepted_client_command_id: message.commandId, accepted_command_id: message.commandId } : {}),
        body: { kind: "text", text, truncated: false, omitted_chars: 0, max_chars: 16384 }, artifact_refs: [], created_at: "2026-11-22T04:00:00Z" });
      return { ...seed, turn_id: id, turn_ordinal: index + 1, status: "completed", input_item_id: `${id}-user_input`, input_item: item("user_input", message.question), items: [item("assistant_output", message.answer)],
        dependencies: [], active_model_call_id: undefined, model_progress: undefined, final_result_preview: undefined, retry_captain_turn_id: id, terminal_at: "2026-11-22T04:00:01Z" };
    });
    body.has_older_turns = false; body.queued_inputs = []; body.pending_input_requests = [];
  };
  await page.route(`**/sessions/${SESSION_ID}/conversations/conversation_captain*`, async route => {
    const response = await route.fetch(); const body = await response.json(); shape(body); await route.fulfill({ response, json: body });
  });
  await page.route(`**/sessions/${SESSION_ID}/elements/element_captain_agent*`, async route => {
    const response = await route.fetch(); const body = await response.json(); shape(body.body); await route.fulfill({ response, json: body });
  });
  await page.route(`**/sessions/${SESSION_ID}/captain-turns`, async route => {
    const sent = route.request().postDataJSON();
    const question = sent.payload.input_content.parts.filter((part: { type: string }) => part.type === "text").map((part: { text: string }) => part.text).join("\n");
    commands.set(sent.client_command_id, `follow-turn-${messages.length}-user_input`);
    messages.push({ question, answer: "Your message was received here.", commandId: sent.client_command_id });
    await route.fulfill({ json: { status: "completed", command_id: sent.client_command_id, command_type: "captain.send_message", result_ref: { kind: "message", session_id: SESSION_ID, message_id: commands.get(sent.client_command_id) }, read_model_hint: { kind: "conversation_page", session_id: SESSION_ID, conversation_id: "conversation_captain" } } });
    publishCaptainConversationUpdated();
  });
  await page.route(`**/sessions/${SESSION_ID}/commands/by-client/*`, async route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
    if (!commands.has(id)) return route.fallback();
    await route.fulfill({ json: { status: "found", command: { session_id: SESSION_ID, command_id: id, command_type: "captain.send_message", command_status: "applied", queue: { scope: "conversation:conversation_captain" } } } });
  });
  await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async route => {
    const response = await route.fetch(); const body = await response.json();
    const node = body.nodes.find((entry: { element_id: string }) => entry.element_id === "element_hidden_teammate");
    node.label = "Load Tester"; node.page_ref = { page_kind: "teammate", element_id: node.element_id, target_ref: node.target_ref };
    await route.fulfill({ response, json: body });
  });
  await page.route(`**/sessions/${SESSION_ID}/teammates/teammate_hidden`, route => route.fulfill({ json: {
    status: "ok", session_id: SESSION_ID, teammate: {
      schema_version: 1, teammate_id: "teammate_hidden", name: "Load Tester", description: "Independent HTTP worker", definition_hash: "follow_teammate",
      project_relative_path: ".nimblings/teammates/teammate_hidden.md", prompt: "Check the service",
      participation: { actor_count: 1, conversation_count: 1, open_conversation_count: 1, turn_count: 1, active_turn_count: 0 },
      runtime_actor: { actor_id: "actor_research", actor_kind: "teammate", lifecycle: "active", primary_conversation_id: AGENT_CONVERSATION_ID, created_at: "2026-11-22T04:00:00Z", updated_at: "2026-11-22T04:00:00Z" },
    },
  } }));
  await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
  const captainConversation = page.locator(CAPTAIN_CONVERSATION), list = captainConversation.locator(".conversation-history-viewport");
  await expect(captainConversation.getByText("Progress 28:", { exact: false })).toBeVisible();
  await expect.poll(async () => (await geometry(list)).gap).toBeLessThan(2);
  const grow = async (label: string) => {
    messages.push({ question: "Background update", answer: `${label}\n\n${"The independent worker returned its actual result.\n\n".repeat(12)}` });
    publishCaptainConversationUpdated();
    await expect(captainConversation.getByText(label, { exact: false })).toBeAttached(); await paint(page);
  };
  const send = async () => {
    const composer = captainConversation.locator(".ordered-conversation-composer");
    await composer.locator("textarea").first().fill("Continue this same service after reviewing its latest result.\n".repeat(5));
    await composer.locator('button[type="submit"]').click();
    await expect(captainConversation.getByText("Your message was received here.", { exact: true })).toBeAttached(); await paint(page);
  };
  return { captainConversation, list, grow, send };
}
async function following(page: Page, list: Locator) {
  await expect.poll(async () => (await geometry(list)).gap, { timeout: testTime(1000) }).toBeLessThan(2);
  await expect(page.getByRole("button", { name: "Back to latest", exact: true })).toHaveCount(0);
}
// Driver contract only: older pages can add hidden steps or a runtime notice,
// rather than another user input. The product matrix below remains independent.
test("Scenario history paging crosses step pages and notice turns before an earlier user input", async ({ page }) => {
  await page.setContent('<div class="conversation-page"><div class="conversation-history-viewport" style="height:220px;overflow:auto"></div></div>');
  await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>(".conversation-history-viewport")!;
    let stage = 0;
    const render = () => {
      list.innerHTML = `${stage < 2 ? `<div class="conversation-earlier-steps" data-turn-id="latest">${2 - stage} earlier</div>` : ''}${stage >= 3 ? '<div class="conversation-turn user" data-item-id="older">Earlier user input</div>' : ''}${stage >= 2 ? '<div data-item-id="notice">A completed background task</div>' : ''}<div class="conversation-turn user" data-item-id="latest" style="height:1000px">Latest user input</div>`;
    };
    render(); list.scrollTop = list.scrollHeight;
    list.addEventListener("scroll", () => {
      if (list.scrollTop === 0 && stage < 3) { stage++; render(); }
    });
  });
  await loadScenarioCaptainHistory(page, 2);
  await expect(page.getByText("Earlier user input", { exact: true })).toBeAttached();
});
test("HTTP history framing finds an older tool in an already counted Turn", async ({ page }) => {
  await page.setContent('<div class="conversation-page"><div class="conversation-history-viewport" style="height:220px;overflow:auto"></div></div>');
  await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>(".conversation-history-viewport")!;
    let stage = 0;
    const render = () => {
      list.innerHTML = `${stage === 1 ? '<div class="conversation-earlier-steps">one more step page</div>' : ''}${stage === 2 ? '<div class="transcript-tool-row" data-tool-invocation-id="older-tool">from your saved checkpoint 4</div>' : ''}<div class="conversation-turn user" data-item-id="only-user" style="height:1000px">Already counted input</div>`;
    };
    render(); list.scrollTop = list.scrollHeight;
    list.addEventListener("scroll", () => { if (list.scrollTop === 0 && stage < 2) { stage++; render(); } });
  });
  const target = page.locator('.transcript-tool-row').filter({ hasText: "from your saved checkpoint 4" });
  await loadScenarioCaptainHistory(page, 1, target);
  expect(await target.count()).toBe(1);
});
for (const theme of ["classic", "notebook"]) for (const width of [1200, 1440]) {
  test.describe(`${theme} ${width} conversation follow`, () => {
    test("switch back to Captain, send, and keep following content growth", async ({ page }) => {
      const t = await openConversation(page, theme, width);
      await page.locator(".tree-title", { hasText: "Load Tester" }).click();
      await expect(page.locator(CAPTAIN_CONVERSATION)).toHaveCount(0);
      await page.locator(".tab.tab-kind-captain").click();
      await expect(t.list).toBeVisible();
      await t.send(); await t.grow("Post-send growth");
      await following(page, t.list);
    });
    test("a viewport height change preserves an existing tail-follow intent", async ({ page }) => {
      const t = await openConversation(page, theme, width), before = await geometry(t.list);
      // Force the browser ordering in 28l: a geometry-caused scroll is handled before ResizeObserver.
      // The reader has not scrolled the transcript.
      await t.list.evaluate(el => { (el as HTMLElement).style.maxHeight = `${el.clientHeight - 96}px`; el.dispatchEvent(new Event("scroll")); });
      await paint(page);
      expect((await geometry(t.list)).viewport).toBeLessThan(before.viewport - 80);
      await t.grow("Growth after viewport shrink"); await following(page, t.list);
    });
    for (const action of ["http-p2-wait-client-4-return", "http-p2-wait-server-4-end"]) {
      test(`HTTP framing restores following after a new reply: ${action}`, async ({ page }) => {
        const t = await openConversation(page, theme, width);
        await t.grow("The checkpoint client finished: notice for your tool call http-p2-spawn-client-4");
        await t.grow("A newer reply beyond the notice");
        await following(page, t.list);
        const checks = new ScenarioBrowserChecks(EVIDENCE_DIR, "example-1-http-server");
        const restore = await checks.frameHttp(page, action);
        await expect(page.getByRole("button", { name: "Back to latest", exact: true })).toBeVisible();
        await t.grow("Reply arriving during HTTP screenshot framing");
        await restore(); await paint(page);
        await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `http-framing-${action}-${theme}-${width}.png`) });
        await following(page, t.list);
        await t.grow("Reply after HTTP framing was restored");
        await following(page, t.list);
      });
    }
    test("HTTP framing preserves an existing reader's position and intent", async ({ page }) => {
      const t = await openConversation(page, theme, width);
      await t.grow("Notice for your tool call http-p2-spawn-client-4");
      await t.grow("A newer reply beyond the notice");
      await t.list.hover(); await page.mouse.wheel(0, -450);
      await expect(page.getByRole("button", { name: "Back to latest", exact: true })).toBeVisible();
      const held = await geometry(t.list);
      const checks = new ScenarioBrowserChecks(EVIDENCE_DIR, "example-1-http-server");
      const restore = await checks.frameHttp(page, "http-p2-wait-client-4-return");
      await t.grow("Reply arriving while an existing reader's view is framed");
      await restore(); await paint(page);
      expect(Math.abs((await geometry(t.list)).top - held.top)).toBeLessThanOrEqual(2);
      await expect(page.getByRole("button", { name: "Back to latest", exact: true })).toBeVisible();
      await t.grow("Later remote reply still preserves reading");
      expect(Math.abs((await geometry(t.list)).top - held.top)).toBeLessThanOrEqual(2);
    });
    test("preserve deliberate reading on remote growth, then follow after this page sends", async ({ page }) => {
      const t = await openConversation(page, theme, width);
      await t.list.hover(); await page.mouse.wheel(0, -450);
      await expect(page.getByRole("button", { name: "Back to latest", exact: true })).toBeVisible();
      const held = await geometry(t.list);
      await t.grow("Remote update while reading");
      expect(Math.abs((await geometry(t.list)).top - held.top)).toBeLessThanOrEqual(2);
      await expect(page.getByRole("button", { name: "Back to latest", exact: true })).toBeVisible();
      await t.send(); await t.grow("Newest update after my send");
      await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `follow-${theme}-${width}.png`) });
      await following(page, t.list);
    });
  });
}
