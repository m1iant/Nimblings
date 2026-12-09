import { expect, type Page } from "@playwright/test";
import { parse } from "yaml";
import type { FlowRunPageDTO } from "../../../../server";

export const CONVERTER_CHECKS = ["round-trip", "copy", "invalid-input", "layout", "browser-health"] as const;

export function assertConverterFlowRun(flowRun: FlowRunPageDTO): void {
	const succeeded = flowRun.nodes.filter(node => node.status === "succeeded");
	const visits = {
		convert_1: 2,
		convert_2: 1,
		cases_1: 1,
		review_1: 3,
		html_1: 1,
		publish_1: 1,
		done_1: 1,
	};
	for (const [nodeId, count] of Object.entries(visits)) {
		expect(succeeded.filter(node => node.graph_node_id === nodeId), nodeId).toHaveLength(count);
	}
	expect(flowRun.nodes.some(node => node.graph_node_id === "failed_1")).toBe(false);
	const outputs = flowRun.presentation?.outputs ?? [];
	expect(outputs).toEqual([
		expect.objectContaining({
			graph_node_id: "publish_1",
			text: expect.stringMatching(/(?=.*index\.html)(?=.*20 examples pass)/s),
		}),
	]);
}

export async function checkConverterApplication(
	page: Page,
	check: (name: string, action: () => Promise<void>) => Promise<void>,
	capture: (name: string) => Promise<void>,
) {
	const source = page.locator("#source");
	const output = page.locator("#result");
	const copy = page.getByRole("button", { name: "Copy result" });
	const convert = page.getByRole("button", { name: "Convert", exact: true });
	const expected = { id: "001", note: "First line\nLast line\n\n" };

	await check("round-trip", async () => {
		await expect(output).toHaveValue(JSON.stringify(expected, null, 2));
		await capture("converter-example");
		await page.getByLabel("Direction").selectOption("json");
		await expect(copy).toBeDisabled();
		await source.fill(JSON.stringify(expected));
		await convert.click();
		expect(parse(await output.inputValue())).toEqual(expected);
	});
	await check("copy", async () => {
		await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
			origin: new URL(page.url()).origin,
		});
		await copy.click();
		await expect(page.getByRole("status")).toHaveText("Copied.");
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await output.inputValue());
	});
	await check("invalid-input", async () => {
		await source.fill("{");
		await expect(copy).toBeDisabled();
		await convert.click();
		await expect(output).toHaveValue("");
		await expect(page.getByRole("status")).not.toBeEmpty();
		await expect(copy).toBeDisabled();
	});
}
