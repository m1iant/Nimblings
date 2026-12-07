import { expect, type Locator } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import { StabilizationBrowserHarness, STABILIZATION_PROMPTS } from "../../../support/harnesses/uiStabilizationBrowser";
import { testTime } from "../../../support/common/testTime";

const harness = new StabilizationBrowserHarness();
const placeholder = "Ask Captain anything, or describe a Graph you want";
const expectedLines = Array.from({ length: 10 }, (_, index) =>
	index % 2 === 0 ? `stdout line ${index + 1}` : `stderr line ${index + 1} <b>not html</b>`);

test.beforeAll(() => harness.start());
test.afterAll(() => harness.stop());

async function consoleLines(output: Locator): Promise<string[]> {
	return (await output.innerText()).split("\n").filter((line) => line.length > 0);
}

test("a running foreground command shows its console output live, in order, and the same after it ends", async ({ page }) => {
	test.setTimeout(testTime(90_000));
	await page.goto(harness.url);
	await page.getByPlaceholder(placeholder).fill(STABILIZATION_PROMPTS.console);
	await page.getByRole("button", { name: "Send", exact: true }).click();

	const row = page.locator(".transcript-tool-row[data-tool-invocation-id]").first();
	await expect(row).toBeVisible({ timeout: testTime(15_000) });
	const operationId = await row.getAttribute("data-tool-invocation-id");
	expect(operationId).toBeTruthy();
	await row.locator("button.tool-row-toggle").click();

	// The conversation row grows line by line while the command still runs.
	const rowOutput = row.getByTestId("shell-console-output");
	await expect(rowOutput).toContainText("stdout line 1", { timeout: testTime(10_000) });
	const early = await consoleLines(rowOutput);
	expect(early.length).toBeLessThan(10);
	await expect.poll(async () => (await consoleLines(rowOutput)).length, { timeout: testTime(8_000) }).toBeGreaterThan(early.length);
	const growing = await consoleLines(rowOutput);
	expect(growing).toEqual(expectedLines.slice(0, growing.length));
	await harness.capture(page, "shell-console-row-running");

	// The detail page also follows the running command, with its running time.
	await row.getByRole("button", { name: "Open detail", exact: true }).click();
	const detail = page.locator(".operation-detail-page");
	const detailOutput = detail.getByTestId("shell-console-output");
	await expect(detail.getByTestId("operation-execution-line")).toContainText("Running for");
	await expect(detail.getByTestId("operation-execution-line")).toContainText("Launched by Captain · Turn 1");
	const before = (await consoleLines(detailOutput)).length;
	expect(before).toBeLessThan(10);
	await expect.poll(async () => (await consoleLines(detailOutput)).length, { timeout: testTime(8_000) }).toBeGreaterThan(before);
	await harness.capture(page, "shell-console-detail-running");

	// After it ends the open page shows the end without a reload, with the same text.
	await expect(detail.getByTestId("operation-execution-line")).toContainText("Ended", { timeout: testTime(20_000) });
	await expect.poll(async () => consoleLines(detailOutput), { timeout: testTime(5_000) }).toEqual(expectedLines);
	const liveFinal = await detailOutput.innerText();
	const colors = await detailOutput.locator("span").evaluateAll((spans) => spans
		.filter((span) => (span.textContent ?? "").includes("line"))
		.map((span) => [span.textContent?.trim(), getComputedStyle(span).color]));
	expect(colors.length).toBe(10);
	expect(colors.filter(([text]) => String(text).startsWith("stdout")).every(([, color]) => color === "rgb(13, 188, 121)")).toBe(true);
	expect(colors.filter(([text]) => String(text).startsWith("stderr")).every(([, color]) => color === "rgb(205, 49, 49)")).toBe(true);
	expect(await detailOutput.locator("b").count()).toBe(0);
	expect(await detailOutput.innerHTML()).not.toContain("\u001b");
	await harness.capture(page, "shell-console-detail-ended");

	// Reopening from scratch shows the saved output exactly as it was seen live.
	await page.reload();
	await page.getByText("The console check finished.", { exact: false }).waitFor({ timeout: testTime(15_000) });
	const savedRow = page.locator(`[data-tool-invocation-id="${operationId}"]`);
	await savedRow.getByRole("button", { name: "Open detail", exact: true }).click();
	await expect(page.locator(".operation-detail-page").getByTestId("shell-console-output")).toHaveText(liveFinal);
	await expect(page.locator(".operation-detail-page")).not.toContainText("Operation ID");
	await harness.capture(page, "shell-console-detail-saved");
	await harness.record("shell-console-output", { operationId, early: early.length, before, final: expectedLines.length });
});
