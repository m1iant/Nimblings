import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { ConversationPageDTO, ConversationItemDTO } from "../../../../server";
import {
	baseUrl, EVIDENCE_DIR, fixtureState, registerWebUiHarnessLifecycle,
	resetInteractionFixtureState, SESSION_ID,
} from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

test("Turn completion times follow content, stay quiet at desktop and narrow widths, and omit active Turns", async ({ page }) => {
	resetInteractionFixtureState();
	const times = ["2026-10-21T15:59:59.000Z", "2026-10-22T01:02:03.000Z"] as const;
	const shape = (body: ConversationPageDTO) => {
		const seed = body.recent_turns[0];
		if (!seed) throw new Error("Missing Conversation fixture Turn");
		body.recent_turns = (["completed", "failed", "running"] as const).map((status, index) => {
			const turnId = `turn_time_${index}`;
			const makeItem = (kind: "user_input" | "assistant_output", text: string): ConversationItemDTO => ({
				item_id: `${turnId}_${kind}`, conversation_id: body.conversation_id, item_ordinal: index * 2 + (kind === "user_input" ? 1 : 2),
				item_kind: kind, producer_turn_id: turnId, body: { kind: "text", text, truncated: false, omitted_chars: 0, max_chars: 16_384 },
				artifact_refs: [], created_at: "2026-10-21T15:00:00.000Z",
			});
			return { ...seed, turn_id: turnId, turn_ordinal: index + 1, status,
				input_item_id: `${turnId}_user_input`, input_item: makeItem("user_input", `Question ${index + 1}`),
				items: index === 2 ? [] : [makeItem("assistant_output", `Answer ${index + 1}`)],
				dependencies: [], active_model_call_id: undefined, model_progress: undefined,
				final_result_preview: undefined, retry_captain_turn_id: turnId,
				terminal_at: times[index] ?? times[0],
			};
		});
		body.has_older_turns = false;
		body.queued_inputs = []; body.pending_input_requests = [];
	};
	await page.route(`**/sessions/${SESSION_ID}/conversations/conversation_captain*`, async route => {
		const response = await route.fetch(); const body = await response.json(); shape(body);
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/elements/element_captain_agent*`, async route => {
		const response = await route.fetch(); const body = await response.json(); shape(body.body);
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const footers = page.locator(".conversation-turn-ended");
	await expect(footers).toHaveCount(2);
	for (const width of [1440, 720]) {
		await page.setViewportSize({ width, height: 900 });
		await expect(page.getByText("Answer 1", { exact: true })).toBeVisible();
		for (const [index, time] of times.entries()) {
			const footer = footers.nth(index);
			await expect(footer.locator("time")).toHaveAttribute("datetime", time);
			const localTime = await page.evaluate(value => {
				const date = new Date(value); const pad = (n: number) => String(n).padStart(2, "0");
				return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
			}, time);
			// The page shows a short time (`3d ago`, `Yesterday 14:02`); the full local time and offset are on hover.
			await expect(footer).toHaveText(/^(\d+[smhd]( \d+[smh])? ago|Yesterday \d\d:\d\d|[A-Z][a-z]{2} \d{1,2}(, \d{4})?)$/);
			await expect(footer.locator("time")).toHaveAttribute("title", new RegExp(`^Turn ended \\(${localTime} UTC[+-]\\d\\d:\\d\\d\\)$`));
			const answer = await page.getByText(`Answer ${index + 1}`, { exact: true }).boundingBox();
			const next = await page.getByText(`Question ${index + 2}`, { exact: true }).boundingBox();
			const box = await footer.boundingBox();
			const timeBox = await footer.locator("time").boundingBox();
			if (!answer || !next || !box || !timeBox) throw new Error("Turn content not laid out");
			expect(Math.abs(timeBox.x - answer.x)).toBeLessThanOrEqual(1);
			expect(box.y).toBeGreaterThanOrEqual(answer.y + answer.height);
			expect(box.y + box.height).toBeLessThanOrEqual(next.y);
			expect(await footer.evaluate(el => getComputedStyle(el).fontSize)).toBe("12px");
		}
		await expect(page.locator('.conversation-turn-ended[data-turn-id="turn_time_2"]')).toHaveCount(0);
		await expect(page.locator('.conversation-failure[data-turn-id="turn_time_1"]')).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `turn-end-${width}.png`) });
	}
	await page.reload();
	await expect(footers).toHaveCount(2);
	await expect(footers.first().locator("time")).toHaveAttribute("datetime", times[0]);
	expect(fixtureState.commandInvocations).toHaveLength(0);
});
