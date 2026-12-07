import { graphSourceArgs } from "../../../support/builders/graphSource";
import { expect } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { AdapterStreamInput, ModelStreamEvent } from "../../../../model";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { StabilizationAdapter, StabilizationBrowserHarness } from "../../../support/harnesses/uiStabilizationBrowser";
import { testTime } from "../../../support/common/testTime";

class BlockingAdapter extends StabilizationAdapter {
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push({ at: new Date().toISOString(), call: input.call_context, request: structuredClone(input.request) });
		const count = this.requests.length;
		let event: ModelStreamEvent;
		if (count === 1) {
			const draft = createGraphFixtureBuilder().start("start_1").inputNode("answer_1", { prompt: "Continue this execution?", answer_label: "Decision" }).end("end_1")
				.edge("to_answer", "start_1", "answer_1").edge("to_end", "answer_1", "end_1").build();
			event = { kind: "tool_call_completed", tool_call: { tool_call_id: "create", tool_id: "tool:graph.create", arguments_json: graphSourceArgs({
				name: "Blocking execution", draft_graph: draft, execution_profile: { rerun: "safe", recovery: "resume", reason: "Only requests input." },
			}) } };
		} else if (count === 2) {
			const text = input.request.input.map(item => item.text).join("\n");
			const read = (key: string) => {
				const value = [...text.matchAll(new RegExp(`"${key}"\\s*:\\s*"([^"\\n]+)"`, "g"))].at(-1)?.[1];
				if (!value) throw new Error(`Actual Graph result lacks ${key}`);
				return value;
			};
			event = { kind: "tool_call_completed", tool_call: { tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: {
				graph_id: read("graph_id"), graph_preview_id: read("graph_preview_id"), preview_hash: read("preview_hash"),
			} } };
		} else {
			if (!input.request.input.some(item => item.text.includes('"status":"cancelled"') || item.text.includes('"status": "cancelled"')))
				throw new Error("Captain continued without the actual cancelled result.");
			event = { kind: "text_delta", text: "The execution was cancelled. No automatic restart." };
		}
		this.outputs.push({ call: input.call_context, event }); yield event;
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}
class BlockingHarness extends StabilizationBrowserHarness { override readonly adapter = new BlockingAdapter(); }
const harness = new BlockingHarness();
test.beforeAll(() => harness.start());
test.afterAll(() => harness.stop());
test("Captain FlowRun stays pending through input and displays its actual cancellation", async ({ page, browser }) => {
	test.setTimeout(testTime(80_000));
	await harness.browserEvidence(browser);
	await page.goto(harness.url);
	await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill("Create a workflow, run it, and report its actual outcome.");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	const row = page.locator(".transcript-tool-row").filter({ has: page.locator(".tool-kind", { hasText: /^FlowRun$/ }) });
	await expect(row).toHaveCount(1);
	await expect(page.locator(".captain-flow-runs")).toHaveCount(0);
	await expect(row.locator(".tool-result")).toHaveText("waiting input");
	await page.waitForTimeout(800);
	expect(harness.adapter.requests).toHaveLength(2);
	await harness.capture(page, "graph-run-waiting-input");
	await row.getByRole("button", { name: "Open FlowRun", exact: true }).click();
	await expect(page.getByText("Continue this execution?", { exact: true })).toBeVisible();
	// Stop FlowRun is the icon on the current Flow's row in the Session tree and targets the Session's current FlowRun.
	await page.locator(".tree-flow-stop-control").getByRole("button", { name: "Stop FlowRun", exact: true }).click();
	await page.locator(".tab-kind-captain").click();
	await expect(page.locator(".captain-flow-runs")).toHaveCount(0);
	await expect(row.locator(".tool-result")).toHaveText("cancelled");
	await expect(row.getByRole("button", { name: "Open FlowRun", exact: true })).toBeVisible();
	await expect(page.getByText("The execution was cancelled. No automatic restart.", { exact: true })).toBeVisible();
	expect(harness.adapter.requests).toHaveLength(3);
	await expect(row).not.toContainText("completed successfully");
	await harness.capture(page, "graph-run-cancelled");
	const sessionId = new URL(page.url()).searchParams.get("session");
	const session = await (await page.request.get(`${harness.url}/sessions/${sessionId}`)).json();
	expect(session.active_flow_run_ids).toEqual([]);
	expect(session.recent_flow_runs).toHaveLength(1);
	await harness.record("graph-run-result", { session, modelRequests: harness.adapter.requests.length, row: await row.innerText() });
});
