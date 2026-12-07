import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import { testTime } from "../../../support/common/testTime";
import {
	baseUrl,
	EVIDENCE_DIR,
	registerWebUiHarnessLifecycle,
	resetInteractionFixtureState,
	SESSION_ID,
	waitForStablePaint,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

const TEAMMATE_ID = "teammate_hidden";
const DESCRIPTION = "Propose changes for the sample structure review; do not approve your own changes.";
const PROMPT = Array.from(
	{ length: 40 },
	(_, index) =>
		`${index + 1}. Rule ${index + 1}: ${"Preserve justified material inputs; do not delete them merely to reduce the reference count.".repeat(2)}`,
).join("\n");

/** Opens the fixture Teammate page (no Conversation yet) with the given definition text. */
async function openTeammatePage(page: Page) {
	resetInteractionFixtureState();
	await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		const node = body.nodes.find(
			(entry: { element_id: string }) => entry.element_id === "element_hidden_teammate",
		);
		node.page_ref = { page_kind: "teammate", element_id: node.element_id, target_ref: node.target_ref };
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/teammates/${TEAMMATE_ID}`, (route) =>
		route.fulfill({
			json: {
				status: "ok",
				session_id: SESSION_ID,
				teammate: {
					schema_version: 1,
					teammate_id: TEAMMATE_ID,
					name: "Hidden persona",
					description: DESCRIPTION,
					definition_hash: "peek_teammate",
					project_relative_path: ".nimblings/teammates/teammate_hidden.md",
					prompt: PROMPT,
					participation: {
						actor_count: 0,
						conversation_count: 0,
						open_conversation_count: 0,
						turn_count: 0,
						active_turn_count: 0,
					},
				},
			},
		}),
	);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: "Hidden persona" }).click();
	await expect(page.locator(".teammate-conversation-page h2")).toHaveText("Hidden persona");
	// Description and Prompt live in the header's default-closed details.
	const details = page.locator(".top-bar .conversation-header-toggle");
	await expect(details).toHaveAttribute("aria-expanded", "false");
	await details.click();
	await expect(details).toHaveAttribute("aria-expanded", "true");
}

/** The popover is fully inside the viewport and every inset corner hit-tests to itself (not clipped). */
async function expectPopoverFullyVisible(page: Page, popover: Locator) {
	const viewport = page.viewportSize();
	if (!viewport) throw new Error("Viewport size is required");
	const box = await popover.boundingBox();
	if (!box) throw new Error("Popover has no box");
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.y).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
	expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
	const hits = await popover.evaluate((element, rect) => {
		const inset = 3;
		const points: Array<[number, number]> = [
			[rect.x + inset, rect.y + inset],
			[rect.x + rect.width - inset, rect.y + inset],
			[rect.x + inset, rect.y + rect.height - inset],
			[rect.x + rect.width - inset, rect.y + rect.height - inset],
			[rect.x + rect.width / 2, rect.y + rect.height / 2],
		];
		return points.map(([x, y]) => element.contains(document.elementFromPoint(x, y)));
	}, box);
	expect(hits).toEqual([true, true, true, true, true]);
}

function peek(page: Page, field: "prompt" | "description") {
	const root = page.locator(`.top-bar .conversation-header-details .teammate-definition-peek[data-field="${field}"]`);
	return {
		root,
		button: root.getByRole("button", { name: field === "prompt" ? "Prompt" : "Description", exact: true }),
		popover: root.locator(".teammate-definition-peek-popover"),
	};
}

test("Teammate header shows Description and Prompt on hover, focus and click; Escape and a second click close them in place", async ({ page }) => {
	await openTeammatePage(page);
	const prompt = peek(page, "prompt");
	const description = peek(page, "description");
	const viewport = page.viewportSize();
	if (!viewport) throw new Error("Viewport size is required");
	const away = { x: viewport.width / 2, y: viewport.height - 40 };

	// Both buttons sit in the header; nothing is shown until hover.
	await expect(prompt.button).toBeVisible();
	await expect(description.button).toBeVisible();
	await expect(prompt.popover).toBeHidden();
	await expect(description.popover).toBeHidden();
	await expect(prompt.button).toHaveAttribute("aria-expanded", "false");

	// Hover reveals the full Prompt; the button reports the real expanded state.
	await prompt.button.hover();
	await expect(prompt.popover).toBeVisible();
	await expect(prompt.button).toHaveAttribute("aria-expanded", "true");
	await expect(prompt.popover).toContainText("Rule 1");
	await expectPopoverFullyVisible(page, prompt.popover);
	// The content really scrolls: after scrolling to the end the last rule is inside the popover box.
	const scrollable = await prompt.popover.evaluate((element) => element.scrollHeight > element.clientHeight);
	expect(scrollable).toBe(true);
	const lastRuleInside = await prompt.popover.evaluate((element) => {
		element.scrollTop = element.scrollHeight;
		const pre = element.querySelector("pre");
		const textNode = pre?.firstChild;
		if (!(textNode instanceof Text)) return "no text";
		const index = textNode.data.lastIndexOf("Rule 40");
		if (index < 0) return "missing";
		const range = document.createRange();
		range.setStart(textNode, index);
		range.setEnd(textNode, index + "Rule 40".length);
		const line = range.getBoundingClientRect();
		const box = element.getBoundingClientRect();
		return line.top >= box.top && line.bottom <= box.bottom && line.left >= box.left && line.right <= box.right;
	});
	expect(lastRuleInside).toBe(true);
	await prompt.popover.evaluate((element) => { element.scrollTop = 0; });
	await waitForStablePaint(page);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "teammate-prompt-peek-hover.png") });

	// Escape closes it while the pointer is still on the button; hovering again after leaving reopens it.
	await page.keyboard.press("Escape");
	await expect(prompt.popover).toBeHidden();
	await expect(prompt.button).toHaveAttribute("aria-expanded", "false");
	await page.mouse.move(away.x, away.y);
	await prompt.button.hover();
	await expect(prompt.popover).toBeVisible();

	// Leaving the button hides it again.
	await page.mouse.move(away.x, away.y);
	await expect(prompt.popover).toBeHidden();

	// Hover, then a click pins it; the pointer may leave; a second click with the pointer back on the button closes it.
	await prompt.button.hover();
	await expect(prompt.popover).toBeVisible();
	await prompt.button.click();
	await expect(prompt.popover).toContainText("Pinned");
	await expect(prompt.button).toHaveAttribute("aria-expanded", "true");
	await page.mouse.move(away.x, away.y);
	await expect(prompt.popover).toBeVisible();
	await prompt.button.click();
	await expect(prompt.popover).toBeHidden();
	await expect(prompt.button).toHaveAttribute("aria-expanded", "false");
	expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Prompt");

	// Keyboard: focus opens, Escape closes and keeps the focus on the button, refocusing reopens.
	await page.mouse.move(away.x, away.y);
	await page.locator("body").click({ position: away });
	await expect(prompt.popover).toBeHidden();
	await prompt.button.focus();
	await expect(prompt.popover).toBeVisible();
	await expect(prompt.button).toHaveAttribute("aria-expanded", "true");
	await page.keyboard.press("Escape");
	await expect(prompt.popover).toBeHidden();
	expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Prompt");
	await page.keyboard.press("Shift+Tab");
	await prompt.button.focus();
	await expect(prompt.popover).toBeVisible();
	await page.locator("body").click({ position: away });
	await expect(prompt.popover).toBeHidden();

	// Pinned with pointer and focus elsewhere: Escape closes it and the next hover reopens it.
	await prompt.button.hover();
	await prompt.button.click();
	await expect(prompt.popover).toContainText("Pinned");
	await page.mouse.move(away.x, away.y);
	await page.waitForTimeout(250);
	await page.getByRole("textbox", { name: "Message Hidden persona" }).focus();
	await expect(prompt.popover).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(prompt.popover).toBeHidden();
	await prompt.button.hover();
	await expect(prompt.popover).toBeVisible();
	await expect(prompt.popover).toContainText("Click to pin");

	// Escape inside the leave grace period: the timer must not leave the pair shut.
	await page.mouse.move(away.x, away.y);
	await page.keyboard.press("Escape");
	await page.waitForTimeout(300);
	await expect(prompt.popover).toBeHidden();
	await prompt.button.hover();
	await expect(prompt.popover).toBeVisible();
	await page.mouse.move(away.x, away.y);
	await expect(prompt.popover).toBeHidden();

	// Keyboard into the scrolling popover: Escape there hides it and returns the focus to the button.
	await prompt.button.focus();
	await expect(prompt.popover).toBeVisible();
	await page.keyboard.press("Tab");
	expect(await page.evaluate(() => document.activeElement?.className)).toBe("teammate-definition-peek-popover");
	await expect(prompt.popover).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(prompt.popover).toBeHidden();
	expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Prompt");
	await page.locator("body").click({ position: away });
	await expect(prompt.popover).toBeHidden();

	// Description works the same way and shows the short text.
	await description.button.hover();
	await expect(description.popover).toBeVisible();
	await expect(description.popover).toContainText(DESCRIPTION);
	await expectPopoverFullyVisible(page, description.popover);
	await waitForStablePaint(page);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "teammate-description-peek-hover.png") });
	await page.mouse.move(away.x, away.y);
	await expect(description.popover).toBeHidden();

	// The page itself does not scroll sideways.
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
	);
	expect(overflow).toBe(0);
});

test("Teammate header popover stays fully visible when the content area is narrow", async ({ page }) => {
	await page.setViewportSize({ width: 721, height: 800 });
	await openTeammatePage(page);
	const prompt = peek(page, "prompt");
	const contentBox = await page.locator(".content-surface").boundingBox();
	if (!contentBox) throw new Error("Content surface has no box");
	await prompt.button.hover();
	await expect(prompt.popover).toBeVisible();
	await expectPopoverFullyVisible(page, prompt.popover);
	const box = await prompt.popover.boundingBox();
	if (!box) throw new Error("Popover has no box");
	// The popover is wider than the narrow content area, so it must extend past the
	// scrolling container's left edge and still be hit-testable there.
	expect(box.width).toBeGreaterThan(contentBox.width);
	expect(box.x).toBeLessThan(contentBox.x);
	await waitForStablePaint(page);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "teammate-prompt-peek-narrow-721.png") });
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
	);
	expect(overflow).toBe(0);
});

test("Teammate header popover stays inside a short viewport and follows a resize while open", async ({ page }) => {
	await openTeammatePage(page);
	const prompt = peek(page, "prompt");
	await prompt.button.hover();
	await prompt.button.click();
	await expect(prompt.popover).toContainText("Pinned");
	await expectPopoverFullyVisible(page, prompt.popover);
	// Shrink the window while the popover is open: it is re-measured and stays fully visible.
	await page.setViewportSize({ width: 900, height: 320 });
	await expect(prompt.popover).toBeVisible();
	// The popover re-measures on the window's resize event (and its ResizeObserver) and React re-renders it after
	// that, so its new box arrives a frame or more after setViewportSize returns: wait for it, do not measure once.
	await expect(async () => expectPopoverFullyVisible(page, prompt.popover)).toPass({ timeout: testTime(5_000) });
	const scrollable = await prompt.popover.evaluate((element) => element.scrollHeight > element.clientHeight);
	expect(scrollable).toBe(true);
	await waitForStablePaint(page);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "teammate-prompt-peek-short-320.png") });
	await page.setViewportSize({ width: 1200, height: 800 });
	await expect(prompt.popover).toBeVisible();
	await expect(async () => expectPopoverFullyVisible(page, prompt.popover)).toPass({ timeout: testTime(5_000) });
});
