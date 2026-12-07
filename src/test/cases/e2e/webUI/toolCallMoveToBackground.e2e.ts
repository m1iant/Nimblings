import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import {
	baseUrl,
	commandByType,
	fixtureState,
	publishCaptainConversationUpdated,
	MOVABLE_CALL_ID,
	registerWebUiHarnessLifecycle,
	resetInteractionFixtureState,
	SESSION_ID,
	waitForCommand,
	waitForStablePaint,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

// The one "Move to background" button on the row of a running foreground shell.exec or graph.run call of
// Captain. Written against the fixture harness (the AppServer answers are fixtures, no model); the real host is covered by the unit tests.

const row = (page: import("@playwright/test").Page) => page.locator(`[data-tool-invocation-id="${MOVABLE_CALL_ID}"]`);

test("a running foreground shell call of Captain has one Move to background button, and the click moves the row at once", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.captainMovableCall = "shell";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	const button = row(page).getByTestId("move-to-background");
	await expect(button).toHaveCount(1);
	await expect(button).toHaveText("Move to background");
	await expect(row(page).getByRole("button", { name: /^Stop/ })).toHaveCount(0);

	await button.click();
	await waitForCommand("tool_call.move_to_background");
	// The row changes without a reload: no button any more, a marker says what happened.
	await expect(row(page).getByTestId("move-to-background")).toHaveCount(0);
	await expect(row(page).locator('[data-moved-to-background="true"]')).toHaveText("Moved to background");
	const moved = commandByType("tool_call.move_to_background");
	expect(moved.params).toMatchObject({ operationId: MOVABLE_CALL_ID });
	expect(moved.clientCommandId).toMatch(/^client_command_web_/);
	expect(moved.payload.requested_by).toEqual({ actor_id: "actor_captain" });
	expect(fixtureState.commandInvocations.filter((command) => command.commandType === "tool_call.move_to_background")).toHaveLength(1);
});

test("a graph.run row has the same button, and it is still there while the Session is paused", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.captainMovableCall = "graph_run";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	await page.getByRole("button", { name: "Pause Session", exact: true }).click();
	await waitForCommand("session.pause");
	await expect(row(page).getByTestId("move-to-background")).toHaveCount(1);
	await row(page).getByTestId("move-to-background").click();
	await waitForCommand("tool_call.move_to_background");
	await expect(row(page).locator('[data-moved-to-background="true"]')).toHaveCount(1);
});

test("a call without background facts (a Teammate's call, an ended call) shows no button", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.captainMovableCall = "teammate_shell";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	await expect(row(page)).toHaveCount(1);
	await expect(page.getByTestId("move-to-background")).toHaveCount(0);
});


for (const theme of ["classic", "notebook"]) test(`background icons align to the first title line (${theme})`, async ({ page }) => {
 resetInteractionFixtureState();
 const note = "Read notes/todo.md and tell the user what it says after checking every remaining item";
 await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
 await page.route(`**/sessions/${SESSION_ID}`, async route => {
  const response = await route.fetch(); const body = await response.json();
  body.background_work = { reminders: [{ reminder_id: "alarm-alignment", notice_id: "notice-alignment", note, created_at: new Date().toISOString(), due_at: new Date(Date.now() + 600_000).toISOString(), delay_seconds: 600, state: "pending", can_cancel: false, owner: { kind: "captain", conversation_id: "conversation_captain" } }], flows: [], notices: [] };
  await route.fulfill({ response, json: body });
 });
 await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
 const alarm = page.locator('[data-background-id="reminder:alarm-alignment"]');
 await expect(alarm).toBeVisible();
 await expect(alarm.locator(".background-work-title")).toHaveText(note);
 await expect(alarm.locator(".background-work-title")).toHaveAttribute("title", note);
 expect(await alarm.evaluate(element => getComputedStyle(element).alignItems)).toBe("flex-start");
 const geometry = await alarm.evaluate(element => {
  const icon = element.querySelector(".tree-kind-icon")!.getBoundingClientRect();
  const title = element.querySelector(".background-work-title")!;
  return { offset: icon.top - title.getBoundingClientRect().top, width: icon.width, height: icon.height, lineHeight: parseFloat(getComputedStyle(title).lineHeight) };
 });
 // Titles may wrap or truncate; the 13px icon belongs inside their first line.
 expect(geometry.width).toBe(13);
 expect(geometry.height).toBe(13);
 expect(geometry.offset).toBeGreaterThanOrEqual(0);
 expect(geometry.offset).toBeLessThan(8);
 expect(geometry.offset + geometry.height).toBeLessThanOrEqual(geometry.lineHeight);
});


test("a reminder in an older completed Turn updates without rereading that Turn", async ({ page }) => {
 resetInteractionFixtureState(); fixtureState.captainPromptSubmitted = true;
 const base = { reminder_id:"old-reminder", note:"Check the old audit", created_at:new Date().toISOString(), due_at:new Date(Date.now()+600_000).toISOString(), delay_seconds:600 };
 let state = "pending";
 await page.route(`**/sessions/${SESSION_ID}/elements/element_captain_agent`, async route => {
  const response = await route.fetch(); const body = await response.json();
  body.body = {kind:"conversation_reference",conversation_id:"conversation_captain"};
  await route.fulfill({response,json:body});
 });
 const reads: string[] = [];
 await page.route(`**/sessions/${SESSION_ID}/conversations/conversation_captain?*`, async route => {
  const url = new URL(route.request().url()); reads.push(url.search);
  const response = await route.fetch(); const body = await response.json();
  const first = body.recent_turns[0];
  first.items.push({item_id:"old-reminder-call",conversation_id:"conversation_captain",producer_turn_id:first.turn_id,item_kind:"tool_call",item_ordinal:20,created_at:base.created_at,artifact_refs:[],body:{kind:"none"},tool:{tool_invocation_id:base.reminder_id,tool_id:"tool:captain.reminder_set",operation_status:"finished",outcome:"success",reminder:{...base,state:"pending"}}});
  if (url.searchParams.has("from_turn_ordinal")) body.recent_turns = body.recent_turns.slice(-1);
  await route.fulfill({response,json:body});
 });
 await page.route(`**/sessions/${SESSION_ID}`, async route => {
  const response = await route.fetch(); const body = await response.json();
  body.background_work = {reminders:[{...base,state,notice_id:"old-notice",owner:{kind:"captain",conversation_id:"conversation_captain"},origin:{operation_id:base.reminder_id,conversation_id:"conversation_captain",turn_id:"old-turn"},...(state==="delivered"?{delivered_item_id:"item_notice",delivered_at:new Date().toISOString()}:{}),...(state==="cancelled"?{cancelled_by:{kind:"user"},cancelled_at:new Date().toISOString()}:{} )}],flows:[],notices:[]};
  await route.fulfill({response,json:body});
 });
 await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
 const reminder = page.locator('[data-tool-invocation-id="old-reminder"]');
 await expect(reminder).toHaveAttribute("data-reminder-state","pending");
 const spacing = await reminder.locator('.tool-result time').evaluate(time => {
  const previous = time.previousSibling!; const range = document.createRange(); range.selectNodeContents(previous);
  if (previous.nodeType === Node.TEXT_NODE) range.setEnd(previous, previous.textContent!.trimEnd().length);
  const text = range.getBoundingClientRect(); const box = time.getBoundingClientRect();
  return {gap:box.left-text.right,top:box.top-text.top, parent:time.parentElement!.tagName};
 });
 // The status sentence owns inline spacing, instead of anonymous flex text beside a time.
 expect(spacing.parent).toBe("SPAN");
 expect(spacing.gap).toBeGreaterThan(1);
 expect(Math.abs(spacing.top)).toBeLessThan(3);
 const before = reads.length;
 for (const next of ["fired","delivered","cancelled"]) {
  state = next; publishCaptainConversationUpdated();
  await expect(reminder).toHaveAttribute("data-reminder-state",next);
 }
 const incremental = reads.slice(before).map(search => new URLSearchParams(search));
 expect(incremental.length).toBeGreaterThan(0);
 expect(incremental.every(params => Number(params.get("from_turn_ordinal")) > 1)).toBe(true);
 await expect(reminder).toContainText("Cancelled by you");
});
