import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import {
	AI_NODE_PAGE,
	baseUrl,
	commandByType,
	expectBrowserConsoleErrors,
	EVIDENCE_DIR,
	FLOW_RUN_ID,
	fixtureState,
	openAINodeHarness,
	registerWebUiHarnessLifecycle,
	resetInteractionFixtureState,
	SESSION_ID,
	waitForCommand,
	waitForStablePaint,
	AGENT_CONVERSATION_ID,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

// The Session-wide Stop and Kill in the left shell and the Stop FlowRun icon on the Flow
// row of the Session tree. Also covered: Cancel while the command is on its way, what needs attention not cut to the
// newest ten actions, the keyboard in the confirmation box, Interrupt following the server's answer, and no Edit on a queued notice.
// Written against the fixture harness (the AppServer answers are fixtures); the real host is the browser acceptance step.

test("asks before a Session Stop: the box shows the preview and Cancel sends nothing", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.captainTurnStatus = "running";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	const previews: string[] = [];
	page.on("request", (request) => {
		if (request.url().includes("/stop-preview")) previews.push(request.url());
	});

	await page.getByTestId("session-stop").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toHaveAttribute("data-confirm-kind", "stop");
	await expect(dialog).toContainText(
		"stops every agent's current reply and cancels the FlowRun; background shells and reminders keep running",
	);
	await expect(dialog).toContainText("Agent replies that will end: 2 (Captain 1, Teammate 1)");
	await expect(dialog).toContainText("FlowRuns to cancel: 1");
	await expect(dialog).toContainText("Background shells that keep running: 2");
	await expect(dialog).toContainText("Queues that will wait for you: 1 (2 queued inputs)");
	await expect(dialog).not.toContainText("Session stays paused");
	expect(previews.some((url) => url.includes("kind=stop"))).toBe(true);
	await page.locator(".main-panel").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "session-stop-confirmation.png"),
	});

	await page.getByTestId("session-stop-cancel").click();
	await expect(dialog).toHaveCount(0);
	expect(fixtureState.commandInvocations).toEqual([]);
	expect(fixtureState.stopActions).toEqual([]);
});

test("confirming a Session Stop sends one command with its own id and reports the answer", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.captainTurnStatus = "running";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	await page.getByTestId("session-stop").click();
	await page.getByTestId("session-stop-confirm").click();
	await waitForCommand("session.stop");
	await expect(page.getByTestId("session-stop-result")).toContainText("Stop applied.");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	const stop = commandByType("session.stop");
	expect(stop.clientCommandId).toMatch(/^client_command_web_/);
	expect(stop.payload.requested_by).toEqual({ actor_id: "actor_captain" });
	expect(fixtureState.commandInvocations).toHaveLength(1);
});

test("Stop and Kill stay usable while the Session is paused, and the Session stays paused", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.captainTurnStatus = "running";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	await page.getByRole("button", { name: "Pause Session", exact: true }).click();
	await waitForCommand("session.pause");
	await expect(
		page.getByRole("button", { name: "Continue Session", exact: true }),
	).toBeVisible();
	await expect(page.getByTestId("session-stop")).toBeEnabled();
	await expect(page.getByTestId("session-kill")).toBeEnabled();

	await page.getByTestId("session-kill").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toHaveAttribute("data-confirm-kind", "kill");
	await expect(dialog).toContainText("also kills background shells and removes all reminders");
	await expect(dialog).toContainText("Background shells to kill: 2");
	await expect(dialog).toContainText("Reminders to remove: 1");
	await expect(dialog).toContainText("Session stays paused");
	await page.getByTestId("session-stop-confirm").click();
	await waitForCommand("session.kill");
	await expect(
		page.getByRole("button", { name: "Continue Session", exact: true }),
	).toBeVisible();
	expect(fixtureState.sessionExecutionStatus).toBe("paused");
	expect(
		fixtureState.commandInvocations.map((command) => command.commandType),
	).toEqual(["session.pause", "session.kill"]);
});

test("a Kill that leaves a command alive shows it with the reason and Retry clears it", async ({
	page,
}) => {
	resetInteractionFixtureState();
	fixtureState.killOutcome = "failed";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	await page.getByTestId("session-kill").click();
	await page.getByTestId("session-stop-confirm").click();
	await waitForCommand("session.kill");
	const status = page.locator("[data-kill-phase]");
	await expect(status).toHaveAttribute("data-kill-phase", "failed");
	await expect(status).toContainText("Kill finished, but 1 item is still unresolved");
	const failure = status.locator('[data-failure-ref="process_fixture_a"]');
	await expect(failure).toContainText("did not stop");
	await page.locator(".session-execution-control").screenshot({
		path: join(EVIDENCE_DIR, "screenshots", "session-kill-failure-retry.png"),
	});

	await page.getByTestId("session-kill-retry").click();
	await waitForCommand("session.kill_retry");
	await expect(page.locator("[data-kill-phase]")).toHaveCount(0);
});

test("a Kill whose cleanup stopped before it finished shows a stalled card with Retry, keeps Stop and Kill usable, and Retry from the card finishes it", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.killOutcome = "stalled";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	await page.getByTestId("session-kill").click();
	await page.getByTestId("session-stop-confirm").click();
	await waitForCommand("session.kill");
	const status = page.locator("[data-kill-phase]");
	await expect(status).toHaveAttribute("data-kill-phase", "stalled");
	await expect(status).toContainText("stopped before it finished");
	// The record is unfinished, but nothing runs it: the global buttons are not locked for good.
	await expect(page.getByTestId("session-stop")).toBeEnabled();
	await expect(page.getByTestId("session-kill")).toBeEnabled();
	await expect(page.locator(".session-stop-note")).toContainText("Retry it on its card");
	// A new Stop is held off with the way out spelled out.
	await page.getByTestId("session-kill").click();
	await expect(page.getByTestId("session-stop-dialog")).toContainText("stopped before it finished");
	await expect(page.getByTestId("session-stop-confirm")).toBeDisabled();
	await page.getByTestId("session-stop-cancel").click();
	// The way out: Retry on the card.
	await page.getByTestId("session-kill-retry").click();
	await waitForCommand("session.kill_retry");
	await expect(page.locator("[data-kill-phase]")).toHaveCount(0);
	await expect(page.locator(".session-stop-note")).toHaveCount(0);
});

// A Retry that could not get the cleanup going is not shown as a success.
test("Retry of a stalled Kill whose cleanup still cannot write says it is still stuck, in an error, and keeps the card and Retry", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.killOutcome = "stalled";
	fixtureState.killRetryOutcome = "still_stalled";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	await page.getByTestId("session-kill").click();
	await page.getByTestId("session-stop-confirm").click();
	await waitForCommand("session.kill");
	await expect(page.locator("[data-kill-phase]")).toHaveAttribute("data-kill-phase", "stalled");
	await page.getByTestId("session-kill-retry").click();
	await waitForCommand("session.kill_retry");
	// The Retry's own answer is the error-toned one (the Kill request's "started" line is a status).
	const result = page.locator(".session-stop-result[role=alert]");
	await expect(result).toContainText("still stuck");
	await expect(page.getByText("Nothing to retry")).toHaveCount(0);
	await expect(page.locator("[data-kill-phase]")).toHaveAttribute("data-kill-phase", "stalled");
	await expect(page.getByTestId("session-kill-retry")).toBeVisible();
});

test("Stop FlowRun sits on the Flow row of the Session tree, not in the left shell", async ({
	page,
}) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	await expect(page.locator(".session-execution-control")).not.toContainText("Stop FlowRun");
	await expect(page.locator(".session-execution-control").getByRole("button", { name: "Stop FlowRun" })).toHaveCount(0);

	const row = page.locator(".tree-row", { has: page.locator('.tree-title[data-tree-kind="flow"]').first() });
	const stopFlow = row.getByTestId("tree-flow-stop");
	await expect(stopFlow).toBeVisible();
	await expect(stopFlow).toHaveAttribute("aria-label", "Stop FlowRun");
	await stopFlow.click();
	await waitForCommand("flow_run.cancel");
	expect(commandByType("flow_run.cancel").params.flowRunId).toBe(FLOW_RUN_ID);
	expect(fixtureState.commandInvocations).toHaveLength(1);
});

test("Cancel is greyed once the Stop is on its way, and its answer still shows", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.captainTurnStatus = "running";
	fixtureState.stopPostDelayMs = 900;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	await page.getByTestId("session-stop").click();
	await page.getByTestId("session-stop-confirm").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("already sent");
	await expect(page.getByTestId("session-stop-cancel")).toBeDisabled();
	// Escape is Cancel: while the command is on its way it does nothing either.
	await page.keyboard.press("Escape");
	await expect(dialog).toBeVisible();
	await waitForCommand("session.stop");
	await expect(page.getByTestId("session-stop-result")).toContainText("Stop applied.");
	await expect(dialog).toHaveCount(0);
	expect(fixtureState.commandInvocations.filter((command) => command.commandType === "session.stop")).toHaveLength(1);
});

test("a refused Stop that answers after a delay is shown, not lost", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.stopPostDelayMs = 600;
	fixtureState.stopPostOutcome = "failed";
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	await page.getByTestId("session-stop").click();
	await page.getByTestId("session-stop-confirm").click();
	await expect(page.getByTestId("session-stop-cancel")).toBeDisabled();
	const result = page.getByTestId("session-stop-result");
	await expect(result).toContainText("The fixture refused this Stop.");
	await expect(result).toHaveAttribute("role", "alert");
});

const oldAction = (id: string, over: Record<string, unknown> = {}) => ({
	stop_action_id: id, client_command_id: `cmd_${id}`, kind: "stop", requested_by: { kind: "user" }, session_paused: false,
	requested_at: "2026-06-02T04:00:00.000Z", phase: "completed",
	scope: { turn_ids: [], stopped_turns: [], flow_run_ids: [], recovery_flow_run_ids: [], process_refs: [], reminder_ids: [], folded_notice_commands: [], held_queues: [], receivers: [], retained: { background_shells: 0, reminders: 0 }, counts: {} },
	steps: [], resolution: { unresolved: 0, retryable: 0, needs_confirmation: 0 }, receivers: [], held_queues: [], ...over,
});
const failedStep = (ref: string, standing: Record<string, unknown>) => ({ step_key: `process:${ref}`, attempt: 1, result: "failed", detail: { code: "shell_process_kill_failed" }, recorded_at: "2026-06-02T04:00:00.000Z", resolved: false, ...standing });

test("an old unresolved Kill and an old held queue stay in the left shell after eleven newer actions", async ({ page }) => {
	resetInteractionFixtureState();
	const oldQueue = "conversation:conversation_old_queue";
	const otherQueue = "conversation:conversation_old_queue_two";
	const held = (scope: string) => ({ queue_scope: scope, hold_command_id: `hold_${scope}`, queued_count: 2, hold_in_effect: true, queue_held_now: true });
	// Newest first: eleven clean Stops, then the two old Kills.
	fixtureState.stopActions = [
		...Array.from({ length: 11 }, (_, index) => oldAction(`stop_new_${index}`)),
		oldAction("kill_old_a", { kind: "kill", phase: "completed_with_failures", steps: [failedStep("process_old_a", { retryable: true, confirm_ended_available: false })], resolution: { unresolved: 1, retryable: 1, needs_confirmation: 0 }, held_queues: [held(oldQueue), held(otherQueue)] }),
		oldAction("kill_old_b", { kind: "kill", phase: "completed_with_failures", steps: [failedStep("process_old_b", { retryable: false, confirm_ended_available: true })], resolution: { unresolved: 1, retryable: 0, needs_confirmation: 1 } }),
	] as never;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	const shell = page.locator(".session-execution-control");
	const kills = shell.locator("[data-kill-phase]");
	await expect(kills).toHaveCount(2);
	const a = shell.locator('[data-stop-action-id="kill_old_a"]');
	const b = shell.locator('[data-stop-action-id="kill_old_b"]');
	await expect(a.getByTestId("session-kill-retry")).toBeVisible();
	// A failure no host owns any more has no Retry, and points to the Processes page instead.
	await expect(b.getByTestId("session-kill-retry")).toHaveCount(0);
	await expect(b).toContainText("Confirm it has ended");
	await expect(b).toContainText("Processes");
	const heldQueues = shell.getByTestId("session-held-queues");
	await expect(heldQueues).toContainText("2 queues on hold");
	await expect(heldQueues).toHaveAttribute("data-queue-scopes", `${oldQueue} ${otherQueue}`);
	await shell.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "session-stop-attention-after-eleven.png") });

	// Release all goes through every queue the held actions name, the old one included.
	const read: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (request.method() === "GET" && url.pathname.endsWith("/queue")) read.push(url.searchParams.get("queue_scope") ?? "");
	});
	// The fixture knows neither old queue, so reading each answers 404 (the two console errors this case expects) and the page reports both.
	const notFound = "Failed to load resource: the server responded with a status of 404 (Not Found)";
	expectBrowserConsoleErrors(page, [notFound, notFound]);
	await page.getByTestId("session-release-all").click();
	await expect.poll(() => read.slice().sort()).toEqual([oldQueue, otherQueue].sort());
	await expect(heldQueues).toContainText("Could not release 2 queues");
});

test("keyboard in the confirmation box: focus goes in, Tab stays in, Escape cancels and focus returns to the button", async ({ page }) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	const stop = page.getByTestId("session-stop");
	await stop.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog");
	const cancel = page.getByTestId("session-stop-cancel");
	const confirm = page.getByTestId("session-stop-confirm");
	await expect(dialog).toBeVisible();
	await expect(cancel).toBeFocused();
	// The box first reads its preview and has only Cancel; a Tab pressed before Confirm exists would keep focus on Cancel. Wait for Confirm to be there and usable.
	await expect(confirm).toBeVisible();
	await expect(confirm).toBeEnabled();
	await page.keyboard.press("Tab");
	await expect(confirm).toBeFocused();
	// Tab past the last control wraps to the first; Shift+Tab goes back.
	await page.keyboard.press("Tab");
	await expect(cancel).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await expect(confirm).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(stop).toBeFocused();
	expect(fixtureState.commandInvocations).toEqual([]);

	// Close by the button also returns focus; the Kill button takes it when it opened the box.
	const kill = page.getByTestId("session-kill");
	await kill.click();
	await expect(cancel).toBeFocused();
	await cancel.click();
	await expect(kill).toBeFocused();
});

test("the confirmation box is modal: the page behind ignores clicks, and Tab, Escape and programmatic focus from outside come back to the box", async ({ page }) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);

	const stop = page.getByTestId("session-stop");
	await stop.click();
	const dialog = page.getByTestId("session-stop-dialog");
	const cancel = page.getByTestId("session-stop-cancel");
	const confirm = page.getByTestId("session-stop-confirm");
	await expect(dialog).toBeVisible();
	await expect(cancel).toBeFocused();

	// A click on a control behind the box (Pause Session) lands on the backdrop: nothing is sent and the box stays.
	const pause = page.getByRole("button", { name: "Pause Session", exact: true });
	const target = await pause.boundingBox();
	if (!target) throw new Error("Pause Session has no box");
	await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
	await expect(dialog).toBeVisible();
	expect(fixtureState.commandInvocations).toEqual([]);
	// The click took focus out of the box (onto the page); Tab brings it back to the first control, Shift+Tab to the last.
	await page.keyboard.press("Tab");
	await expect(cancel).toBeFocused();
	await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
	await page.keyboard.press("Shift+Tab");
	await expect(confirm).toBeFocused();

	// Focus moved to a control behind the box by script is pulled back at once.
	await page.evaluate(() => { document.querySelector<HTMLElement>('[data-testid="session-kill"]')?.focus(); });
	await expect(page.locator(":focus")).toHaveAttribute("data-testid", /session-stop-(cancel|confirm)/);
	expect(await page.evaluate(() => document.querySelector('[data-testid="session-stop-dialog"]')?.contains(document.activeElement))).toBe(true);

	// Escape with focus outside the box still closes it, and focus goes back to the button that opened it.
	await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(stop).toBeFocused();
	expect(fixtureState.commandInvocations).toEqual([]);
});

test("while the request is on its way the whole box is disabled and focus stays in it", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.stopPostDelayMs = 700;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	await page.getByTestId("session-stop").click();
	await page.getByTestId("session-stop-confirm").click();
	await expect(page.getByTestId("session-stop-cancel")).toBeDisabled();
	await expect(page.getByTestId("session-stop-confirm")).toBeDisabled();
	expect(await page.evaluate(() => document.querySelector('[data-testid="session-stop-dialog"]')?.contains(document.activeElement))).toBe(true);
	await page.keyboard.press("Tab");
	expect(await page.evaluate(() => document.querySelector('[data-testid="session-stop-dialog"]')?.contains(document.activeElement))).toBe(true);
	await waitForCommand("session.stop");
	await expect(page.getByTestId("session-stop-result")).toContainText("Stop applied.");
	await expect(page.getByTestId("session-stop")).toBeFocused();
});

test("Interrupt in an AINode's conversation follows the server: greyed with the reason for a round its caller waits for", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.flowStatus = "running";
	let answer: unknown = { available: false, reason: "interrupt_owner_unavailable" };
	await page.route(`**/sessions/${SESSION_ID}/conversations/${AGENT_CONVERSATION_ID}*`, async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.turn_interrupt = answer;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	const interrupt = page.locator(AI_NODE_PAGE).getByRole("button", { name: "Interrupt", exact: true });
	await expect(interrupt).toBeDisabled();
	await expect(page.locator(AI_NODE_PAGE).getByTestId("interrupt-unavailable-reason")).toContainText("belongs to the agent that is waiting for it");
	expect(fixtureState.commandInvocations.filter((command) => command.commandType === "conversation.interrupt")).toHaveLength(0);
	await page.locator(AI_NODE_PAGE).screenshot({ path: join(EVIDENCE_DIR, "screenshots", "interrupt-unavailable-foreground-round.png") });

	// When the server says the Turn can be interrupted the button names that Turn.
	answer = { available: true, expected_turn_id: "turn_agent_running" };
	await page.reload();
	await openAINodeHarness(page);
	const ready = page.locator(AI_NODE_PAGE).getByRole("button", { name: "Interrupt", exact: true });
	await expect(ready).toBeEnabled();
	await expect(ready).toHaveAttribute("data-interrupt-turn-id", "turn_agent_running");
});

test("a queued runtime notice has no Edit button and says why, while a person's queued prompt keeps it", async ({ page }) => {
	resetInteractionFixtureState();
	fixtureState.captainQueueNeedsRecovery = true;
	fixtureState.thirdQueuedIsNotice = true;
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await waitForStablePaint(page);
	const queue = page.locator(".managed-queue-item");
	const own = queue.filter({ hasText: "Second queued prompt" });
	const notice = queue.filter({ hasText: "Third queued prompt" });
	await expect(own.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
	await expect(notice).toBeVisible();
	await expect(notice.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
	await expect(notice.getByTestId("queue-edit-unavailable")).toContainText("can be cancelled but not edited");
	await expect(notice.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
});
