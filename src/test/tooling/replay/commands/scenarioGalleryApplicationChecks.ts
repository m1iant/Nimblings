import { expect, type Page } from "@playwright/test";
import type { ApplicationCheckResult } from "./scenarioApplicationChecks";

export const GALLERY_DIRECTORY = "gallery/dist";
export const GALLERY_CHECKS = ["ready", "playback", "settings", "steps-and-reset", "keyboard", "reduced-motion", "layout", "browser-health"] as const;
type Check = (name: string, action: () => Promise<void>) => Promise<void>;
type Capture = (name: string) => Promise<void>;

async function canvasHash(page: Page, id: string) {
	return page.locator(`#${id}-canvas`).evaluate((element) => {
		const canvas = element as HTMLCanvasElement;
		const context = canvas.getContext("2d")!;
		const bytes = context.getImageData(0, 0, canvas.width, canvas.height).data;
		let hash = 2166136261;
		for (let index = 0; index < bytes.length; index++)
			hash = Math.imul(hash ^ bytes[index], 16777619);
		return (hash >>> 0).toString(16);
	});
}
export async function checkGallery(
	page: Page,
	check: Check,
	capture: Capture,
	result: ApplicationCheckResult,
) {
	const ids = ["reaction", "boids", "automaton", "attractor"];
	await check("ready", async () => {
		await expect(page.locator("html")).toHaveAttribute(
			"data-gallery-ready",
			"true",
		);
		await expect(page).toHaveTitle("Nocturne Systems · Night Atlas");
		await expect(page.locator(".art-card")).toHaveCount(4);
		await expect(page.locator("canvas")).toHaveCount(4);
		await expect(page.locator('input[type="range"]')).toHaveCount(14);
		for (const id of ids) {
			await expect(page.locator(`#${id}-canvas`)).toHaveAttribute(
				"tabindex",
				"0",
			);
			await expect(page.locator(`#${id}-canvas`)).toHaveAttribute(
				"aria-label",
				/Interactive/,
			);
		}
	});
	await check("playback", async () => {
		await expect(page.locator("#global-motion")).toHaveText("Pause all motion");
		for (const id of ids) {
			const running = await canvasHash(page, id);
			await expect
				.poll(() => canvasHash(page, id), {
					message: `${id}: startup animation advances real pixels`,
				})
				.not.toBe(running);
		}
		await page.locator("#global-motion").click();
		await expect(page.locator("#global-motion")).toHaveText("Play all motion");
		for (const id of ids) {
			await page.locator(`[data-toggle="${id}"]`).click();
			await expect(page.locator(`[data-toggle="${id}"]`)).toHaveText(
				"Play effect",
			);
			await page.locator(`[data-toggle="${id}"]`).click();
			await expect(page.locator(`[data-toggle="${id}"]`)).toHaveText(
				"Pause effect",
			);
		}
	});
	for (const id of ids) {
		const paused = await canvasHash(page, id);
		await page.evaluate(
			() =>
				new Promise<void>((done) =>
					requestAnimationFrame(() => requestAnimationFrame(() => done())),
				),
		);
		expect(
			await canvasHash(page, id),
			`${id}: global pause freezes pixels`,
		).toBe(paused);
	}
	await capture("paused-collection");
	await check("settings", async () => {
		for (const slider of await page.locator('input[type="range"]').all()) {
			const id = await slider.getAttribute("id");
			const before = await slider.inputValue();
			await slider.focus();
			await slider.press("ArrowRight");
			const after = await slider.inputValue();
			result.metrics.push({ control: id, before, after });
			expect(Number(after)).toBeGreaterThan(Number(before));
			expect(
				Number.parseFloat(
					(await page.locator(`#${id}-value`).textContent()) ?? "",
				),
			).toBeCloseTo(Number(after), 3);
			const aria = await slider.ariaSnapshot();
			if (!/slider "/.test(aria))
				result.limitations.push(
					`Original Night Atlas range has no accessible name: ${id}; visible output and keyboard adjustment verified.`,
				);
		}
	});
	const settings = await page
		.locator('input[type="range"]')
		.evaluateAll((nodes) =>
			nodes.map((node) => (node as HTMLInputElement).value),
		);
	await check("steps-and-reset", async () => {
		for (const id of ids) {
			await page.locator(`[data-reset="${id}"]`).click();
			const reset = await canvasHash(page, id);
			await page.locator(`[data-step="${id}"]`).click();
			const stepped = await canvasHash(page, id);
			result.metrics.push({ canvas: id, reset, stepped });
			expect(
				await canvasHash(page, id),
				`${id}: real pixels change after Step`,
			).not.toBe(reset);
			await expect(page.locator("#global-motion")).toHaveText(
				"Play all motion",
			);
			await expect(page.locator(`[data-toggle="${id}"]`)).toHaveText(
				"Pause effect",
			);
			await page.locator(`[data-reset="${id}"]`).click();
			expect(
				await canvasHash(page, id),
				`${id}: local reset is deterministic`,
			).toBe(reset);
		}
	});
	expect(
		await page
			.locator('input[type="range"]')
			.evaluateAll((nodes) =>
				nodes.map((node) => (node as HTMLInputElement).value),
			),
		"Reset retains all settings",
	).toEqual(settings);
	await check("keyboard", async () => {
		await page.locator("#reaction-canvas").focus();
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("Space");
		await expect(page.locator("#reaction-status")).toContainText(
			"KEYBOARD PAINT APPLIED",
		);
		const boids = await page.locator("#boids-status").textContent();
		await page.locator("#boids-canvas").focus();
		await page.keyboard.press("Enter");
		await expect(page.locator("#boids-status")).not.toHaveText(boids ?? "");
		for (const [id, key] of [
			["automaton", "n"],
			["attractor", "ArrowRight"],
		]) {
			const before = await canvasHash(page, id);
			await page.locator(`#${id}-canvas`).focus();
			await page.keyboard.press(key);
			expect(await canvasHash(page, id)).not.toBe(before);
			await expect(page.locator(`#${id}-canvas`)).toBeFocused();
		}
	});
	await check("reduced-motion", async () => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.reload({ waitUntil: "load" });
		await expect(page.locator("html")).toHaveAttribute(
			"data-gallery-ready",
			"true",
		);
		await expect(page.locator("#global-motion")).toHaveText("Play all motion");
		const before = await canvasHash(page, "attractor");
		await page.locator('[data-step="attractor"]').click();
		expect(await canvasHash(page, "attractor")).not.toBe(before);
		await expect(page.locator("#global-motion")).toHaveText("Play all motion");
	});
}
